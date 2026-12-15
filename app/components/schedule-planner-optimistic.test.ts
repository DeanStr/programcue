import { describe, expect, it } from "vitest";
import {
  applyOptimisticSchedulePlacement,
  beginPlannerRead,
  committedScheduleMove,
  meetsPlannerMinimum,
  mergePlannerMinimum,
  mixedPlannerRevisions,
  needsAuthoritativeScheduleMoveRefresh,
  plannerRevisions,
  reconcileCommittedScheduleMove,
  reconcileScheduleWorkspace,
  scheduleActionForVersion,
} from "./schedule-planner-optimistic";
import type { SchedulePlannerWorkspaceData } from "./schedule-planner-panel-types";

const originalEntry = {
  id: "entry-one",
  sessionId: "session-one",
  roomId: "room-one",
  startsAt: 1_800_000_000,
  endsAt: 1_800_003_600,
  revision: 2,
};

const originalSession = {
  id: "session-one",
  durationMinutes: 60,
  contentStatus: "approved",
  contentRevision: 4,
  status: "scheduled",
  revision: 5,
};

function workspaceFixture() {
  return {
    recoveryScope: { personId: "admin", eventId: "one" },
    event: { id: "one", revision: 4 },
    policyRevision: 2,
    version: {
      id: "version-one",
      versionNumber: 2,
      status: "draft",
      revision: 7,
      notes: "",
    },
    entries: [originalEntry],
    sessions: [originalSession],
    conflicts: [
      {
        id: "old-conflict",
        type: "speaker",
        severity: "warning",
        message: "Old warning",
        entryIds: [originalEntry.id, "entry-two"],
      },
    ],
    publicationConflicts: [
      {
        type: "speaker",
        severity: "warning",
        message: "Old warning",
        conflictingEntryId: "entry-two",
        entryIds: [originalEntry.id, "entry-two"],
      },
    ],
    calendarPreviews: {
      [originalEntry.sessionId]: { payload: {}, ics: "stale calendar" },
      "session-two": { payload: {}, ics: "unchanged calendar" },
    },
    publicationPreview: { changes: {} },
    reviewLinkSummary: {
      canCreate: true,
      blockedReason: null,
      entryCount: 1,
      speakerNameCount: 1,
      projectionHash: "a".repeat(64),
      disclosures: [
        {
          title: "Stale session",
          room: "Stale room",
          startsAt: 1_800_000_000,
          speakers: ["Ada"],
        },
      ],
    },
  } as unknown as SchedulePlannerWorkspaceData;
}

