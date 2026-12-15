import type {
  ScheduleEntry,
  SchedulePlacementSessionUpdate,
  SchedulePlacementWarning,
} from "~/modules/schedule/schedule-service.server";
import type { SchedulePlannerWorkspaceData } from "./schedule-planner-panel-types";
import {
  conflictEntryIds,
  isPositiveSafeInteger,
  isRecord,
  isScheduleActionConflictNotice,
} from "./schedule-planner-workspace-helpers";

export type PendingSchedulePlacement = {
  scheduleVersionId: string;
  scheduleRevision: number;
  entry: ScheduleEntry;
};

export type CommittedScheduleMove = {
  scheduleVersionId: string;
  placement: ScheduleEntry;
  session: SchedulePlacementSessionUpdate;
  scheduleRevision: number;
  warnings: SchedulePlacementWarning[];
};

const scheduleConflictTypes = new Set<SchedulePlacementWarning["type"]>([
  "event_boundary",
  "room",
  "speaker",
  "track",
  "capacity",
  "required_resource",
  "resource_configuration",
  "room_resource",
  "turnaround",
  "speaker_unavailable",
]);

function isScheduleConflictNotice(
  value: unknown,
): value is SchedulePlacementWarning {
  return (
    isScheduleActionConflictNotice(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    scheduleConflictTypes.has(value.type as SchedulePlacementWarning["type"])
  );
}

export function isScheduleEntry(value: unknown): value is ScheduleEntry {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.sessionId === "string" &&
    value.sessionId.length > 0 &&
    typeof value.roomId === "string" &&
    value.roomId.length > 0 &&
    isPositiveSafeInteger(value.startsAt) &&
    isPositiveSafeInteger(value.endsAt) &&
    value.endsAt > value.startsAt &&
    isPositiveSafeInteger(value.revision)
  );
}

const contentStatuses = new Set<
  SchedulePlacementSessionUpdate["contentStatus"]
>(["draft", "in_review", "approved", "changes_requested"]);

function isSchedulePlacementSessionUpdate(
  value: unknown,
): value is SchedulePlacementSessionUpdate {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    isPositiveSafeInteger(value.durationMinutes) &&
    value.durationMinutes >= 5 &&
    value.durationMinutes <= 480 &&
    typeof value.contentStatus === "string" &&
    contentStatuses.has(
      value.contentStatus as SchedulePlacementSessionUpdate["contentStatus"],
    ) &&
    isPositiveSafeInteger(value.contentRevision) &&
    (value.status === "scheduled" || value.status === "published") &&
    isPositiveSafeInteger(value.revision)
  );
}

export function committedScheduleMove(
  value: unknown,
): CommittedScheduleMove | null {
  if (
    !isRecord(value) ||
    value.intent !== "place" ||
    value.committed !== true ||
    value.skipRevalidation !== true ||
    typeof value.scheduleVersionId !== "string" ||
    !value.scheduleVersionId.trim() ||
    !isScheduleEntry(value.placement) ||
    !isSchedulePlacementSessionUpdate(value.session) ||
    value.session.id !== value.placement.sessionId ||
    value.session.durationMinutes * 60 !==
      value.placement.endsAt - value.placement.startsAt ||
    !isPositiveSafeInteger(value.scheduleRevision) ||
    !Array.isArray(value.warnings) ||
    !value.warnings.every(
      (warning) =>
        isScheduleConflictNotice(warning) && warning.severity === "warning",
    )
  ) {
    return null;
  }
  return {
    scheduleVersionId: value.scheduleVersionId,
    placement: value.placement,
    session: value.session,
    scheduleRevision: value.scheduleRevision,
    warnings: value.warnings,
  };
}

export function needsAuthoritativeScheduleMoveRefresh(value: unknown) {
  if (
    !isRecord(value) ||
    value.intent !== "place" ||
    value.skipRevalidation !== true
  )
    return false;
  // Only a definitive rejection can skip the read without a complete
  // move. A missing commit flag is not evidence that the write failed.
  const rejected =
    value.ok === false &&
    value.committed !== true &&
    typeof value.error === "string" &&
    !("placement" in value) &&
    !("undo" in value);
  return !rejected && committedScheduleMove(value) === null;
}

function isPlacementResult(result: Record<string, unknown>) {
  return (
    result.intent === "place" ||
    "undo" in result ||
    "restoredPlacement" in result
  );
}

