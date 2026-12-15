import type { ContextArguments } from "~/lib/context-arguments";
import {
  AirtableProviderBoundary,
  airtableCommandKey,
  airtableIntentCommand,
} from "~/modules/airtable/airtable-provider-boundary.server";
import type { AuditOrigin } from "~/platform/audit/audit-contract";
import type { Viewer } from "~/platform/auth/authorize.server";
import {
  WebhookService,
  webhookActorForAudit,
} from "~/platform/operations/webhook-service.server";
import { autoPlacementRequestHash } from "./schedule-auto-placement";
import {
  confirmD1,
  previewAutoPlacement,
} from "./schedule-auto-placement-workflow.server";
import { createBreakD1 } from "./schedule-break-workflow.server";
import { createDraftD1 } from "./schedule-draft-workflow.server";
import { ScheduleConfigurationError } from "./schedule-errors";
import { updateScheduleNotesD1 } from "./schedule-notes-workflow.server";
import {
  placeD1,
  unassignD1,
  undoD1,
} from "./schedule-placement-workflow.server";
import { updatePoliciesD1 } from "./schedule-policy-workflow.server";
import { publishD1 } from "./schedule-publication-workflow.server";
import {
  createReviewLink,
  listReviewLinks,
  revokeReviewLink,
  summarizeReviewLinks,
} from "./schedule-review-link-service.server";
import type {
  ScheduleConflict,
  SchedulePolicies,
  SpeakerBlackoutWindow,
} from "./schedule-rules";
import {
  createScenario,
  discardScenario,
  listScenarios,
} from "./schedule-scenario-service.server";
import {
  scheduleAutoPlacementConfirmSchema,
  scheduleNotesSchema,
  scheduleSessionCommandSchema,
} from "./schedule-schema";
import { updateSessionContentD1 } from "./schedule-session-editor-workflow.server";
import { updateSessionResourcesD1 } from "./schedule-session-resources-workflow.server";
import { loadScheduleWorkspaceD1 } from "./schedule-workspace.server";

export type ScheduleActionOrigin = Extract<AuditOrigin, "admin_ui" | "api">;

export type WorkspaceEvent = {
  id: string;
  name: string;
  publicSlug: string;
  programmePublishedAt: number | null;
  startsAt: number;
  endsAt: number;
  timezone: string;
  brandAccent: string;
  revision: number;
  repositoryProvider: "d1" | "airtable";
  sessionFormatsJson: string;
};

export type ScheduleSession = {
  id: string;
  title: string;
  slug: string;
  description: string;
  trackId: string | null;
  trackName: string | null;
  trackExclusive: boolean;
  format: string;
  durationMinutes: number;
  expectedAttendance: number | null;
  requiredResources: string[];
  sourceVisibility: "public" | "private" | "hidden";
  visibility: "public" | "private" | "hidden";
  contentStatus: "draft" | "in_review" | "approved" | "changes_requested";
  contentRevision: number;
  speakerIds: string[];
  speakerNames: string[];
  /** A private or unpublished linked speaker blocks deterministic placement
   * until the session can be represented in the public programme. */
  hasUnpublishedSpeaker: boolean;
  status: string;
  revision: number;
};

export type ScheduleEntry = {
  id: string;
  sessionId: string;
  roomId: string;
  startsAt: number;
  endsAt: number;
  revision: number;
};

export type ScheduleWorkspace = {
  event: WorkspaceEvent;
  version: {
    id: string;
    versionNumber: number;
    status: string;
    revision: number;
    notes: string;
  } | null;
  rooms: Array<{
    id: string;
    name: string;
    position: number;
    capacity: number;
    resources: string[];
  }>;
  tracks: Array<{
    id: string;
    name: string;
    slug: string;
    exclusive: boolean;
    isPublic: boolean;
  }>;
  sessionFormats: Array<{
    key: string;
    label: string;
    defaultDurationMinutes: number;
    position: number;
  }>;
  sessions: ScheduleSession[];
  entries: ScheduleEntry[];
  speakerBlackouts: SpeakerBlackoutWindow[];
  conflicts: Array<{
    id: string;
    type: string;
    severity: string;
    message: string;
  }>;
  publicationConflicts: Array<ScheduleConflict & { entryIds: string[] }>;
  policies: SchedulePolicies;
  policyRevision: number;
};