describe("schedule planner reads", () => {
  it("keeps a published version when an older draft arrives last", () => {
    const draft = workspaceFixture();
    const published = workspaceFixture();
    if (!published.version) throw new Error("Missing test version");
    published.version.revision++;
    published.version.status = "published";
    const current = reconcileScheduleWorkspace(draft, published, "editor");
    expect(current).toBe(published);
    expect(reconcileScheduleWorkspace(current, draft, "loader")).toBe(
      published,
    );
    expect(reconcileScheduleWorkspace(current, draft, "editor")).toBe(
      published,
    );
  });

  it("keeps the newer session set on tied revisions in either response order", () => {
    const initial = workspaceFixture();
    const earlier = {
      ...workspaceFixture(),
      clientReadOrder: beginPlannerRead(),
    };
    const archived = {
      ...workspaceFixture(),
      sessions: [],
      entries: [],
      clientReadOrder: beginPlannerRead(),
    };
    const restored = {
      ...workspaceFixture(),
      clientReadOrder: beginPlannerRead(),
    };
    for (const source of ["loader", "editor"] as const) {
      expect(reconcileScheduleWorkspace(initial, archived, source)).toBe(
        archived,
      );
      expect(reconcileScheduleWorkspace(archived, earlier, source)).toBe(
        archived,
      );
      expect(reconcileScheduleWorkspace(archived, restored, source)).toBe(
        restored,
      );
      expect(reconcileScheduleWorkspace(restored, archived, source)).toBe(
        restored,
      );
    }
    earlier.event.revision++;
    expect(reconcileScheduleWorkspace(archived, earlier, "editor")).toBe(
      earlier,
    );
  });

  it.each(["event", "policy"])(
    "requires an authoritative read when schedule and %s revisions disagree",
    (kind) => {
      const current = workspaceFixture();
      const incoming = workspaceFixture();
      if (!incoming.version) throw new Error("Missing test version");
      incoming.version.revision++;
      if (kind === "event") current.event.revision++;
      else current.policyRevision++;
      for (const source of ["editor", "loader"] as const) {
        expect(reconcileScheduleWorkspace(current, incoming, source)).toBe(
          current,
        );
        expect(reconcileScheduleWorkspace(incoming, current, source)).toBe(
          incoming,
        );
      }
      const minimum = mixedPlannerRevisions(current, incoming);
      expect(meetsPlannerMinimum(current, minimum)).toBe(false);
      expect(meetsPlannerMinimum(incoming, minimum)).toBe(false);
      const fresh = { ...current, version: incoming.version };
      expect(meetsPlannerMinimum(fresh, minimum)).toBe(true);
      const replacement = {
        ...incoming.version,
        id: "new-draft",
        versionNumber: 3,
        revision: 1,
      };
      expect(
        meetsPlannerMinimum({ ...incoming, version: replacement }, minimum),
      ).toBe(false);
      expect(
        meetsPlannerMinimum({ ...current, version: replacement }, minimum),
      ).toBe(true);
      expect(mixedPlannerRevisions(current, fresh)).toBeNull();
      expect(reconcileScheduleWorkspace(current, fresh, "editor")).toBe(fresh);
    },
  );

  it.each(["event", "policy"])(
    "requires current %s settings on the first read of a new draft",
    (kind) => {
      const current = workspaceFixture();
      const next = workspaceFixture();
      if (!next.version) throw new Error("Missing test version");
      next.version = {
        ...next.version,
        versionNumber: 3,
        id: "next",
        revision: 1,
      };
      if (kind === "event") current.event.revision++;
      else current.policyRevision++;
      expect(reconcileScheduleWorkspace(current, next, "loader")).toBe(current);
      const minimum = mixedPlannerRevisions(current, next);
      expect(meetsPlannerMinimum(current, minimum)).toBe(false);
      expect(meetsPlannerMinimum(next, minimum)).toBe(false);
      const fresh = { ...current, version: next.version };
      expect(meetsPlannerMinimum(fresh, minimum)).toBe(true);
      expect(reconcileScheduleWorkspace(current, fresh, "loader")).toBe(fresh);
      expect(reconcileScheduleWorkspace(fresh, current, "loader")).toBe(fresh);
    },
  );

  it("keeps advances from every incomplete read until the same draft catches up", () => {
    const current = workspaceFixture();
    const start = plannerRevisions(current);
    const newerSchedule = {
      ...start,
      schedule: start.schedule + 1,
      event: start.event - 1,
    };
    const newerSettings = {
      ...start,
      event: start.event + 1,
      policy: start.policy + 1,
    };
    const minimum = mergePlannerMinimum(
      mergePlannerMinimum(start, newerSchedule),
      newerSettings,
    );
    expect(minimum).toEqual({
      ...newerSettings,
      schedule: newerSchedule.schedule,
    });
    expect(mergePlannerMinimum(minimum, start)).toBe(minimum);
    const next = { ...start, versionNumber: 3, schedule: 1 };
    const nextMinimum = mergePlannerMinimum(minimum, next);
    expect(nextMinimum).toEqual({
      ...newerSettings,
      versionNumber: 3,
      schedule: 1,
    });
    expect(mergePlannerMinimum(nextMinimum, newerSchedule)).toBe(nextMinimum);
  });

  it("keeps the newer event and policy settings when schedule revisions tie", () => {
    const stale = workspaceFixture();
    const latest = workspaceFixture();
    latest.event.revision++;
    latest.calendarPreviews[originalEntry.sessionId]!.ics =
      "refreshed location";
    expect(reconcileScheduleWorkspace(latest, stale, "editor")).toBe(latest);
    expect(reconcileScheduleWorkspace(latest, stale, "loader")).toBe(latest);
    expect(reconcileScheduleWorkspace(stale, latest, "editor")).toBe(latest);
    stale.event.revision = latest.event.revision;
    latest.policyRevision++;
    expect(reconcileScheduleWorkspace(latest, stale, "editor")).toBe(latest);
    expect(reconcileScheduleWorkspace(latest, stale, "loader")).toBe(latest);
  });

  it("retains the calendar and publication previews and disclosures loaded after a placement", () => {
    const fresh = workspaceFixture();
    const result = committedScheduleMove({
      intent: "place",
      committed: true,
      skipRevalidation: true,
      scheduleVersionId: "version-one",
      placement: { ...originalEntry },
      session: { ...originalSession },
      scheduleRevision: 7,
      warnings: [],
    });
    if (!result) throw new Error("Missing test placement");
    const next = reconcileCommittedScheduleMove(fresh, result);
    expect(next.calendarPreviews).toEqual(fresh.calendarPreviews);
    expect(next.publicationPreview).toEqual(fresh.publicationPreview);
    expect(next.reviewLinkSummary).toEqual(fresh.reviewLinkSummary);
  });

  it("accepts same-revision metadata and lets only the loader switch scopes", () => {
    const current = workspaceFixture();
    const other = workspaceFixture();
    other.focusedSessionId = originalEntry.sessionId;
    expect(reconcileScheduleWorkspace(current, other, "loader")).toBe(other);
    if (!other.version) throw new Error("Missing test version");
    other.version.revision--;
    other.recoveryScope.eventId = "two";
    expect(reconcileScheduleWorkspace(current, other, "loader")).toBe(other);
    expect(reconcileScheduleWorkspace(current, other, "editor")).toBe(current);
    other.recoveryScope = current.recoveryScope;
    other.version.id = "version-two";
    other.version.versionNumber++;
    expect(reconcileScheduleWorkspace(current, other, "loader")).toBe(other);
    expect(reconcileScheduleWorkspace(current, other, "editor")).toBe(current);
  });
});