// Delivery belongs to the committed action. It cannot be inferred from
// the current revision, which only governs the placement and Undo controls.
export function placementDeliveryWarning(result: unknown) {
  return isRecord(result) &&
    isPlacementResult(result) &&
    result.committed === true &&
    result.ok === false &&
    typeof result.message === "string" &&
    result.message.trim() &&
    typeof result.scheduleVersionId === "string" &&
    result.scheduleVersionId.trim() &&
    isPositiveSafeInteger(result.scheduleRevision)
    ? result.message
    : null;
}

// An invalid result must reach the invalid-response notice without
// exposing its controls. An obsolete result has no current controls.
export function scheduleActionForVersion<T>(
  result: T,
  version: { id: string; revision: number } | null,
): T | null | undefined {
  if (result === undefined) return undefined;
  if (!isRecord(result) || needsAuthoritativeScheduleMoveRefresh(result))
    return null;
  if (result.intent === "place" && result.committed !== true) {
    // A real rejection has no committed revision. A success notice needs
    // proof of the write even when the response requests a full reload.
    return result.ok !== true &&
      typeof result.error === "string" &&
      !("message" in result) &&
      !("placement" in result) &&
      !("undo" in result)
      ? result
      : null;
  }
  if (!isPlacementResult(result)) return result;
  if (
    typeof result.scheduleVersionId !== "string" ||
    !result.scheduleVersionId.trim() ||
    !isPositiveSafeInteger(result.scheduleRevision)
  )
    return null;
  return result.scheduleVersionId === version?.id &&
    result.scheduleRevision === version.revision
    ? result
    : undefined;
}

// Router and editor reads race on the same board. Record their order when
// issued, before either waits for the server.
let lastPlannerRead = 0;
export function beginPlannerRead() {
  return ++lastPlannerRead;
}

export type PlannerRevisionMinimum = {
  versionNumber: number;
  schedule: number;
  event: number;
  policy: number;
};

export function plannerRevisions(
  workspace: SchedulePlannerWorkspaceData,
): PlannerRevisionMinimum {
  // Before the first draft there is no schedule revision to require.
  return {
    versionNumber: workspace.version?.versionNumber ?? 0,
    schedule: workspace.version?.revision ?? 0,
    event: workspace.event.revision,
    policy: workspace.policyRevision,
  };
}

// Draft creation allocates the next version number within the event.
// Only the schedule revision restarts with a new version.
function coversSchedule(
  read: PlannerRevisionMinimum,
  minimum: PlannerRevisionMinimum,
) {
  return (
    read.versionNumber > minimum.versionNumber ||
    (read.versionNumber === minimum.versionNumber &&
      read.schedule >= minimum.schedule)
  );
}

function coversRevisions(
  read: PlannerRevisionMinimum,
  minimum: PlannerRevisionMinimum,
) {
  return (
    coversSchedule(read, minimum) &&
    read.event >= minimum.event &&
    read.policy >= minimum.policy
  );
}

export function meetsPlannerMinimum(
  workspace: SchedulePlannerWorkspaceData,
  minimum: PlannerRevisionMinimum | null,
) {
  return !minimum || coversRevisions(plannerRevisions(workspace), minimum);
}

export function mergePlannerMinimum(
  previous: PlannerRevisionMinimum | null,
  observed: PlannerRevisionMinimum,
): PlannerRevisionMinimum {
  if (!previous) return observed;
  if (coversRevisions(previous, observed)) return previous;
  const latest = coversSchedule(observed, previous) ? observed : previous;
  return {
    ...latest,
    event: Math.max(previous.event, observed.event),
    policy: Math.max(previous.policy, observed.policy),
  };
}

function samePlannerScope(
  current: SchedulePlannerWorkspaceData,
  incoming: SchedulePlannerWorkspaceData,
) {
  return (
    current.recoveryScope.eventId === incoming.recoveryScope.eventId &&
    current.recoveryScope.personId === incoming.recoveryScope.personId
  );
}

// A single planner response can span several D1 queries. When each read
// is newer in a different respect, neither can stand in for the other.
export function mixedPlannerRevisions(
  current: SchedulePlannerWorkspaceData,
  incoming: SchedulePlannerWorkspaceData,
): PlannerRevisionMinimum | null {
  if (!samePlannerScope(current, incoming)) return null;
  const before = plannerRevisions(current);
  const next = plannerRevisions(incoming);
  return coversRevisions(before, next) || coversRevisions(next, before)
    ? null
    : mergePlannerMinimum(before, next);
}