export {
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
  ScheduleUndoUnavailableError,
} from "./schedule-errors";

export type ScheduleEventScope = Pick<Viewer, "organisationId" | "eventId">;
export type ScheduleAuditActor =
  | { personId: string; actorId?: null }
  | { personId?: null; actorId: string };
export type SchedulePublicationCommand = {
  actorId: string;
  idempotencyKey: string;
  requestHash: string;
};

export type SchedulePlacementCommand = {
  actorId: string;
  idempotencyKey: string;
  requestHash: string;
};

export type SchedulePlacementWarning = Omit<ScheduleConflict, "severity"> & {
  id: string;
  severity: "warning";
};

export type SchedulePlacementSessionUpdate = Pick<
  ScheduleSession,
  "id" | "durationMinutes" | "contentStatus" | "contentRevision" | "revision"
> & {
  status: "scheduled" | "published";
};

export type SchedulePlacementResult = {
  entryId: string;
  entry: ScheduleEntry;
  /** Optional only for replaying deployed assistant command records that were
   * persisted before placement responses included a session projection. */
  session?: SchedulePlacementSessionUpdate;
  movedExistingEntry: boolean;
  scheduleRevision: number;
  warnings: SchedulePlacementWarning[];
  undo: { token: string; expiresAt: number };
};

export type ScheduleAutoPlacementResult = {
  scheduleVersionId: string;
  scheduleRevision: number;
  appliedCount: number;
  excludedCount: number;
  unplacedCount: number;
};

export type ScheduleUnassignmentResult = {
  entryId: string;
  scheduleRevision: number;
  undo: { token: string; expiresAt: number };
};

export type ScheduleUndoResult = {
  entryId: string;
  scheduleRevision: number;
  sessionId: string;
  restoredPlacement: {
    roomId: string;
    startsAt: number;
    endsAt: number;
  } | null;
};

export type SchedulePublicationResult = {
  published: true;
  scheduleVersionId: string;
  changeSequence: number;
  calendar: {
    operationId: string;
    status: "queued" | "queue_failed";
    dispatchError: string | null;
  };
  notification: {
    enabled: boolean;
    recipientCount: number;
    operationId: string | null;
    status: "disabled" | "not_needed" | "queued" | "queue_failed";
    dispatchError: string | null;
  };
};

type ScheduleWorkspaceOptions = {
  includePublicationConflicts?: boolean;
  bypassCache?: boolean;
};

/** Shared by schedule workflows: the environment and the service's
 * Airtable-guarded workspace loader. */
export type ScheduleWorkflowContext = {
  env: CloudflareEnvironment;
  getWorkspace: (
    viewer: ScheduleEventScope,
    options?: ScheduleWorkspaceOptions,
  ) => Promise<ScheduleWorkspace>;
};

type ScheduleContext = ScheduleWorkflowContext & {
  airtable: AirtableProviderBoundary;
  projectionDepth: number;
};

function createScheduleContext(
  env: CloudflareEnvironment,
  dependencies: { airtable?: AirtableProviderBoundary },
  getWorkspace: ScheduleWorkflowContext["getWorkspace"],
): ScheduleContext {
  return {
    env,
    airtable: dependencies.airtable ?? new AirtableProviderBoundary(env),
    projectionDepth: 0,
    getWorkspace,
  };
}

