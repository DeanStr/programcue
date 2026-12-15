import { data } from "react-router";
import { ZodError } from "zod";
import {
  generateInvitationIcs,
  stableCalendarUid,
} from "~/modules/calendars/ics.server";
import { getAutoPlacementReadiness } from "~/modules/schedule/schedule-auto-placement";
import { loadLatestSchedulePublicationDigest } from "~/modules/schedule/schedule-publication-digest.server";
import { buildSchedulePublicationPreview } from "~/modules/schedule/schedule-publication-preview.server";
import { ScheduleReviewProjectionError } from "~/modules/schedule/schedule-review-projection";
import { MAX_ACTIVE_SCHEDULE_SCENARIOS } from "~/modules/schedule/schedule-scenario-service.server";
import {
  ScheduleConfigurationError,
  ScheduleIdempotencyConflictError,
  ScheduleNotFoundError,
  SchedulePlacementBlockedError,
  SchedulePublicationBlockedError,
  ScheduleReviewLinkExpiredError,
  ScheduleReviewLinkIntentReusedError,
  ScheduleReviewLinkLimitError,
  ScheduleReviewLinkNotFoundError,
  ScheduleReviewLinkRetentionError,
  ScheduleRevisionConflictError,
  ScheduleService,
  ScheduleUndoUnavailableError,
} from "~/modules/schedule/schedule-service.server";
import type { Viewer } from "~/platform/auth/authorize.server";
import {
  loadBlockingScheduleConflictCount,
  requireCurrentEventRole,
} from "~/platform/auth/current-event.server";
import { getCloudflareContext } from "~/platform/cloudflare-context";
import { CommandPaletteService } from "~/platform/operations/command-palette-service.server";
import {
  WebhookService,
  webhookActorForAudit,
} from "~/platform/operations/webhook-service.server";
import {
  notifyRouteChange,
  recordRouteChange,
} from "~/platform/realtime/route-realtime.server";
import type { Route } from "./+types/schedule-planner";

async function queueScheduleWebhook(
  env: CloudflareEnvironment,
  viewer: Awaited<ReturnType<typeof requireCurrentEventRole>>,
  input: {
    eventType: "schedule.published";
    entityType: string;
    entityId: string;
    idempotencyKey: string;
    data: Record<string, unknown>;
  },
) {
  try {
    const deliveries = await new WebhookService(env).queueEvent(
      webhookActorForAudit(viewer, "admin_ui"),
      {
        ...input,
        correlationId: crypto.randomUUID(),
      },
    );
    return {
      deliveries,
      warning: deliveries.some((delivery) => delivery.status === "queue_failed")
        ? "One or more outbound webhook deliveries require retry."
        : null,
    };
  } catch {
    return {
      deliveries: [],
      warning: "The outbound webhook event could not be recorded.",
    };
  }
}

export async function loader({ request, context }: Route.LoaderArgs) {
  const { env } = getCloudflareContext(context);
  const viewer = await requireCurrentEventRole(request, env, [
    "owner",
    "administrator",
  ]);
  // Framework data requests can revalidate an already mounted planner.
  // The client loader distinguishes a new focus from the existing focus.
  const source = new URL(request.url).pathname.endsWith(".data")
    ? "data"
    : "navigation";
  return loadSchedulePlanner(request, env, viewer, source);
}