// Only navigation can switch workspaces or schedule versions. Within
// one event both router and editor reads must respect revision order.
export function reconcileScheduleWorkspace(
  current: SchedulePlannerWorkspaceData,
  incoming: SchedulePlannerWorkspaceData,
  source: "loader" | "editor",
) {
  if (!samePlannerScope(current, incoming))
    return source === "loader" ? incoming : current;
  const before = plannerRevisions(current);
  const next = plannerRevisions(incoming);
  if (!coversRevisions(next, before)) return current;
  if (current.version?.id !== incoming.version?.id)
    return source === "loader" ? incoming : current;
  // Bulk edits can archive or restore sessions without advancing any of
  // those revisions. Only use request order to settle an exact tie.
  if (
    coversRevisions(before, next) &&
    (incoming.clientReadOrder ?? 0) < (current.clientReadOrder ?? 0)
  )
    return current;
  return incoming;
}

export function applyOptimisticSchedulePlacement(
  workspace: SchedulePlannerWorkspaceData,
  pending: PendingSchedulePlacement | null,
): SchedulePlannerWorkspaceData {
  if (
    !pending ||
    workspace.version?.status !== "draft" ||
    workspace.version.id !== pending.scheduleVersionId ||
    workspace.version.revision !== pending.scheduleRevision
  )
    return workspace;
  const existingIndex = workspace.entries.findIndex(
    (entry) => entry.sessionId === pending.entry.sessionId,
  );
  const entries = [...workspace.entries];
  if (existingIndex === -1) entries.push(pending.entry);
  else entries[existingIndex] = pending.entry;
  return { ...workspace, entries };
}

export function reconcileCommittedScheduleMove(
  workspace: SchedulePlannerWorkspaceData,
  result: CommittedScheduleMove,
): SchedulePlannerWorkspaceData {
  if (
    workspace.version?.id !== result.scheduleVersionId ||
    result.scheduleRevision < workspace.version.revision
  )
    return workspace;
  const movedEntryId = result.placement.id;
  // A full read can observe the committed move before its response arrives.
  // Its calendar, publication preview and review disclosures are current.
  if (
    workspace.version.revision === result.scheduleRevision &&
    workspace.entries.some(
      (entry) =>
        entry.id === movedEntryId &&
        entry.revision === result.placement.revision,
    )
  )
    return workspace;
  const entries = workspace.entries.map((entry) =>
    entry.sessionId === result.placement.sessionId ? result.placement : entry,
  );
  const sessions = workspace.sessions.map((session) =>
    session.id === result.session.id
      ? { ...session, ...result.session }
      : session,
  );
  const retainedConflicts = workspace.conflicts.filter(
    (conflict) => !conflictEntryIds(conflict).includes(movedEntryId),
  );
  const nextConflicts = result.warnings.map((warning) => ({
    ...warning,
    entryIds: [movedEntryId, warning.conflictingEntryId].filter(
      (entryId): entryId is string => Boolean(entryId),
    ),
  }));
  const conflicts = [...retainedConflicts, ...nextConflicts];
  const focusRemoved =
    workspace.focusedConflictId &&
    !conflicts.some((conflict) => conflict.id === workspace.focusedConflictId);
  const retainedPublicationConflicts = workspace.publicationConflicts.filter(
    (conflict) => !conflict.entryIds.includes(movedEntryId),
  );
  const calendarPreviews = Object.fromEntries(
    Object.entries(workspace.calendarPreviews).filter(
      ([sessionId]) => sessionId !== result.placement.sessionId,
    ),
  );

  return {
    ...workspace,
    version: { ...workspace.version, revision: result.scheduleRevision },
    entries,
    sessions,
    conflicts,
    ...(focusRemoved
      ? { focusedConflictId: null, conflictUnavailable: true }
      : {}),
    publicationConflicts: [...retainedPublicationConflicts, ...nextConflicts],
    calendarPreviews,
    // This is refreshed only when the operator asks to publish. Keeping an old
    // diff after an optimistic move would be worse than making that boundary
    // perform its deliberate authoritative read.
    publicationPreview: null,
    // Confirmation hash and disclosures are loader-derived. Keeping them after
    // a skip-revalidation move would submit a new revision with a stale hash.
    reviewLinkSummary: workspace.reviewLinkSummary
      ? {
          canCreate: workspace.reviewLinkSummary.canCreate,
          blockedReason: workspace.reviewLinkSummary.blockedReason,
          entryCount: 0,
          speakerNameCount: 0,
          projectionHash: null,
          disclosures: [],
        }
      : workspace.reviewLinkSummary,
  };
}