async function queueSessionWebhook(
  context: ScheduleContext,
  viewer: Viewer,
  origin: ScheduleActionOrigin,
  input: {
    eventType: "session.created" | "session.updated";
    sessionId: string;
    revision: number;
    data: Record<string, unknown>;
  },
) {
  try {
    const deliveries = await new WebhookService(context.env).queueEvent(
      webhookActorForAudit(viewer, origin),
      {
        eventType: input.eventType,
        entityType: "session",
        entityId: input.sessionId,
        idempotencyKey: `${input.eventType}:${input.sessionId}:${input.revision}`,
        correlationId: `${input.sessionId}:${input.revision}`,
        data: input.data,
      },
    );
    return {
      deliveries,
      warning: deliveries.some((delivery) => delivery.status === "queue_failed")
        ? "One or more outbound webhook deliveries require retry."
        : null,
    };
  } catch (error) {
    const candidate = error instanceof Error ? error.name : "UnknownError";
    const errorName = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/u.test(candidate)
      ? candidate
      : "UnknownError";
    console.error(
      JSON.stringify({
        level: "error",
        subsystem: "schedule-session-webhook",
        event: "record-failed",
        errorName,
        message: "The schedule session webhook event could not be recorded.",
      }),
    );
    return {
      deliveries: [],
      warning: "The outbound webhook event could not be recorded.",
    };
  }
}

async function projectCommand<T>(
  context: ScheduleContext,
  viewer: ScheduleEventScope & { personId?: string | null },
  operation: string,
  input: unknown,
  execute: () => Promise<T>,
  identity?: string | { idempotencyKey: string; requestHash: string },
) {
  const key =
    typeof identity === "string"
      ? identity
      : (identity?.idempotencyKey ??
        (await airtableCommandKey(operation, viewer, input)));
  return context.airtable.executeIdempotent(
    {
      organisationId: viewer.organisationId,
      eventId: viewer.eventId,
      personId: viewer.personId ?? null,
    },
    {
      idempotencyKey: key,
      operation,
      ...(typeof identity === "object"
        ? { requestHash: identity.requestHash }
        : {}),
    },
    async () => {
      context.projectionDepth += 1;
      try {
        return await execute();
      } finally {
        context.projectionDepth -= 1;
      }
    },
  );
}

async function projectIntentCommand<T>(
  context: ScheduleContext,
  viewer: ScheduleEventScope & { personId?: string | null },
  operation: string,
  intentId: string,
  input: unknown,
  execute: () => Promise<T>,
) {
  return context.airtable.executeIdempotent(
    {
      organisationId: viewer.organisationId,
      eventId: viewer.eventId,
      personId: viewer.personId ?? null,
    },
    await airtableIntentCommand(operation, viewer, intentId, input),
    async () => {
      context.projectionDepth += 1;
      try {
        return await execute();
      } finally {
        context.projectionDepth -= 1;
      }
    },
  );
}

async function getWorkspace(
  context: ScheduleContext,
  viewer: ScheduleEventScope,
  options: ScheduleWorkspaceOptions = {},
): Promise<ScheduleWorkspace> {
  if (context.projectionDepth === 0) {
    await context.airtable.assertReadable(viewer, {
      bypassCache: options.bypassCache,
    });
  }
  return loadScheduleWorkspaceD1(context.env, viewer, {
    includePublicationConflicts: options.includePublicationConflicts,
  });
}

async function confirmAutoPlacement(
  context: ScheduleContext,
  viewer: Viewer,
  input: unknown,
): Promise<ScheduleAutoPlacementResult> {
  const parsed = scheduleAutoPlacementConfirmSchema.parse(input);
  const requestHash = await autoPlacementRequestHash(parsed);
  return projectCommand(
    context,
    viewer,
    "schedule.auto_place",
    parsed,
    () => confirmD1(context, viewer, parsed, requestHash),
    {
      idempotencyKey: `airtable:${viewer.eventId}:schedule.auto_place:actor:${viewer.personId}:${parsed.idempotencyKey}`,
      requestHash,
    },
  );
}

