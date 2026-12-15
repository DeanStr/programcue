import { RouterContextProvider } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";
import { ScheduleService } from "~/modules/schedule/schedule-service.server";
import {
  prepareScheduleServiceTest,
  scheduleTestEnv,
  scheduleTestViewer as viewer,
} from "~/modules/schedule/schedule-service-test-fixture";
import { cloudflareContext } from "~/platform/cloudflare-context";
import { loader } from "./schedule-editor";
import { action, loader as plannerLoader } from "./schedule-planner.server";

beforeEach(prepareScheduleServiceTest);

function scheduleRequest(
  versionId: string,
  sessionId?: string,
  {
    personId = viewer.personId,
    eventId = viewer.eventId,
    role = "administrator",
    conflicts = [] as string[],
    created = false,
    path = "/admin/schedule/editor",
  } = {},
) {
  const context = new RouterContextProvider();
  context.set(cloudflareContext, {
    env: scheduleTestEnv,
    ctx: {} as ExecutionContext,
  });
  const query = new URLSearchParams({ eventId, versionId });
  if (sessionId) query.set("session", sessionId);
  if (created) {
    query.set("created", "1");
    query.set("attention", "1");
  }
  for (const id of conflicts) query.append("conflict", id);
  const request = new Request(`http://localhost${path}?${query}`, {
    headers: {
      cookie: `program_cue_demo_identity=${role}; program_cue_event=${viewer.eventId}`,
      "X-Program-Cue-Person": personId,
    },
  });
  return { request, context, params: {} } as never;
}

function readCopy(...args: Parameters<typeof scheduleRequest>) {
  return loader(scheduleRequest(...args));
}

describe("schedule editor server refresh", () => {
  it("refreshes the planner at the editor revision without caching it", async () => {
    const service = new ScheduleService(scheduleTestEnv);
    const id = await service.createDraft(viewer);
    const {
      version,
      sessions: [session],
    } = await service.getWorkspace(viewer);
    if (!session || !version) throw new Error("Missing test schedule");
    const copy = await readCopy(id, session.id);
    expect(copy.headers.get("cache-control")).toBe("private, no-store");
    expect(await copy.json()).toMatchObject({
      version,
      focusedSessionId: session.id,
      sessions: expect.arrayContaining([
        expect.objectContaining({
          id: session.id,
          title: session.title,
          revision: session.revision,
        }),
      ]),
      calendarPreviews: expect.any(Object),
      autoPlacementReadiness: expect.objectContaining({
        canPreview: expect.any(Boolean),
      }),
    });
  });

  it("refreshes the editor when a previously focused session disappeared but keeps navigation strict", async () => {
    const id = await new ScheduleService(scheduleTestEnv).createDraft(viewer);
    await expect(
      plannerLoader(
        scheduleRequest(id, "missing", { path: "/admin/schedule" }),
      ),
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      plannerLoader(
        scheduleRequest(id, "missing", {
          path: "/admin/schedule.data",
          created: true,
        }),
      ),
    ).resolves.toMatchObject({
      version: { id },
      focusedSessionId: null,
      sessionUnavailable: true,
      createdSessionId: null,
      createdSessionNeedsAttention: false,
    });
    const copy = await readCopy(id, "missing", { created: true });
    expect(await copy.json()).toMatchObject({
      version: { id },
      focusedSessionId: null,
      createdSessionId: null,
      createdSessionNeedsAttention: false,
    });
  });

  it("reports resolved conflict links and rejects malformed focus", async () => {
    const id = await new ScheduleService(scheduleTestEnv).createDraft(viewer);
    const copy = await readCopy(id, undefined, { conflicts: ["resolved"] });
    expect(await copy.json()).toMatchObject({
      version: { id },
      focusedConflictId: null,
      conflictUnavailable: true,
    });
    for (const conflicts of [[" "], ["a", "b"], ["a".repeat(201)]]) {
      await expect(
        readCopy(id, undefined, { conflicts }),
      ).rejects.toMatchObject({ status: 400 });
    }
  });

  it.each([
    ["save-session-content", "replaced version", "1"],
    ["save-schedule-notes", "replaced version", "1"],
    ["save-session-content", "missing session", "1"],
    ["save-session-content", "missing session", "2"],
  ] as const)(
    "reports a terminal change for %s with a %s at revision %s",
    async (intent, cause, scheduleRevision) => {
      const current = await new ScheduleService(scheduleTestEnv).createDraft(
        viewer,
      );
      const context = new RouterContextProvider();
      context.set(cloudflareContext, {
        env: scheduleTestEnv,
        ctx: {} as ExecutionContext,
      });
      const request = new Request("http://localhost/admin/schedule", {
        method: "POST",
        headers: {
          origin: "http://localhost",
          cookie: `program_cue_demo_identity=administrator; program_cue_event=${viewer.eventId}`,
        },
        body: new URLSearchParams({
          intent,
          eventId: viewer.eventId,
          personId: viewer.personId,
          scheduleVersionId:
            cause === "replaced version" ? "previous-version" : current,
          scheduleRevision,
          idempotencyKey: crypto.randomUUID(),
          sessionId:
            cause === "missing session"
              ? "archived-session"
              : "schedule-test-one",
          sessionRevision: "1",
          title: "Local title",
          description: "Session description",
          format: "presentation",
          durationMinutes: "45",
          trackId: "schedule-test-track",
          visibility: "public",
          notes: "Local notes",
        }),
      });
      const result = await action({ request, context, params: {} } as never);
      expect(result).toMatchObject({
        init: { status: 409 },
        data: { ok: false, intent, plannerChanged: true },
      });
    },
  );

  it.each(["save-session-content", "save-schedule-notes"])(
    "requires the originating account and event before applying %s",
    async (intent) => {
      const context = new RouterContextProvider();
      context.set(cloudflareContext, {
        env: scheduleTestEnv,
        ctx: {} as ExecutionContext,
      });
      for (const [personId, eventId, status] of [
        ["", viewer.eventId, 400],
        [viewer.personId, "", 400],
        ["other", viewer.eventId, 409],
        [viewer.personId, "other", 409],
      ] as const) {
        const body = new URLSearchParams({ intent });
        if (personId) body.set("personId", personId);
        if (eventId) body.set("eventId", eventId);
        const request = new Request("http://localhost/admin/schedule", {
          method: "POST",
          headers: {
            origin: "http://localhost",
            cookie: `program_cue_demo_identity=administrator; program_cue_event=${viewer.eventId}`,
          },
          body,
        });
        expect(
          await action({ request, context, params: {} } as never),
        ).toMatchObject({
          init: { status },
          data: {
            ok: false,
            intent,
            retryable: false,
            ...(status === 409 ? { workspaceChanged: true } : {}),
          },
        });
      }
    },
  );

  it("rejects a changed identity, event, schedule or role", async () => {
    const id = await new ScheduleService(scheduleTestEnv).createDraft(viewer);
    for (const [version, scope, reason] of [
      [id, { personId: "other" }, "workspace_changed"],
      [id, { eventId: "other" }, "workspace_changed"],
      ["other", {}, "schedule_changed"],
    ] as const) {
      const response = await readCopy(version, undefined, scope).catch(
        (error: unknown) => error,
      );
      if (!(response instanceof Response))
        throw new Error("Missing editor response");
      expect(response.status).toBe(409);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toEqual({ reason });
    }
    await expect(
      readCopy(id, undefined, { role: "speaker" }),
    ).rejects.toMatchObject({ status: 403 });
  });
});