export async function loadSchedulePlanner(
  request: Request,
  env: CloudflareEnvironment,
  viewer: Viewer,
  source: "navigation" | "data" | "editor",
) {
  const service = new ScheduleService(env);
  const workspace = await service.getWorkspace(viewer, {
    bypassCache: source === "editor",
  });
  const scenarios = await service.listScenarios(viewer, workspace);
  const autoPlacementReadiness = getAutoPlacementReadiness(workspace);
  const calendarPreviews = Object.fromEntries(
    workspace.entries.map((entry) => {
      const session = workspace.sessions.find(
        (candidate) => candidate.id === entry.sessionId,
      );
      const room = workspace.rooms.find(
        (candidate) => candidate.id === entry.roomId,
      );
      if (!session || !room) {
        throw new ScheduleConfigurationError(
          `Schedule entry ${entry.id} cannot be rendered as calendar content.`,
        );
      }
      const payload = {
        uid: stableCalendarUid(workspace.event.id, session.id, "preview"),
        sequence: 0,
        method: "REQUEST" as const,
        title: session.title,
        description: session.description,
        location: room.name,
        startsAt: entry.startsAt,
        endsAt: entry.endsAt,
        organizerName: workspace.event.name,
        organizerEmail: "calendar@programcue.invalid",
        attendeeName: "Preview attendee",
        attendeeEmail: "preview@programcue.invalid",
      };
      return [session.id, { payload, ics: generateInvitationIcs(payload) }];
    }),
  );
  const [publicationPreview, publicationDigest] = await Promise.all([
    buildSchedulePublicationPreview(env, viewer, workspace),
    loadLatestSchedulePublicationDigest(env, viewer),
  ]);
  const searchParams = new URL(request.url).searchParams;
  const requestedFilter = searchParams.get("filter");
  const activeFilter =
    requestedFilter === "unscheduled" ||
    requestedFilter === "conflicts" ||
    requestedFilter === "draft"
      ? requestedFilter
      : null;
  const scheduledIds = new Set(
    workspace.entries.map((entry) => entry.sessionId),
  );
  let filteredSessionIds: string[] = [];
  if (activeFilter === "unscheduled") {
    filteredSessionIds = workspace.sessions
      .filter((session) => !scheduledIds.has(session.id))
      .map((session) => session.id);
  } else if (activeFilter === "draft") {
    filteredSessionIds =
      workspace.version?.status === "draft" ? [...scheduledIds] : [];
  } else if (activeFilter === "conflicts" && workspace.version) {
    filteredSessionIds = await service.getConflictedSessionIds(
      viewer,
      workspace.version.id,
    );
  }
  const requestedSessionValues = searchParams.getAll("session");
  if (requestedSessionValues.length > 1) {
    throw new Response("Invalid schedule session focus", { status: 400 });
  }
  const requestedSessionId = requestedSessionValues[0] ?? null;
  const focusedSessionId = workspace.sessions.some(
    (session) => session.id === requestedSessionId,
  )
    ? requestedSessionId
    : null;
  // An old link can name an archived session. A background editor read
  // checks its own target independently of that initial navigation focus.
  if (source === "navigation" && requestedSessionId && !focusedSessionId) {
    throw new Response("Schedule session not found in this event", {
      status: 404,
    });
  }
  const createdValues = searchParams.getAll("created");
  const attentionValues = searchParams.getAll("attention");
  if (createdValues.length > 1 || attentionValues.length > 1) {
    throw new Response("Invalid direct-session creation result", {
      status: 400,
    });
  }
  const created = createdValues[0] ?? null;
  const attention = attentionValues[0] ?? null;
  if (
    (created !== null && created !== "1") ||
    (attention !== null && attention !== "1") ||
    ((created === "1" || attention === "1") && !requestedSessionId)
  ) {
    throw new Response("Invalid direct-session creation result", {
      status: 400,
    });
  }
  const conflictValues = searchParams.getAll("conflict");
  const requestedConflictId = conflictValues[0]?.trim();
  if (
    conflictValues.length > 1 ||
    (requestedConflictId !== undefined &&
      (!requestedConflictId || requestedConflictId.length > 200))
  )
    throw new Response("Invalid schedule conflict focus", { status: 400 });
  // Publication regenerates conflict IDs. Report an unavailable link
  // without unmounting the planner or dropping an outstanding local edit.
  const focusedConflictId =
    workspace.conflicts.find((conflict) => conflict.id === requestedConflictId)
      ?.id ?? null;
  const [
    blockingConflictCount,
    recentRecords,
    reviewLinkList,
    reviewLinkSummary,
  ] = await Promise.all([
    loadBlockingScheduleConflictCount(env, viewer),
    new CommandPaletteService(env).recent(viewer),
    service.listReviewLinks(viewer),
    service.summarizeReviewLinks(viewer, workspace),
  ]);
  return {
    ...workspace,
    autoPlacementReadiness,
    activeFilter,
    filteredSessionIds,
    focusedSessionId,
    sessionUnavailable: !!requestedSessionId && !focusedSessionId,
    createdSessionId: created === "1" ? focusedSessionId : null,
    createdSessionNeedsAttention: !!focusedSessionId && attention === "1",
    focusedConflictId,
    conflictUnavailable:
      requestedConflictId !== undefined && !focusedConflictId,
    blockingConflictCount,
    recentRecords,
    recoveryScope: { eventId: viewer.eventId, personId: viewer.personId },
    intentId: crypto.randomUUID(),
    calendarPreviews,
    publicationPreview,
    publicationDigest,
    reviewLinks: reviewLinkList.items,
    reviewLinkOmittedInactiveCount: reviewLinkList.omittedInactiveCount,
    reviewLinkCreateIntentId: crypto.randomUUID(),
    reviewLinkSummary,
    scenarios,
    scenarioLimit: MAX_ACTIVE_SCHEDULE_SCENARIOS,
    scenarioCreateIntentId: crypto.randomUUID(),
  };
}