async function getConflictedSessionIds(
  context: ScheduleContext,
  viewer: ScheduleEventScope,
  scheduleVersionId: string,
) {
  await context.airtable.assertReadable(viewer);
  const rows = await context.env.DB.prepare(
    `SELECT DISTINCT entry.session_id AS sessionId
         FROM events event
         JOIN schedule_versions version
           ON version.event_id = event.id AND version.id = ?
         JOIN schedule_entries entry
           ON entry.event_id = version.event_id
          AND entry.schedule_version_id = version.id
         JOIN schedule_conflicts conflict
           ON conflict.event_id = entry.event_id
          AND conflict.schedule_version_id = entry.schedule_version_id
          AND (conflict.primary_entry_id = entry.id
            OR conflict.conflicting_entry_id = entry.id)
        WHERE event.id = ? AND event.organisation_id = ?
          AND conflict.resolved_at IS NULL
        ORDER BY entry.session_id`,
  )
    .bind(scheduleVersionId, viewer.eventId, viewer.organisationId)
    .all<{ sessionId: string }>();
  return rows.results.map((row) => row.sessionId);
}

async function createDraft(
  context: ScheduleContext,
  viewer: Viewer,
  intentId: string = crypto.randomUUID(),
) {
  return projectIntentCommand(
    context,
    viewer,
    "schedule.draft.create",
    intentId,
    {},
    () => createDraftD1(context, viewer),
  );
}

async function place(
  context: ScheduleContext,
  viewer: Viewer,
  input: unknown,
  command?: SchedulePlacementCommand,
): Promise<SchedulePlacementResult> {
  if (command) {
    if (command.actorId !== `assistant:${viewer.personId}`) {
      throw new Error(
        "The schedule placement idempotency actor must match the authenticated person.",
      );
    }
    if (
      !command.idempotencyKey.startsWith("assistant:") ||
      command.idempotencyKey.length <= "assistant:".length
    ) {
      throw new Error(
        "Assistant schedule placement idempotency keys must identify the approved proposal.",
      );
    }
    if (!/^[0-9a-f]{64}$/u.test(command.requestHash)) {
      throw new Error(
        "Assistant schedule placement request hashes must be lowercase SHA-256 values.",
      );
    }
  }
  const projectionIdentity = command
    ? {
        idempotencyKey: `airtable:${viewer.eventId}:schedule.entry.place:${command.actorId}:${command.idempotencyKey}`,
        requestHash: command.requestHash,
      }
    : undefined;
  return projectCommand(
    context,
    viewer,
    "schedule.entry.place",
    input,
    () => placeD1(context, viewer, input, command),
    projectionIdentity,
  );
}

async function createBreak(
  context: ScheduleContext,
  viewer: Viewer,
  input: unknown,
) {
  const result = await projectCommand(
    context,
    viewer,
    "schedule.break.create",
    input,
    () => createBreakD1(context, viewer, input),
  );
  const webhook = await queueSessionWebhook(context, viewer, "admin_ui", {
    eventType: "session.created",
    sessionId: result.sessionId,
    revision: 1,
    data: { format: "break", revision: 1 },
  });
  return {
    ...result,
    webhookDeliveries: webhook.deliveries,
    webhookWarning: webhook.warning,
  };
}

async function updateSessionResources(
  context: ScheduleContext,
  viewer: Viewer,
  input: unknown,
) {
  const result = await projectCommand(
    context,
    viewer,
    "schedule.session_resources.update",
    input,
    () => updateSessionResourcesD1(context, viewer, input),
  );
  const webhook = await queueSessionWebhook(context, viewer, "admin_ui", {
    eventType: "session.updated",
    sessionId: result.sessionId,
    revision: result.revision,
    data: {
      revision: result.revision,
      changedFields: ["requiredResources"],
    },
  });
  return {
    ...result,
    webhookDeliveries: webhook.deliveries,
    webhookWarning: webhook.warning,
  };
}

