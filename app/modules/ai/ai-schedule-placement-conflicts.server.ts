import {
  detectScheduleConflicts,
  type ScheduleConflict,
  type ScheduledItem,
} from "~/modules/schedule/schedule-rules";
import type { SchedulePlacementInput } from "~/modules/schedule/schedule-schema";
import type { ScheduleService } from "~/modules/schedule/schedule-service.server";

type ScheduleWorkspace = Awaited<ReturnType<ScheduleService["getWorkspace"]>>;

/**
 * Runs the same deterministic conflict rules as ScheduleService.place for one
 * proposed placement, so a preview and its approval compare identical inputs.
 */
export function assistantPlacementConflicts(
  workspace: ScheduleWorkspace,
  input: SchedulePlacementInput,
) {
  const session = workspace.sessions.find(
    (candidate) => candidate.id === input.sessionId,
  );
  const room = workspace.rooms.find(
    (candidate) => candidate.id === input.roomId,
  );
  if (!session || !room) return null;
  const currentEntry = workspace.entries.find(
    (entry) => entry.sessionId === session.id,
  );
  const sessionById = new Map(
    workspace.sessions.map((candidate) => [candidate.id, candidate]),
  );
  const existing: ScheduledItem[] = workspace.entries.map((entry) => {
    const scheduledSession = sessionById.get(entry.sessionId);
    if (!scheduledSession) {
      throw new Error(
        `Schedule entry ${entry.id} references an unavailable session.`,
      );
    }
    return {
      entryId: entry.id,
      sessionId: entry.sessionId,
      roomId: entry.roomId,
      startsAt: entry.startsAt,
      endsAt: entry.endsAt,
      trackId: scheduledSession.trackId,
      trackExclusive: scheduledSession.trackExclusive,
      speakerIds: scheduledSession.speakerIds,
      speakerNames: scheduledSession.speakerNames,
      requiredResources: scheduledSession.requiredResources,
      expectedAttendance: scheduledSession.expectedAttendance,
      title: scheduledSession.title,
    };
  });
  const conflicts = detectScheduleConflicts({
    candidate: {
      sessionId: session.id,
      title: session.title,
      roomId: room.id,
      startsAt: input.startsAt,
      endsAt: input.endsAt,
      trackId: session.trackId,
      trackExclusive: session.trackExclusive,
      speakerIds: session.speakerIds,
      speakerNames: session.speakerNames,
      requiredResources: session.requiredResources,
      expectedAttendance: session.expectedAttendance,
    },
    existing,
    rooms: workspace.rooms,
    eventStartsAt: workspace.event.startsAt,
    eventEndsAt: workspace.event.endsAt,
    eventTimezone: workspace.event.timezone,
    policies: workspace.policies,
    speakerBlackouts: workspace.speakerBlackouts,
    excludeEntryId: currentEntry?.id,
  });
  return { session, room, currentEntry, conflicts };
}

/** Order-independent identity of the conflicts a placement preview showed. */
export function placementConflictFingerprint(
  conflicts: ReadonlyArray<
    Pick<ScheduleConflict, "severity" | "message" | "conflictingEntryId"> & {
      type: string;
    }
  >,
) {
  return JSON.stringify(
    conflicts
      .map((conflict) => [
        conflict.type,
        conflict.severity,
        conflict.message,
        conflict.conflictingEntryId ?? null,
      ])
      .sort((left, right) =>
        JSON.stringify(left).localeCompare(JSON.stringify(right)),
      ),
  );
}