describe("optimistic schedule placement", () => {
  it("shows the proposed position without mutating loader data", () => {
    const workspace = workspaceFixture();
    const proposed = {
      ...originalEntry,
      roomId: "room-two",
      startsAt: originalEntry.startsAt + 900,
      endsAt: originalEntry.endsAt + 900,
    };

    const pending = {
      scheduleVersionId: "version-one",
      scheduleRevision: 7,
      entry: proposed,
    };
    const optimistic = applyOptimisticSchedulePlacement(workspace, pending);

    expect(optimistic.entries).toEqual([proposed]);
    expect(workspace.entries).toEqual([originalEntry]);
    expect(optimistic.version?.revision).toBe(7);
    if (!workspace.version) throw new Error("Missing test version");
    for (const change of [
      { revision: 8 },
      { id: "next-draft" },
      { status: "published" as const },
    ]) {
      const current = {
        ...workspace,
        version: { ...workspace.version, ...change },
      };
      expect(applyOptimisticSchedulePlacement(current, pending)).toBe(current);
    }
  });

  it("reconciles the authoritative entry without retaining stale previews", () => {
    const workspace = workspaceFixture();
    const placement = {
      ...originalEntry,
      roomId: "room-two",
      startsAt: originalEntry.startsAt + 900,
      endsAt: originalEntry.endsAt + 1_800,
      revision: 3,
    };
    const result = committedScheduleMove({
      ok: true,
      committed: true,
      intent: "place",
      skipRevalidation: true,
      scheduleVersionId: "version-one",
      placement,
      session: {
        ...originalSession,
        durationMinutes: 75,
        contentStatus: "draft",
        contentRevision: 5,
        revision: 6,
      },
      scheduleRevision: 8,
      warnings: [
        {
          id: "conflict-three",
          type: "turnaround",
          severity: "warning",
          message: "Short speaker turnaround.",
          conflictingEntryId: "entry-three",
        },
      ],
    });

    expect(result).not.toBeNull();
    const reconciled = reconcileCommittedScheduleMove(workspace, result!);
    expect(
      reconcileCommittedScheduleMove(reconciled, {
        ...result!,
        scheduleRevision: 7,
      }),
    ).toBe(reconciled);
    const linked = {
      ...workspace,
      focusedConflictId: workspace.conflicts[0]!.id,
      conflictUnavailable: false,
    };
    expect(reconcileCommittedScheduleMove(linked, result!)).toMatchObject({
      focusedConflictId: null,
      conflictUnavailable: true,
    });
    const unrelated = { ...linked.conflicts[0]!, entryIds: ["other"] };
    expect(
      reconcileCommittedScheduleMove(
        { ...linked, conflicts: [unrelated] },
        result!,
      ),
    ).toMatchObject({
      focusedConflictId: unrelated.id,
      conflictUnavailable: false,
    });
    expect(reconciled.entries).toEqual([placement]);
    expect(reconciled.sessions).toEqual([
      {
        ...originalSession,
        durationMinutes: 75,
        contentStatus: "draft",
        contentRevision: 5,
        revision: 6,
      },
    ]);
    expect(reconciled.version?.revision).toBe(8);
    expect(reconciled.conflicts).toEqual([
      expect.objectContaining({
        id: "conflict-three",
        type: "turnaround",
        entryIds: [originalEntry.id, "entry-three"],
      }),
    ]);
    expect(reconciled.publicationConflicts).toEqual([
      expect.objectContaining({ type: "turnaround" }),
    ]);
    expect(reconciled.calendarPreviews).toEqual({
      "session-two": { payload: {}, ics: "unchanged calendar" },
    });
    expect(reconciled.publicationPreview).toBeNull();
    expect(reconciled.reviewLinkSummary).toEqual({
      canCreate: true,
      blockedReason: null,
      entryCount: 0,
      speakerNameCount: 0,
      projectionHash: null,
      disclosures: [],
    });
  });

  it("ignores an earlier version's move even when its revision is higher", () => {
    const current = workspaceFixture();
    const response = {
      committed: true,
      intent: "place",
      skipRevalidation: true,
      placement: { ...originalEntry, roomId: "wrong-room" },
      session: originalSession,
      scheduleRevision: 8,
      warnings: [],
    };
    expect(needsAuthoritativeScheduleMoveRefresh(response)).toBe(true);
    const previous = committedScheduleMove({
      ...response,
      scheduleVersionId: "older-version",
    });
    if (!previous) throw new Error("Missing test placement");
    expect(reconcileCommittedScheduleMove(current, previous)).toBe(current);
    current.version = null;
    expect(reconcileCommittedScheduleMove(current, previous)).toBe(current);
  });

  it("rejects malformed fast-path responses instead of trusting them", () => {
    const malformed = {
      committed: true,
      intent: "place",
      skipRevalidation: true,
      scheduleVersionId: "version-one",
      placement: { ...originalEntry, roomId: "" },
      session: originalSession,
      scheduleRevision: 8,
      warnings: [],
    };
    expect(committedScheduleMove(malformed)).toBeNull();
    expect(needsAuthoritativeScheduleMoveRefresh(malformed)).toBe(true);
  });

  it("refreshes when a committed move lacks its session projection", () => {
    const incomplete = {
      committed: true,
      intent: "place",
      skipRevalidation: true,
      scheduleVersionId: "version-one",
      placement: originalEntry,
      scheduleRevision: 8,
      warnings: [],
    };
    expect(committedScheduleMove(incomplete)).toBeNull();
    expect(needsAuthoritativeScheduleMoveRefresh(incomplete)).toBe(true);
    expect(
      scheduleActionForVersion(incomplete, { id: "version-one", revision: 8 }),
    ).toBeNull();
  });

  it("accepts speaker-unavailability warnings on the committed fast path", () => {
    expect(
      committedScheduleMove({
        committed: true,
        intent: "place",
        skipRevalidation: true,
        scheduleVersionId: "version-one",
        placement: originalEntry,
        session: originalSession,
        scheduleRevision: 8,
        warnings: [
          {
            id: "conflict-unavailable",
            type: "speaker_unavailable",
            severity: "warning",
            message: "The speaker is unavailable.",
            speakerId: "person-demo-speaker",
            blackoutWindowId: "window-one",
          },
        ],
      }),
    ).toMatchObject({
      scheduleRevision: 8,
      warnings: [
        expect.objectContaining({
          type: "speaker_unavailable",
          speakerId: "person-demo-speaker",
        }),
      ],
    });
  });

  it("requires persisted identifiers for reconciled warnings", () => {
    expect(
      committedScheduleMove({
        committed: true,
        intent: "place",
        skipRevalidation: true,
        scheduleVersionId: "version-one",
        placement: originalEntry,
        session: originalSession,
        scheduleRevision: 8,
        warnings: [
          {
            type: "capacity",
            severity: "warning",
            message: "Room capacity is too low.",
          },
        ],
      }),
    ).toBeNull();
  });

  it("does not refresh after an ordinary rejected placement", () => {
    expect(
      needsAuthoritativeScheduleMoveRefresh({
        ok: false,
        intent: "place",
        skipRevalidation: true,
        error: "That room is already occupied.",
      }),
    ).toBe(false);
  });
});