async function commitSessionContent(
  context: ScheduleContext,
  viewer: Viewer,
  input: unknown,
  origin: ScheduleActionOrigin,
  history: {
    changeKind: "edit" | "restore";
    restoredFromRevisionId: string | null;
  },
) {
  const parsed = scheduleSessionCommandSchema.parse(input);
  const requestHash = await airtableCommandKey(
    "schedule.session_content.save.request",
    viewer,
    {
      ...parsed,
      idempotencyKey: undefined,
    },
  );
  const projectionKey = `airtable:${viewer.eventId}:schedule.session_content.save:actor:${viewer.personId}:${parsed.idempotencyKey}`;
  const result = await projectCommand(
    context,
    viewer,
    "schedule.session_content.save",
    parsed,
    () =>
      updateSessionContentD1(
        context,
        viewer,
        parsed,
        requestHash,
        history,
        origin,
      ),
    { idempotencyKey: projectionKey, requestHash },
  );
  const webhook = await queueSessionWebhook(context, viewer, origin, {
    eventType: "session.updated",
    sessionId: result.sessionId,
    revision: result.revision,
    data: {
      revision: result.revision,
      changedFields: [
        "title",
        "description",
        "format",
        "durationMinutes",
        "trackId",
        "visibility",
        "requiredResources",
      ],
    },
  });
  return {
    ...result,
    webhookDeliveries: webhook.deliveries,
    webhookWarning: webhook.warning,
  };
}

async function updateSessionContent(
  context: ScheduleContext,
  viewer: Viewer,
  input: unknown,
  origin: ScheduleActionOrigin,
) {
  return commitSessionContent(context, viewer, input, origin, {
    changeKind: "edit",
    restoredFromRevisionId: null,
  });
}

async function restoreSessionContent(
  context: ScheduleContext,
  viewer: Viewer,
  input: unknown,
  restoredFromRevisionId: string,
  origin: ScheduleActionOrigin,
) {
  if (!restoredFromRevisionId.trim()) {
    throw new ScheduleConfigurationError(
      "A content revision is required for restoration.",
    );
  }
  return commitSessionContent(context, viewer, input, origin, {
    changeKind: "restore",
    restoredFromRevisionId,
  });
}

async function updateScheduleNotes(
  context: ScheduleContext,
  viewer: Viewer,
  input: unknown,
) {
  const parsed = scheduleNotesSchema.parse(input);
  const requestHash = await airtableCommandKey(
    "schedule.notes.save.request",
    viewer,
    { ...parsed, idempotencyKey: undefined },
  );
  return projectCommand(
    context,
    viewer,
    "schedule.notes.save",
    parsed,
    () => updateScheduleNotesD1(context, viewer, parsed, requestHash),
    {
      idempotencyKey: `airtable:${viewer.eventId}:schedule.notes.save:actor:${viewer.personId}:${parsed.idempotencyKey}`,
      requestHash,
    },
  );
}

async function updatePolicies(
  context: ScheduleContext,
  viewer: Viewer,
  input: unknown,
) {
  return projectCommand(
    context,
    viewer,
    "schedule.policies.update",
    input,
    () => updatePoliciesD1(context, viewer, input),
  );
}

async function unassign(
  context: ScheduleContext,
  viewer: Viewer,
  input: unknown,
): Promise<ScheduleUnassignmentResult> {
  return projectCommand(context, viewer, "schedule.entry.unassign", input, () =>
    unassignD1(context, viewer, input),
  );
}

async function undo(
  context: ScheduleContext,
  viewer: Viewer,
  input: unknown,
): Promise<ScheduleUndoResult> {
  return projectCommand(context, viewer, "schedule.entry.undo", input, () =>
    undoD1(context, viewer, input),
  );
}

async function publish(
  context: ScheduleContext,
  viewer: ScheduleEventScope & Partial<Pick<Viewer, "personId">>,
  input: unknown,
  auditActor?: ScheduleAuditActor,
  command?: SchedulePublicationCommand,
) {
  const projectionKey = command
    ? {
        idempotencyKey: `airtable:${viewer.eventId}:schedule.publish:api:${command.actorId}:${command.idempotencyKey}`,
        requestHash: command.requestHash,
      }
    : undefined;
  return projectCommand(
    context,
    viewer,
    "schedule.publish",
    input,
    () => publishD1(context, viewer, input, auditActor, command),
    projectionKey,
  );
}

