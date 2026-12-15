import { RouterContextProvider } from "react-router";
import { describe, expect, it } from "vitest";
import { shouldRevalidateScheduleParent } from "~/modules/schedule/schedule-editor-revalidation";

import {
  clientAction,
  shouldRevalidateScheduleMutation,
} from "./schedule-planner";

describe("schedule planner mutation revalidation", () => {
  it.each(["save-session-content", "save-schedule-notes"])(
    "isolates a committed %s from parent reads only on the current planner",
    (intent) => {
      const currentUrl = new URL(
        "https://example.test/admin/schedule?session=s1",
      );
      const actionResult = { ok: true, committed: true, intent };
      const request = {
        currentUrl,
        nextUrl: currentUrl,
        formMethod: "POST" as const,
        actionResult,
        defaultShouldRevalidate: true,
      };
      expect(shouldRevalidateScheduleParent(request)).toBe(false);
      expect(
        shouldRevalidateScheduleParent({
          ...request,
          currentUrl: new URL(
            "?session=s1&sourceQuery=Some%20notes",
            currentUrl,
          ),
          nextUrl: new URL("?session=s1&sourceQuery=Some+notes", currentUrl),
        }),
      ).toBe(false);
      for (const changes of [
        { nextUrl: new URL("/admin/schedule?session=s2", currentUrl) },
        { nextUrl: new URL("/admin/sessions", currentUrl) },
        { formMethod: undefined },
        { actionResult: { ...actionResult, committed: false } },
        { actionResult: { ...actionResult, intent: "publish" } },
        { actionResult: undefined },
      ])
        expect(shouldRevalidateScheduleParent({ ...request, ...changes })).toBe(
          true,
        );
      expect(shouldRevalidateScheduleMutation(actionResult, true)).toBe(true);
    },
  );
  it("does not reload the full workspace after a reconciled move", () => {
    expect(
      shouldRevalidateScheduleMutation(
        {
          committed: true,
          intent: "place",
          skipRevalidation: true,
          scheduleVersionId: "draft",
          scheduleRevision: 2,
          placement: {
            id: "entry",
            sessionId: "session",
            roomId: "room",
            startsAt: 1800000000,
            endsAt: 1800003600,
            revision: 2,
          },
          session: {
            id: "session",
            durationMinutes: 60,
            revision: 2,
            status: "scheduled",
            contentStatus: "approved",
            contentRevision: 1,
          },
          warnings: [],
        },
        true,
      ),
    ).toBe(false);
  });

  it("refreshes a stale placement and an incomplete acknowledgement even if the router would skip the read", () => {
    expect(
      shouldRevalidateScheduleMutation(
        { ok: false, intent: "place", conflict: true },
        false,
      ),
    ).toBe(true);
    expect(
      shouldRevalidateScheduleMutation(
        { ok: true, intent: "place", skipRevalidation: true },
        false,
      ),
    ).toBe(true);
    expect(
      shouldRevalidateScheduleMutation(
        {
          ok: false,
          intent: "place",
          skipRevalidation: true,
          error: "Invalid placement",
        },
        true,
      ),
    ).toBe(false);
  });

  it.each(["save-session-content", "save-schedule-notes"])(
    "refreshes the planner when %s discovers a missing record",
    (intent) => {
      expect(
        shouldRevalidateScheduleMutation(
          { ok: false, intent, plannerChanged: true },
          false,
        ),
      ).toBe(true);
      expect(
        shouldRevalidateScheduleMutation(
          { ok: false, intent, workspaceChanged: true },
          false,
        ),
      ).toBe(false);
    },
  );

  it("keeps normal revalidation for mutations without a client projection", () => {
    expect(
      shouldRevalidateScheduleMutation(
        { committed: true, intent: "unassign" },
        true,
      ),
    ).toBe(true);
  });

  it("reloads a move when the server cannot provide a session projection", () => {
    expect(
      shouldRevalidateScheduleMutation(
        { committed: true, intent: "place", skipRevalidation: false },
        true,
      ),
    ).toBe(true);
  });

  it("does not let unrelated action results suppress revalidation", () => {
    expect(
      shouldRevalidateScheduleMutation(
        { intent: "unassign", skipRevalidation: true },
        true,
      ),
    ).toBe(true);
  });
});