export async function action({ request, context }: Route.ActionArgs) {
  const { env } = getCloudflareContext(context);
  const viewer = await requireCurrentEventRole(request, env, [
    "owner",
    "administrator",
  ]);
  const values = await request.formData();
  const service = new ScheduleService(env);
  const intent = String(values.get("intent") ?? "");
  if (intent === "save-session-content" || intent === "save-schedule-notes") {
    // Idempotency is scoped to the authenticated actor. A retry in a tab
    // left open across a workspace switch would otherwise be a new write.
    const personId = values.get("personId");
    const eventId = values.get("eventId");
    if (
      typeof personId !== "string" ||
      !personId ||
      typeof eventId !== "string" ||
      !eventId
    ) {
      return data(
        {
          ok: false,
          intent,
          retryable: false,
          error:
            "The original account and event are required to save schedule edits.",
        },
        { status: 400 },
      );
    }
    if (personId !== viewer.personId || eventId !== viewer.eventId) {
      return data(
        {
          ok: false,
          intent,
          retryable: false,
          workspaceChanged: true,
          error: "Your event or account changed. This save was not applied.",
        },
        { status: 409 },
      );
    }
  }
  const versionField = values.get("scheduleVersionId");
  const submittedVersionId =
    typeof versionField === "string" ? versionField.trim() : null;
  const autoPlacementIntent =
    intent === "auto-place-preview" || intent === "auto-place-confirm"
      ? intent
      : null;
  try {
    switch (intent) {
      case "create-draft": {
        const scheduleVersionId = await service.createDraft(
          viewer,
          String(values.get("intentId") ?? ""),
        );
        const realtimeFailure = await recordRouteChange(env, viewer, {
          entityType: "schedule_version",
          entityId: scheduleVersionId,
          changeType: "created",
        });
        if (realtimeFailure) return data(realtimeFailure, { status: 207 });
        return { ok: true, scheduleVersionId };
      }
      case "auto-place-preview": {
        const preview = await service.previewAutoPlacement(viewer);
        return {
          ok: true,
          intent,
          autoPreview: preview,
        };
      }
      case "auto-place-confirm": {
        const serializedProposal = values.get("proposal");
        let proposal: unknown;
        try {
          proposal = JSON.parse(String(serializedProposal ?? ""));
        } catch {
          return data(
            {
              ok: false,
              intent,
              error:
                "The auto-place preview is invalid. Prepare a fresh preview.",
            },
            { status: 422 },
          );
        }
        const result = await service.confirmAutoPlacement(viewer, proposal);
        const realtimeFailure = await recordRouteChange(env, viewer, {
          entityType: "schedule_version",
          entityId: result.scheduleVersionId,
          changeType: "updated",
        });
        const response = {
          ok: !realtimeFailure,
          committed: true,
          intent,
          message: `Auto-place applied ${result.appliedCount} placement${result.appliedCount === 1 ? "" : "s"}${result.excludedCount ? ` and left ${result.excludedCount} deselected proposal${result.excludedCount === 1 ? "" : "s"} unscheduled` : ""}. The schedule remains a draft and was not published.`,
          appliedCount: result.appliedCount,
          excludedCount: result.excludedCount,
          unplacedCount: result.unplacedCount,
          scheduleRevision: result.scheduleRevision,
          warning: realtimeFailure?.message ?? null,
        };
        return data(response, realtimeFailure ? { status: 207 } : undefined);
      }
      case "scenario-create": {
        let selectedSessionIds: unknown;
        try {
          selectedSessionIds = JSON.parse(
            String(values.get("selectedSessionIds") ?? ""),
          );
        } catch {
          return data(
            {
              ok: false,
              intent,
              error:
                "The selected scenario placements are invalid. Prepare a fresh proposal.",
            },
            { status: 422 },
          );
        }
        const scenario = await service.createScenario(viewer, {
          scenarioId: values.get("scenarioId"),
          name: values.get("name"),
          selectedSessionIds,
        });
        const realtimeFailure = await recordRouteChange(env, viewer, {
          entityType: "schedule_scenario",
          entityId: scenario.id,
          changeType: "created",
        });
        return data(
          {
            ok: !realtimeFailure,
            committed: true,
            intent,
            message: `Scenario “${scenario.name}” saved. The draft schedule was not changed.`,
            warning: realtimeFailure?.message ?? null,
          },
          realtimeFailure ? { status: 207 } : undefined,
        );
      }
      case "scenario-discard": {
        const scenario = await service.discardScenario(viewer, {
          scenarioId: values.get("scenarioId"),
        });
        const realtimeFailure = await recordRouteChange(env, viewer, {
          entityType: "schedule_scenario",
          entityId: scenario.scenarioId,
          changeType: "deleted",
        });
        return data(
          {
            ok: !realtimeFailure,
            committed: true,
            intent,
            message: "Schedule scenario discarded.",
            warning: realtimeFailure?.message ?? null,
          },
          realtimeFailure ? { status: 207 } : undefined,
        );
      }
      case "place": {
        const result = await service.place(viewer, {
          scheduleVersionId: submittedVersionId,
          scheduleRevision: values.get("scheduleRevision"),
          sessionId: values.get("sessionId"),
          roomId: values.get("roomId"),
          startsAt: values.get("startsAt"),
          endsAt: values.get("endsAt"),
        });
        const realtimeFailure = await recordRouteChange(env, viewer, {
          entityType: "schedule_entry",
          entityId: result.entryId,
          changeType: "updated",
        });
        const skipRevalidation =
          result.movedExistingEntry && result.session !== undefined;
        if (realtimeFailure)
          return data(
            {
              ...realtimeFailure,
              intent,
              committed: true,
              warnings: result.warnings,
              scheduleVersionId: submittedVersionId,
              scheduleRevision: result.scheduleRevision,
              placement: result.entry,
              session: result.session,
              skipRevalidation,
              undo: result.undo,
            },
            { status: 207 },
          );
        return {
          ok: true,
          committed: true,
          intent,
          message: result.warnings.length
            ? `Session placed with ${result.warnings.length} warning${result.warnings.length === 1 ? "" : "s"}.`
            : "Session placed.",
          warnings: result.warnings,
          scheduleVersionId: submittedVersionId,
          scheduleRevision: result.scheduleRevision,
          placement: result.entry,
          session: result.session,
          skipRevalidation,
          undo: result.undo,
        };
      }
      case "unassign": {
        const result = await service.unassign(viewer, {
          scheduleVersionId: submittedVersionId,
          scheduleRevision: values.get("scheduleRevision"),
          entryId: values.get("entryId"),
        });
        const realtimeFailure = await recordRouteChange(env, viewer, {
          entityType: "schedule_entry",
          entityId: result.entryId,
          changeType: "deleted",
        });
        if (realtimeFailure)
          return data(
            {
              ...realtimeFailure,
              committed: true,
              scheduleVersionId: submittedVersionId,
              scheduleRevision: result.scheduleRevision,
              undo: result.undo,
            },
            { status: 207 },
          );
        return {
          ok: true,
          message: "Session returned to the unscheduled list.",
          scheduleVersionId: submittedVersionId,
          scheduleRevision: result.scheduleRevision,
          undo: result.undo,
        };
      }
      case "undo": {
        const result = await service.undo(viewer, {
          scheduleVersionId: submittedVersionId,
          scheduleRevision: values.get("scheduleRevision"),
          undoToken: values.get("undoToken"),
        });
        const realtimeFailure = await recordRouteChange(env, viewer, {
          entityType: "schedule_entry",
          entityId: result.entryId,
          changeType: "updated",
        });
        if (realtimeFailure)
          return data(
            {
              ...realtimeFailure,
              committed: true,
              scheduleVersionId: submittedVersionId,
              scheduleRevision: result.scheduleRevision,
              sessionId: result.sessionId,
              restoredPlacement: result.restoredPlacement,
            },
            { status: 207 },
          );
        return {
          ok: true,
          message: "Schedule change undone.",
          scheduleVersionId: submittedVersionId,
          scheduleRevision: result.scheduleRevision,
          sessionId: result.sessionId,
          restoredPlacement: result.restoredPlacement,
        };
      }
      case "create-break": {
        const result = await service.createBreak(viewer, {
          title: values.get("title"),
          durationMinutes: values.get("durationMinutes"),
          requiredResources: values.getAll("requiredResource").map(String),
        });
        const realtimeFailure = await recordRouteChange(env, viewer, {
          entityType: "session",
          entityId: result.sessionId,
          changeType: "created",
        });
        if (realtimeFailure || result.webhookWarning)
          return data(
            {
              ok: false,
              committed: true,
              error: `Break created.${realtimeFailure ? ` ${realtimeFailure.message}` : ""}${result.webhookWarning ? ` ${result.webhookWarning}` : ""}`,
              webhookDeliveries: result.webhookDeliveries,
            },
            { status: 207 },
          );
        return {
          ok: true,
          message: "Break created and ready to place.",
          webhookDeliveries: result.webhookDeliveries,
        };
      }
      case "update-policies": {
        await service.updatePolicies(viewer, {
          revision: values.get("revision"),
          roomAction: values.get("roomAction"),
          speakerAction: values.get("speakerAction"),
          resourceAction: values.get("resourceAction"),
          trackAction: values.get("trackAction"),
          boundaryAction: values.get("boundaryAction"),
          capacityAction: values.get("capacityAction"),
          speakerUnavailableAction: values.get("speakerUnavailableAction"),
          minimumTurnaroundMinutes: values.get("minimumTurnaroundMinutes"),
        });
        const realtimeFailure = await recordRouteChange(env, viewer, {
          entityType: "schedule_policy",
          entityId: viewer.eventId,
          changeType: "updated",
        });
        if (realtimeFailure) return data(realtimeFailure, { status: 207 });
        return { ok: true, message: "Schedule policies updated." };
      }
      case "update-session-resources": {
        const result = await service.updateSessionResources(viewer, {
          scheduleVersionId: values.get("scheduleVersionId"),
          scheduleRevision: values.get("scheduleRevision"),
          sessionId: values.get("sessionId"),
          sessionRevision: values.get("sessionRevision"),
          requiredResources: values.getAll("requiredResource").map(String),
        });
        const realtimeFailure = await recordRouteChange(env, viewer, {
          entityType: "session",
          entityId: result.sessionId,
          changeType: "updated",
        });
        if (realtimeFailure || result.webhookWarning) {
          return data(
            {
              ok: false,
              committed: true,
              error: `Session requirements updated.${realtimeFailure ? ` ${realtimeFailure.message}` : ""}${result.webhookWarning ? ` ${result.webhookWarning}` : ""}`,
              webhookDeliveries: result.webhookDeliveries,
            },
            { status: 207 },
          );
        }
        return {
          ok: true,
          message: result.warnings.length
            ? `Session requirements updated with ${result.warnings.length} warning${result.warnings.length === 1 ? "" : "s"}.`
            : "Session requirements updated.",
          webhookDeliveries: result.webhookDeliveries,
        };
      }
      case "save-session-content": {
        const result = await service.updateSessionContent(
          viewer,
          {
            scheduleVersionId: values.get("scheduleVersionId"),
            scheduleRevision: values.get("scheduleRevision"),
            sessionId: values.get("sessionId"),
            sessionRevision: values.get("sessionRevision"),
            reviewedEventRevision:
              values.get("reviewedEventRevision") ?? undefined,
            idempotencyKey: values.get("idempotencyKey"),
            title: values.get("title"),
            description: values.get("description"),
            format: values.get("format"),
            durationMinutes: values.get("durationMinutes"),
            trackId: values.get("trackId"),
            visibility: values.get("visibility"),
            requiredResources: values.getAll("requiredResource").map(String),
          },
          "admin_ui",
        );
        const realtimeFailure = await recordRouteChange(env, viewer, {
          entityType: "session",
          entityId: result.sessionId,
          changeType: "updated",
        });
        return data(
          {
            ok: true,
            committed: true,
            intent,
            message: result.warnings.length
              ? `Session content saved with ${result.warnings.length} schedule warning${result.warnings.length === 1 ? "" : "s"}.`
              : "Session content saved.",
            scheduleVersionId: submittedVersionId,
            sessionId: result.sessionId,
            revision: result.revision,
            scheduleRevision: result.scheduleRevision,
            contentRevision: result.contentRevision,
            contentStatus: result.contentStatus,
            warning: result.webhookWarning ?? realtimeFailure?.message ?? null,
          },
          { status: realtimeFailure || result.webhookWarning ? 207 : 200 },
        );
      }
      case "save-schedule-notes": {
        const result = await service.updateScheduleNotes(viewer, {
          scheduleVersionId: values.get("scheduleVersionId"),
          scheduleRevision: values.get("scheduleRevision"),
          idempotencyKey: values.get("idempotencyKey"),
          notes: values.get("notes"),
        });
        const realtimeFailure = await recordRouteChange(env, viewer, {
          entityType: "schedule_version",
          entityId: result.scheduleVersionId,
          changeType: "updated",
        });
        return data(
          {
            ok: true,
            committed: true,
            intent,
            message: "Schedule notes saved.",
            scheduleVersionId: result.scheduleVersionId,
            scheduleRevision: result.scheduleRevision,
            warning: realtimeFailure?.message ?? null,
          },
          { status: realtimeFailure ? 207 : 200 },
        );
      }
      case "create-review-link": {
        const created = await service.createReviewLink(viewer, {
          scheduleVersionId: values.get("scheduleVersionId"),
          scheduleRevision: values.get("scheduleRevision"),
          acknowledgement: values.get("acknowledgement"),
          projectionHash: values.get("projectionHash"),
          purpose: values.get("purpose"),
          createIntentId: values.get("createIntentId"),
          ttlDays: values.get("ttlDays"),
        });
        const origin = new URL(request.url).origin;
        return {
          ok: true,
          intent,
          message:
            "Confidential review link created. Copy it now; it will not be shown again.",
          reviewUrl: `${origin}${created.path}`,
          expiresAt: created.expiresAt,
          entryCount: created.entryCount,
          speakerNameCount: created.speakerNameCount,
        };
      }
      case "revoke-review-link": {
        await service.revokeReviewLink(viewer, {
          linkId: values.get("linkId"),
          confirmation: values.get("confirmation"),
        });
        return {
          ok: true,
          intent,
          message: "The confidential review link was revoked.",
        };
      }
      case "publish": {
        const publication = await service.publish(viewer, {
          scheduleVersionId: values.get("scheduleVersionId"),
          scheduleRevision: values.get("scheduleRevision"),
        });
        const realtimeFailure = await notifyRouteChange(
          env,
          viewer,
          publication.changeSequence,
          publication.scheduleVersionId,
        );
        const webhook = await queueScheduleWebhook(env, viewer, {
          eventType: "schedule.published",
          entityType: "schedule_version",
          entityId: publication.scheduleVersionId,
          idempotencyKey: `schedule.published:${publication.scheduleVersionId}`,
          data: {
            scheduleVersionId: publication.scheduleVersionId,
            calendarOperationId: publication.calendar.operationId,
            notificationOperationId: publication.notification.operationId,
            notificationRecipientCount: publication.notification.recipientCount,
          },
        });
        if (
          publication.calendar.dispatchError ||
          publication.notification.dispatchError ||
          realtimeFailure ||
          webhook.warning
        ) {
          const calendarMessage = publication.calendar.dispatchError
            ? " Calendar invitations could not be sent. Retry them from the Operation centre."
            : "";
          const notificationMessage = publication.notification.dispatchError
            ? " Participant change emails could not be queued. Retry them from the Operation centre."
            : "";
          return data(
            {
              ok: false,
              intent: "publish",
              committed: true,
              error: `Schedule published successfully.${calendarMessage}${notificationMessage}${realtimeFailure ? ` ${realtimeFailure.message}` : ""}${webhook.warning ? ` ${webhook.warning}` : ""}`,
              calendar: publication.calendar,
              notification: publication.notification,
              webhookDeliveries: webhook.deliveries,
            },
            { status: 207 },
          );
        }
        return {
          ok: true,
          intent: "publish",
          message:
            publication.notification.status === "queued"
              ? `Schedule published. Calendar invitations and ${publication.notification.recipientCount} participant change email${publication.notification.recipientCount === 1 ? "" : "s"} are queued.`
              : "Schedule published. Calendar invitations are being sent to speakers.",
          calendar: publication.calendar,
          notification: publication.notification,
          webhookDeliveries: webhook.deliveries,
        };
      }
      default:
        return data(
          { ok: false, error: "Unsupported schedule action." },
          { status: 400 },
        );
    }
  } catch (error) {
    const publishIntent =
      intent === "publish" ? { intent: "publish" as const } : {};
    const rejectedEditorInput =
      intent === "save-session-content" || intent === "save-schedule-notes"
        ? { intent, retryable: false as const }
        : {};
    const rejectedPlacement =
      intent === "place"
        ? { intent: "place" as const, skipRevalidation: true as const }
        : {};
    if (error instanceof ZodError)
      return data(
        {
          ok: false,
          ...(autoPlacementIntent ? { intent: autoPlacementIntent } : {}),
          ...publishIntent,
          ...rejectedPlacement,
          ...rejectedEditorInput,
          error: error.issues[0]?.message ?? "Invalid schedule change.",
        },
        { status: 422 },
      );
    // A missing session or draft is a not-found result for the API.
    // In the planner an open editor needs to recover its unsaved text.
    if (
      error instanceof ScheduleRevisionConflictError ||
      (intent === "save-session-content" &&
        error instanceof ScheduleNotFoundError)
    ) {
      if (intent === "publish") {
        return data(
          {
            ok: false,
            intent: "publish",
            conflict: true,
            error: error.message,
          },
          { status: 409 },
        );
      }
      if (
        intent === "save-session-content" ||
        intent === "save-schedule-notes"
      ) {
        const current = await service.getWorkspace(viewer, {
          bypassCache: true,
        });
        const sessionId = values.get("sessionId");
        const currentSession =
          intent === "save-session-content"
            ? current.sessions.find((session) => session.id === sessionId)
            : null;
        if (
          !current.version ||
          current.version.id !== submittedVersionId ||
          (intent === "save-session-content" && !currentSession)
        ) {
          return data(
            {
              ok: false,
              intent,
              plannerChanged: true,
              error: "The schedule version or session is no longer current.",
            },
            { status: 409 },
          );
        }
        return data(
          {
            ok: false,
            intent,
            conflict: true,
            error: error.message,
            currentVersion: current.version,
            currentSession,
          },
          { status: 409 },
        );
      }
      if (intent === "auto-place-confirm") {
        return data(
          {
            ok: false,
            intent,
            conflict: true,
            error: error.message,
          },
          { status: 409 },
        );
      }
      return data(
        {
          ok: false,
          ...(intent === "place"
            ? { intent: "place" as const, conflict: true }
            : {}),
          error: error.message,
        },
        { status: 409 },
      );
    }
    if (error instanceof ScheduleReviewLinkLimitError)
      return data({ ok: false, intent, error: error.message }, { status: 409 });
    if (error instanceof ScheduleReviewLinkExpiredError)
      return data({ ok: false, intent, error: error.message }, { status: 409 });
    if (error instanceof ScheduleReviewLinkIntentReusedError)
      return data({ ok: false, intent, error: error.message }, { status: 409 });
    if (error instanceof ScheduleReviewLinkNotFoundError)
      return data({ ok: false, intent, error: error.message }, { status: 404 });
    if (error instanceof ScheduleReviewLinkRetentionError)
      return data({ ok: false, intent, error: error.message }, { status: 409 });
    if (error instanceof ScheduleIdempotencyConflictError)
      return data(
        {
          ok: false,
          intent,
          retryable: error.code === "IDEMPOTENCY_REQUEST_IN_PROGRESS",
          error: error.message,
        },
        { status: 409 },
      );
    if (error instanceof ScheduleUndoUnavailableError)
      return data(
        { ok: false, ...publishIntent, error: error.message },
        { status: 409 },
      );
    if (error instanceof ScheduleNotFoundError)
      return data(
        {
          ok: false,
          ...(intent === "place" ? { intent: "place" as const } : {}),
          ...(autoPlacementIntent ? { intent: autoPlacementIntent } : {}),
          ...publishIntent,
          ...rejectedEditorInput,
          error: error.message,
        },
        { status: 404 },
      );
    if (error instanceof SchedulePlacementBlockedError)
      return data(
        {
          ok: false,
          intent,
          ...rejectedEditorInput,
          skipRevalidation: true,
          error: error.message,
          conflicts: error.conflicts,
        },
        { status: 409 },
      );
    if (error instanceof SchedulePublicationBlockedError)
      return data(
        {
          ok: false,
          intent: "publish",
          error: error.message,
          conflicts: error.conflicts,
        },
        { status: 409 },
      );
    if (
      error instanceof ScheduleConfigurationError ||
      error instanceof ScheduleReviewProjectionError
    )
      return data(
        {
          ok: false,
          ...(autoPlacementIntent ? { intent: autoPlacementIntent } : {}),
          ...publishIntent,
          ...rejectedPlacement,
          ...rejectedEditorInput,
          error: error.message,
        },
        { status: 422 },
      );
    if (error instanceof Response) throw error;
    throw error;
  }
}