export class ScheduleService {
  private readonly context: ScheduleContext;

  constructor(
    env: CloudflareEnvironment,
    dependencies: { airtable?: AirtableProviderBoundary } = {},
  ) {
    // Workflows load through the instance method so subclasses that override
    // getWorkspace (as the race tests do) still intercept every load.
    this.context = createScheduleContext(env, dependencies, (viewer, options) =>
      this.getWorkspace(viewer, options),
    );
  }

  getWorkspace(...args: ContextArguments<typeof getWorkspace>) {
    return getWorkspace(this.context, ...args);
  }

  previewAutoPlacement(...args: ContextArguments<typeof previewAutoPlacement>) {
    return previewAutoPlacement(this.context, ...args);
  }

  confirmAutoPlacement(...args: ContextArguments<typeof confirmAutoPlacement>) {
    return confirmAutoPlacement(this.context, ...args);
  }

  listScenarios(...args: ContextArguments<typeof listScenarios>) {
    return listScenarios(this.context, ...args);
  }

  createScenario(...args: ContextArguments<typeof createScenario>) {
    return createScenario(this.context, ...args);
  }

  discardScenario(...args: ContextArguments<typeof discardScenario>) {
    return discardScenario(this.context, ...args);
  }

  getConflictedSessionIds(
    ...args: ContextArguments<typeof getConflictedSessionIds>
  ) {
    return getConflictedSessionIds(this.context, ...args);
  }

  createDraft(...args: ContextArguments<typeof createDraft>) {
    return createDraft(this.context, ...args);
  }

  place(...args: ContextArguments<typeof place>) {
    return place(this.context, ...args);
  }

  createBreak(...args: ContextArguments<typeof createBreak>) {
    return createBreak(this.context, ...args);
  }

  updateSessionResources(
    ...args: ContextArguments<typeof updateSessionResources>
  ) {
    return updateSessionResources(this.context, ...args);
  }

  updateSessionContent(...args: ContextArguments<typeof updateSessionContent>) {
    return updateSessionContent(this.context, ...args);
  }

  restoreSessionContent(
    ...args: ContextArguments<typeof restoreSessionContent>
  ) {
    return restoreSessionContent(this.context, ...args);
  }

  updateScheduleNotes(...args: ContextArguments<typeof updateScheduleNotes>) {
    return updateScheduleNotes(this.context, ...args);
  }

  updatePolicies(...args: ContextArguments<typeof updatePolicies>) {
    return updatePolicies(this.context, ...args);
  }

  unassign(...args: ContextArguments<typeof unassign>) {
    return unassign(this.context, ...args);
  }

  undo(...args: ContextArguments<typeof undo>) {
    return undo(this.context, ...args);
  }

  summarizeReviewLinks(...args: ContextArguments<typeof summarizeReviewLinks>) {
    return summarizeReviewLinks(this.context, ...args);
  }

  listReviewLinks(...args: ContextArguments<typeof listReviewLinks>) {
    return listReviewLinks(this.context, ...args);
  }

  createReviewLink(...args: ContextArguments<typeof createReviewLink>) {
    return createReviewLink(this.context, ...args);
  }

  revokeReviewLink(...args: ContextArguments<typeof revokeReviewLink>) {
    return revokeReviewLink(this.context, ...args);
  }

  publish(viewer: Viewer, input: unknown): Promise<SchedulePublicationResult>;
  publish(
    viewer: ScheduleEventScope,
    input: unknown,
    auditActor: ScheduleAuditActor,
    command?: SchedulePublicationCommand,
  ): Promise<SchedulePublicationResult>;
  publish(
    viewer: ScheduleEventScope & Partial<Pick<Viewer, "personId">>,
    input: unknown,
    auditActor?: ScheduleAuditActor,
    command?: SchedulePublicationCommand,
  ) {
    return publish(this.context, viewer, input, auditActor, command);
  }
}