describe("placement acknowledgements", () => {
  it("checks the submitted operation before accepting a placement or exposing Undo", async () => {
    const url = new URL("https://example.test/admin/schedule");
    const placement = {
      id: "entry",
      sessionId: "session",
      roomId: "room",
      startsAt: 1200,
      endsAt: 3000,
      revision: 1,
    };
    const values = new URLSearchParams({
      intent: "place",
      scheduleVersionId: "version",
      scheduleRevision: "5",
      sessionId: "session",
      roomId: "room",
      startsAt: "1200",
      endsAt: "3000",
    });
    const success = {
      ok: true,
      committed: true,
      intent: "place",
      scheduleVersionId: "version",
      scheduleRevision: 6,
      placement,
      skipRevalidation: false,
      undo: { token: "move", expiresAt: 12345 },
    };
    const respond = (result: unknown) =>
      clientAction({
        request: new Request(url, { method: "POST", body: values }),
        url,
        params: {},
        pattern: "/admin/schedule",
        context: new RouterContextProvider(),
        serverAction: async () => result as never,
      });
    await expect(respond(success)).resolves.toEqual(success);
    const rejected = {
      ok: false,
      intent: "place",
      error: "Invalid placement",
      skipRevalidation: true,
    };
    await expect(respond(rejected)).resolves.toEqual(rejected);
    for (const changes of [
      { intent: undefined },
      { intent: "unassign" },
      { scheduleVersionId: "wrong" },
      { scheduleRevision: 7 },
      ...[
        { sessionId: "other" },
        { roomId: "other" },
        { startsAt: 1111 },
        { endsAt: 2222 },
      ].map((diff) => ({ placement: { ...placement, ...diff } })),
    ]) {
      await expect(respond({ ...success, ...changes })).resolves.toMatchObject({
        data: {
          ok: false,
          intent: "place",
          error: expect.stringContaining("invalid response"),
        },
        init: { status: 502 },
      });
    }
  });
});

describe("schedule editor acknowledgements", () => {
  it.each(["save-session-content", "save-schedule-notes"])(
    "only accepts a matching committed %s with advanced revisions",
    async (intent) => {
      const url = new URL("https://example.test/admin/schedule");
      const session = intent === "save-session-content";
      const values = new URLSearchParams({
        intent,
        scheduleVersionId: "version",
        scheduleRevision: "5",
        ...(session ? { sessionId: "session", sessionRevision: "8" } : {}),
      });
      const success = {
        ok: true,
        committed: true,
        intent,
        scheduleVersionId: "version",
        scheduleRevision: 6,
        ...(session
          ? {
              sessionId: "session",
              revision: 9,
              contentRevision: 3,
              contentStatus: "draft",
            }
          : {}),
      };
      const respond = (result: unknown) =>
        clientAction({
          request: new Request(url, { method: "POST", body: values }),
          url,
          params: {},
          pattern: "/admin/schedule",
          context: new RouterContextProvider(),
          serverAction: async () => result as never,
        });
      await expect(respond(success)).resolves.toEqual(success);
      const rejected = {
        ok: false,
        intent,
        error: "Rejected",
        retryable: false,
      };
      await expect(respond(rejected)).resolves.toEqual(rejected);
      for (const changes of [
        { committed: undefined },
        { committed: false },
        { intent: "other" },
        { scheduleVersionId: "another" },
        { scheduleRevision: 5 },
        { scheduleRevision: 7 },
        { scheduleRevision: "6" },
        ...(session
          ? [
              { sessionId: "another" },
              { revision: 8 },
              { revision: 10 },
              { contentRevision: undefined },
              { contentStatus: "approved" },
            ]
          : []),
      ])
        await expect(
          respond({ ...success, ...changes }),
        ).resolves.toMatchObject({
          init: { status: 503 },
          data: { ok: false, intent, retryable: true },
        });
    },
  );
});

describe("schedule editor transport errors", () => {
  function fail(intent: string, error: Error | Response, signal?: AbortSignal) {
    const url = new URL("https://example.test/admin/schedule");
    return clientAction({
      request: new Request(url, {
        method: "POST",
        body: new URLSearchParams({ intent }),
        signal,
      }),
      url,
      params: {},
      pattern: "/admin/schedule",
      context: new RouterContextProvider(),
      serverAction: async () => {
        throw error;
      },
    });
  }

  it("keeps a disconnected editor request retryable without claiming success", async () => {
    await expect(
      fail("save-schedule-notes", new TypeError("Failed to fetch")),
    ).resolves.toMatchObject({
      init: { status: 503 },
      data: { ok: false, intent: "save-schedule-notes", retryable: true },
    });
  });

  it.each([408, 429])(
    "keeps an editor mounted after HTTP %i",
    async (status) => {
      await expect(
        fail("save-schedule-notes", new Response("Try later", { status })),
      ).resolves.toMatchObject({
        data: { ok: false, intent: "save-schedule-notes", retryable: true },
      });
    },
  );

  it("propagates redirects, authorization failures and cancellations", async () => {
    for (const error of [
      Response.redirect("https://example.test/login"),
      new Response(null, { status: 403 }),
      new Response(null, { status: 422 }),
      new DOMException("Request aborted", "AbortError"),
    ]) {
      await expect(fail("save-session-content", error)).rejects.toBe(error);
    }
  });

  it("preserves an unconfirmed save after a framework server exception", async () => {
    await expect(
      fail("save-session-content", new Error("Unexpected Server Error")),
    ).resolves.toMatchObject({
      init: { status: 503 },
      data: { ok: false, intent: "save-session-content", retryable: true },
    });
  });
  it("does not offer an editor retry for cancellations or unrelated commands", async () => {
    const error = new TypeError("Failed to fetch");
    await expect(fail("place", error)).rejects.toBe(error);
    await expect(
      fail("save-schedule-notes", error, AbortSignal.abort()),
    ).rejects.toBe(error);
  });
});
