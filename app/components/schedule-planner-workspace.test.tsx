import { describe, expect, it } from "vitest";
import { visibleSchedulePublicationError } from "./schedule-planner-dialogs";
import {
  placementDeliveryWarning,
  scheduleActionForVersion,
} from "./schedule-planner-optimistic";
import {
  parseScheduleActionNotices,
  SCHEDULE_ACTION_INVALID_RESPONSE_MESSAGE,
} from "./schedule-planner-workspace";

import {
  scheduleTrackChoices,
  scheduleTrackLabel,
  UNASSIGNED_TRACK_LABEL,
} from "./schedule-planner-workspace-helpers";

describe("session track labels", () => {
  const tracks = [
    { id: "1", name: "Community", slug: "east" },
    { id: "2", name: "Community", slug: "west" },
    { id: "3", name: "Design", slug: "design" },
  ];
  it("uses slugs only for duplicate names when their labels are distinct", () => {
    expect(scheduleTrackChoices(tracks).map((item) => item.label)).toEqual([
      "Community (east)",
      "Community (west)",
      "Design",
    ]);
  });
  it.each(["preview", "comparison"] as const)(
    "distinguishes unassigned and missing tracks in the %s",
    (context) => {
      const choices = scheduleTrackChoices([
        { id: "1", name: "No track", slug: "no-track" },
      ]);
      expect(scheduleTrackLabel(choices, null, context)).toBe(
        UNASSIGNED_TRACK_LABEL,
      );
      expect(scheduleTrackLabel(choices, "1", context)).toBe(
        context === "preview" ? "No track" : "Track “No track”",
      );
      expect(scheduleTrackLabel(choices, "missing", context)).toBe(
        "Unavailable track (missing)",
      );
    },
  );
  it.each(["Community (east)", UNASSIGNED_TRACK_LABEL])(
    "keeps literal %s distinct",
    (name) => {
      const choices = scheduleTrackChoices([
        ...tracks,
        { id: "4", name, slug: "extra" },
      ]);
      expect(
        new Set([UNASSIGNED_TRACK_LABEL, ...choices.map((item) => item.label)])
          .size,
      ).toBe(5);
    },
  );
});

const validWarning = {
  type: "speaker",
  severity: "warning",
  message: "A speaker has insufficient turnaround time.",
} as const;

describe("schedule action response notices", () => {
  it.each([
    { intent: "place", committed: true },
    { undo: { token: "change" } },
    { restoredPlacement: null },
  ])("exposes %o only on its confirmed schedule revision", (action) => {
    const version = { id: "draft", revision: 3 };
    const result = {
      ...action,
      scheduleVersionId: "draft",
      scheduleRevision: 3,
    };
    expect(scheduleActionForVersion(result, version)).toBe(result);
    const delayed = {
      ...result,
      committed: true,
      ok: false,
      message: "Refresh the other views.",
    };
    expect(placementDeliveryWarning(delayed)).toBe(delayed.message);
    expect(
      scheduleActionForVersion(delayed, { ...version, revision: 4 }),
    ).toBeUndefined();
    expect(placementDeliveryWarning({ ...delayed, ok: true })).toBeNull();
    expect(
      placementDeliveryWarning({ ...delayed, committed: false }),
    ).toBeNull();
    expect(scheduleActionForVersion(result, null)).toBeUndefined();
    expect(
      scheduleActionForVersion(result, { ...version, revision: 4 }),
    ).toBeUndefined();
    expect(
      scheduleActionForVersion(result, { ...version, id: "next" }),
    ).toBeUndefined();
    for (const invalid of [
      { ...action, scheduleRevision: 3 },
      { ...action, scheduleVersionId: "draft" },
      "not an action",
    ]) {
      expect(
        parseScheduleActionNotices(scheduleActionForVersion(invalid, version))
          .error,
      ).toBe(SCHEDULE_ACTION_INVALID_RESPONSE_MESSAGE);
    }
  });

  it("requires a committed placement and both identifiers even without a client projection", () => {
    const version = { id: "draft", revision: 3 };
    const success = { ok: true, intent: "place", message: "Session placed." };
    const identifiers = { scheduleVersionId: "draft", scheduleRevision: 3 };
    for (const result of [
      success,
      { ...success, ...identifiers },
      { ...success, committed: true },
      { ...success, ...identifiers, committed: false },
      { intent: "place", message: "Session placed." },
    ]) {
      expect(scheduleActionForVersion(result, version)).toBeNull();
    }
    const committed = {
      ...success,
      ...identifiers,
      committed: true,
      skipRevalidation: false,
    };
    expect(scheduleActionForVersion(committed, version)).toBe(committed);
  });

  it("keeps placement rejections visible without a committed revision", () => {
    const rejection = { intent: "place", error: "Room unavailable" };
    expect(scheduleActionForVersion(rejection, null)).toBe(rejection);
  });

  it("accepts complete conflict and warning details", () => {
    expect(
      parseScheduleActionNotices({
        conflicts: [
          {
            type: "room",
            severity: "blocking",
            message: "The room is already occupied.",
            conflictingEntryId: "entry-one",
          },
        ],
        warnings: [validWarning],
      }),
    ).toEqual({
      conflicts: [
        {
          type: "room",
          severity: "blocking",
          message: "The room is already occupied.",
          conflictingEntryId: "entry-one",
        },
      ],
      warnings: [validWarning],
      error: null,
    });
  });

  it("rejects a partially malformed notice array instead of filtering it", () => {
    expect(
      parseScheduleActionNotices({
        warnings: [validWarning, { type: "room", severity: "warning" }],
      }),
    ).toEqual({
      conflicts: [],
      warnings: [],
      error: SCHEDULE_ACTION_INVALID_RESPONSE_MESSAGE,
    });
  });

  it("rejects a malformed notice collection instead of treating it as empty", () => {
    expect(
      parseScheduleActionNotices({
        conflicts: { type: "room", severity: "blocking" },
      }),
    ).toEqual({
      conflicts: [],
      warnings: [],
      error: SCHEDULE_ACTION_INVALID_RESPONSE_MESSAGE,
    });
  });
});

describe("schedule publication dialog leftover errors", () => {
  const leftoverFailure = {
    intent: "publish",
    error: "The schedule draft changed while you were reviewing publication.",
    conflict: true,
  };

  it("hides a leftover failed publish result until this dialog instance submits", () => {
    expect(visibleSchedulePublicationError(leftoverFailure, false)).toBeNull();
  });

  it("shows a failed publish result after this dialog instance submits", () => {
    expect(visibleSchedulePublicationError(leftoverFailure, true)).toEqual({
      message: leftoverFailure.error,
      conflict: true,
    });
  });
});
