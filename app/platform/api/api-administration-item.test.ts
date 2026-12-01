import { env } from "cloudflare:test";
import {
  matchRoutes,
  type RouteObject,
  RouterContextProvider,
} from "react-router";
import { beforeEach, describe, expect, it } from "vitest";
import { ensureDemoSpeakerData } from "~/modules/speakers/demo.server";
import { ensureDemoSubmissionForm } from "~/modules/submissions/demo-submissions.server";
import { cloudflareContext } from "~/platform/cloudflare-context";
import {
  ensureDemoData,
  ensureDemoProgramme,
} from "~/platform/demo/seed.server";
import routeConfig from "~/routes";
import { loader as administrationItemLoader } from "~/routes/api-administration-item";
import { loader as administrationResourcesLoader } from "~/routes/api-administration-resources";
import { loader as taskItemLoader } from "~/routes/api-task-item";

const testEnv = env as unknown as CloudflareEnvironment;
const eventId = "evt-foe-2025";
const organisationId = "org-future-events";

function context() {
  const provider = new RouterContextProvider();
  provider.set(cloudflareContext, {
    env: testEnv,
    ctx: {} as ExecutionContext,
  });
  return provider;
}

async function sha256(value: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

async function apiKey(scopes: string[]) {
  const suffix = crypto.randomUUID();
  const token = `pc_api_items_${suffix}`;
  await testEnv.DB.prepare(
    `INSERT INTO api_keys (
       id, organisation_id, event_id, name, key_prefix, key_hash,
       scopes_json, created_at
     ) VALUES (?, ?, ?, ?, 'pc_api_', ?, ?, unixepoch())`,
  )
    .bind(
      `api-items-${suffix}`,
      organisationId,
      eventId,
      `API item ${suffix}`,
      await sha256(token),
      JSON.stringify(scopes),
    )
    .run();
  return token;
}

beforeEach(async () => {
  await ensureDemoData(testEnv);
  await ensureDemoSpeakerData(testEnv);
  await ensureDemoSubmissionForm(testEnv);
  await ensureDemoProgramme(testEnv);
});

describe("administration API route reachability", () => {
  it("matches concrete task items ahead of administration item fallbacks", () => {
    const matches = matchRoutes(
      routeConfig as unknown as RouteObject[],
      `/api/v1/events/${eventId}/tasks/task-1`,
    );

    expect(matches).not.toBeNull();
    expect(matches!.at(-1)?.route).toMatchObject({
      path: "api/v1/events/:eventId/tasks/:taskId",
      file: "routes/api-task-item.ts",
    });
  });

  it("matches administration and participant commands to their concrete routes", () => {
    const cases = [
      {
        path: `/api/v1/events/${eventId}/administration/forms/new/save`,
        routePath:
          "api/v1/events/:eventId/administration/:family/:itemId/:command",
        file: "routes/api-administration-command.ts",
      },
      {
        path: `/api/v1/events/${eventId}/participant/tasks/task-1/complete`,
        routePath: "api/v1/events/:eventId/participant/tasks/:taskId/complete",
        file: "routes/api-participant-task-completion.ts",
      },
    ];

    for (const routeCase of cases) {
      const matches = matchRoutes(
        routeConfig as unknown as RouteObject[],
        routeCase.path,
      );

      expect(matches, `${routeCase.path} should be reachable`).not.toBeNull();
      expect(matches!.at(-1)?.route).toMatchObject({
        path: routeCase.routePath,
        file: routeCase.file,
      });
    }
  });

  it("reads tenant-scoped people, form, session and schedule-version items", async () => {
    const token = await apiKey([
      "people:read",
      "forms:read",
      "sessions:read",
      "schedule:read",
    ]);
    const targets = [
      {
        resource: "people",
        itemId: "person-demo-speaker",
      },
      {
        resource: "forms",
        itemId: (await testEnv.DB.prepare(
          "SELECT id FROM form_definitions WHERE event_id = ? ORDER BY id LIMIT 1",
        )
          .bind(eventId)
          .first<{ id: string }>())!.id,
      },
      {
        resource: "sessions",
        itemId: (await testEnv.DB.prepare(
          "SELECT id FROM sessions WHERE event_id = ? ORDER BY id LIMIT 1",
        )
          .bind(eventId)
          .first<{ id: string }>())!.id,
      },
      {
        resource: "schedule-versions",
        itemId: (await testEnv.DB.prepare(
          "SELECT id FROM schedule_versions WHERE event_id = ? ORDER BY id LIMIT 1",
        )
          .bind(eventId)
          .first<{ id: string }>())!.id,
      },
    ];
    for (const target of targets) {
      const response = await administrationItemLoader({
        request: new Request(
          `https://programcue.test/api/v1/events/${eventId}/${target.resource}/${target.itemId}`,
          { headers: { authorization: `Bearer ${token}` } },
        ),
        params: { eventId, ...target },
        context: context(),
      } as never);
      expect(response.status, target.resource).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        item: { id: target.itemId },
        related: expect.any(Array),
        relatedHasMore: false,
      });
    }
  });

  it("enforces each item family's scope and returns no record from an unknown id", async () => {
    const token = await apiKey(["people:read"]);
    const denied = await administrationItemLoader({
      request: new Request(
        `https://programcue.test/api/v1/events/${eventId}/forms/form`,
        { headers: { authorization: `Bearer ${token}` } },
      ),
      params: { eventId, resource: "forms", itemId: "form" },
      context: context(),
    } as never);
    expect(denied.status).toBe(403);

    const missing = await administrationItemLoader({
      request: new Request(
        `https://programcue.test/api/v1/events/${eventId}/people/missing-person`,
        { headers: { authorization: `Bearer ${token}` } },
      ),
      params: {
        eventId,
        resource: "people",
        itemId: "missing-person",
      },
      context: context(),
    } as never);
    expect(missing.status).toBe(404);
  });

  it.each(["people", "speakers"] as const)(
    "requires accepted membership to read an invited profile through %s",
    async (resource) => {
      const suffix = crypto.randomUUID();
      const personId = `invited-speaker-${suffix}`;
      const membershipId = `invited-speaker-membership-${suffix}`;
      await testEnv.DB.batch([
        testEnv.DB.prepare(
          `INSERT INTO people (id, email, display_name)
         VALUES (?, ?, 'Invited speaker')`,
        ).bind(personId, `invited-speaker-${suffix}@example.com`),
        testEnv.DB.prepare(
          `INSERT INTO memberships (
           id, organisation_id, event_id, person_id, role, invited_at
         ) VALUES (?, ?, ?, ?, 'speaker', unixepoch())`,
        ).bind(membershipId, organisationId, eventId, personId),
      ]);
      const token = await apiKey([
        resource === "people" ? "people:read" : "speakers:read",
      ]);
      const invoke = () =>
        administrationItemLoader({
          request: new Request(
            `https://programcue.test/api/v1/events/${eventId}/${resource}/${personId}`,
            { headers: { authorization: `Bearer ${token}` } },
          ),
          params: { eventId, resource, itemId: personId },
          context: context(),
        } as never);

      const listedIds = async () => {
        const response = await administrationResourcesLoader({
          request: new Request(
            `https://programcue.test/api/v1/events/${eventId}/${resource}?limit=100`,
            { headers: { authorization: `Bearer ${token}` } },
          ),
          params: { eventId, resource },
          context: context(),
        } as never);
        expect(response.status).toBe(200);
        const page = (await response.json()) as Record<
          string,
          Array<{ id: string }>
        >;
        return page[resource].map((item) => item.id);
      };
      expect(await listedIds()).not.toContain(personId);
      const invited = await invoke();
      expect(invited.status).toBe(404);

      await testEnv.DB.prepare(
        "UPDATE memberships SET accepted_at = unixepoch() WHERE id = ?",
      )
        .bind(membershipId)
        .run();
      expect(await listedIds()).toContain(personId);
      const accepted = await invoke();
      expect(accepted.status).toBe(200);
      await expect(accepted.json()).resolves.toMatchObject({
        item: { id: personId },
      });
    },
  );

  it("exposes a task item only through tasks:read", async () => {
    const task = await testEnv.DB.prepare(
      "SELECT id FROM task_instances WHERE event_id = ? ORDER BY id LIMIT 1",
    )
      .bind(eventId)
      .first<{ id: string }>();
    expect(task).toBeTruthy();
    const token = await apiKey(["tasks:read"]);
    const response = await taskItemLoader({
      request: new Request(
        `https://programcue.test/api/v1/events/${eventId}/tasks/${task!.id}`,
        { headers: { authorization: `Bearer ${token}` } },
      ),
      params: { eventId, taskId: task!.id },
      context: context(),
    } as never);
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      task: { id: task!.id },
    });
  });
});
