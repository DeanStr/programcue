import { env } from "cloudflare:test";
import { serializeSignedCookie } from "better-call";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EventAdministratorRepository } from "~/modules/events/event-administrator-repository.server";
import { CANONICAL_EVENT_FILE_POLICY_JSON } from "~/modules/files/file-policy";
import { ensureDemoData } from "~/platform/demo/seed.server";
import { evaluationSessionCookie } from "~/platform/evaluation/evaluation-session.server";
import { createAuth } from "./auth.server";
import {
  acceptEventInvitation,
  eventRoleAccessMessage,
  requireAuthenticatedPerson,
  requireEventRole,
} from "./authorize.server";

const eventId = "evt-foe-2025";
const adminMembershipId = "membership-demo-admin";
const request = new Request("https://programcue.test/admin/event", {
  headers: { cookie: "program_cue_demo_identity=administrator" },
});

function invitationAcceptanceRequest(origin = "https://programcue.test") {
  return new Request("https://programcue.test/events/select", {
    method: "POST",
    headers: {
      origin,
      cookie: "program_cue_demo_identity=administrator",
    },
  });
}

function evaluationEnvironment() {
  return {
    ...(env as unknown as CloudflareEnvironment),
    APP_ENV: "production",
    DEMO_MODE: "false",
    EVALUATION_MODE: "true",
    EVALUATION_ACCESS_CODE: "0123456789abcdef0123456789abcdef",
    EVALUATION_SESSION_SECRET:
      "evaluation-session-secret-with-more-than-thirty-two-characters",
  } as CloudflareEnvironment;
}

async function evaluationRequest(
  identity: "organizer" | "sbek_reviewer",
  method: "GET" | "POST" = "GET",
) {
  const testEnv = evaluationEnvironment();
  await testEnv.DB.prepare(
    `INSERT INTO audit_events (
       id, actor_kind, origin, metadata_version, organisation_id, event_id, actor_id, action,
       entity_type, entity_id, metadata_json, created_at
     ) VALUES (?, 'system', 'internal', 1, 'org-future-events', 'evt-foe-2025', 'test-operator',
               'evaluation.fixture.reset', 'event', 'evt-foe-2025', '{}',
               unixepoch())`,
  )
    .bind(crypto.randomUUID())
    .run();
  const cookie = (await evaluationSessionCookie(testEnv, identity)).split(
    ";",
    1,
  )[0]!;
  return {
    env: testEnv,
    request: new Request("https://app.programcue.com/events/select", {
      method,
      headers: {
        cookie,
        ...(method === "POST" ? { origin: "https://app.programcue.com" } : {}),
      },
    }),
  };
}

beforeEach(async () => {
  await ensureDemoData(env as unknown as CloudflareEnvironment);
  await env.DB.prepare(
    "DELETE FROM memberships WHERE id = 'membership-demo-org-admin'",
  ).run();
  await env.DB.prepare(
    `
    UPDATE memberships
       SET role = 'administrator', invited_at = unixepoch(),
           invitation_expires_at = NULL, accepted_at = unixepoch(), revoked_at = NULL
     WHERE id = ?
  `,
  )
    .bind(adminMembershipId)
    .run();
});

describe("event role authorization", () => {
  it("allows a selected evaluator identity to use an extra event only inside the dedicated organisation", async () => {
    const evaluation = await evaluationRequest("organizer");
    await evaluation.env.DB.batch([
      evaluation.env.DB.prepare(
        `INSERT INTO events (
           id, organisation_id, name, slug, timezone, starts_at, ends_at,
           file_policy_json
         ) VALUES ('evt-evaluation-extra', 'org-future-events',
                   'Evaluation extra event', 'evaluation-extra-event', 'UTC',
                   1760000000, 1760086400, ?)`,
      ).bind(CANONICAL_EVENT_FILE_POLICY_JSON),
      evaluation.env.DB.prepare(
        `INSERT INTO memberships (
           id, organisation_id, event_id, person_id, role,
           invited_at, accepted_at, created_at
         ) VALUES ('membership-evaluation-extra-admin',
                   'org-future-events', 'evt-evaluation-extra',
                   'person-demo-admin', 'administrator', unixepoch(),
                   unixepoch(), unixepoch())`,
      ),
    ]);

    await expect(
      requireEventRole(
        evaluation.request,
        evaluation.env,
        "evt-evaluation-extra",
        ["administrator"],
      ),
    ).resolves.toMatchObject({
      organisationId: "org-future-events",
      eventId: "evt-evaluation-extra",
      evaluation: true,
    });
  });

  it("fails closed when a selected evaluator identity gains active access outside the dedicated organisation", async () => {
    const evaluation = await evaluationRequest("organizer");
    await evaluation.env.DB.batch([
      evaluation.env.DB.prepare(
        `INSERT INTO organisations (id, name, slug)
         VALUES ('org-evaluation-outside-active', 'Outside active',
                 'evaluation-outside-active')`,
      ),
      evaluation.env.DB.prepare(
        `INSERT INTO events (
           id, organisation_id, name, slug, timezone, starts_at, ends_at,
           file_policy_json
         ) VALUES ('evt-evaluation-outside-active',
                   'org-evaluation-outside-active', 'Outside active event',
                   'evaluation-outside-active-event', 'UTC', 1760000000,
                   1760086400, ?)`,
      ).bind(CANONICAL_EVENT_FILE_POLICY_JSON),
      evaluation.env.DB.prepare(
        `INSERT INTO memberships (
           id, organisation_id, event_id, person_id, role,
           invited_at, accepted_at, created_at
         ) VALUES ('membership-evaluation-outside-active',
                   'org-evaluation-outside-active',
                   'evt-evaluation-outside-active', 'person-demo-admin',
                   'administrator', unixepoch(), unixepoch(), unixepoch())`,
      ),
    ]);

    await expect(
      requireEventRole(
        evaluation.request,
        evaluation.env,
        "evt-evaluation-outside-active",
        ["administrator"],
      ),
    ).rejects.toMatchObject({ status: 503 });
  });

  it("does not accept or audit an outside-organisation pending invitation for an evaluator identity", async () => {
    const evaluation = await evaluationRequest("sbek_reviewer", "POST");
    const membershipId = `membership-evaluation-outside-pending-${crypto.randomUUID()}`;
    await evaluation.env.DB.batch([
      evaluation.env.DB.prepare(
        `INSERT INTO organisations (id, name, slug)
         VALUES ('org-evaluation-outside-pending', 'Outside pending',
                 'evaluation-outside-pending')`,
      ),
      evaluation.env.DB.prepare(
        `INSERT INTO events (
           id, organisation_id, name, slug, timezone, starts_at, ends_at,
           file_policy_json
         ) VALUES ('evt-evaluation-outside-pending',
                   'org-evaluation-outside-pending', 'Outside pending event',
                   'evaluation-outside-pending-event', 'UTC', 1760000000,
                   1760086400, ?)`,
      ).bind(CANONICAL_EVENT_FILE_POLICY_JSON),
      evaluation.env.DB.prepare(
        `INSERT INTO memberships (
           id, organisation_id, event_id, person_id, role, invited_at,
           invitation_expires_at, accepted_at, created_at
         ) VALUES (?, 'org-evaluation-outside-pending',
                   'evt-evaluation-outside-pending', 'person-sbek-reviewer',
                   'evaluator', unixepoch(), unixepoch() + 3600, NULL,
                   unixepoch())`,
      ).bind(membershipId),
    ]);

    await expect(
      acceptEventInvitation(
        evaluation.request,
        evaluation.env,
        "evt-evaluation-outside-pending",
        ["evaluator"],
      ),
    ).rejects.toMatchObject({ status: 503 });
    await expect(
      evaluation.env.DB.prepare(
        `SELECT accepted_at AS acceptedAt,
                (SELECT COUNT(*) FROM audit_events
                  WHERE entity_id = ? AND action = 'membership.accepted') AS auditCount
           FROM memberships WHERE id = ?`,
      )
        .bind(membershipId, membershipId)
        .first(),
    ).resolves.toEqual({ acceptedAt: null, auditCount: 0 });
  });

  it("redirects unauthenticated page requests to sign-in with their local destination", async () => {
    const productionEnv = {
      ...(env as unknown as CloudflareEnvironment),
      APP_ENV: "production",
      DEMO_MODE: "false",
      EVALUATION_MODE: "false",
    } as unknown as CloudflareEnvironment;
    const denied = await requireAuthenticatedPerson(
      new Request("http://localhost/admin/tasks?state=overdue"),
      productionEnv,
    ).catch((error: unknown) => error);

    expect(denied).toBeInstanceOf(Response);
    expect((denied as Response).status).toBe(302);
    expect((denied as Response).headers.get("location")).toBe(
      "/sign-in?returnTo=%2Fadmin%2Ftasks%3Fstate%3Doverdue",
    );
  });

  it("retains a bare 401 for non-page authentication boundaries", async () => {
    const productionEnv = {
      ...(env as unknown as CloudflareEnvironment),
      APP_ENV: "production",
      DEMO_MODE: "false",
      EVALUATION_MODE: "false",
    } as unknown as CloudflareEnvironment;

    await expect(
      requireAuthenticatedPerson(
        new Request("http://localhost/admin/events/evt-foe-2025/changes"),
        productionEnv,
        "response",
      ),
    ).rejects.toMatchObject({ status: 401 });
  });

  it("keeps an unselected demo browser anonymous at private boundaries", async () => {
    const pageResult = await requireAuthenticatedPerson(
      new Request("http://localhost/admin/tasks?state=overdue"),
      env as unknown as CloudflareEnvironment,
    ).catch((error: unknown) => error);
    expect(pageResult).toBeInstanceOf(Response);
    expect((pageResult as Response).status).toBe(302);
    expect((pageResult as Response).headers.get("location")).toBe(
      "/demo?returnTo=%2Fadmin%2Ftasks%3Fstate%3Doverdue",
    );

    await expect(
      requireAuthenticatedPerson(
        new Request("http://localhost/admin/events/evt-foe-2025/changes"),
        env as unknown as CloudflareEnvironment,
        "response",
      ),
    ).rejects.toMatchObject({ status: 401 });
  });

  it.each([
    "program_cue_demo_identity=%E0%A4%A",
    "program_cue_demo_identity=not-a-demo-role",
  ])(
    "rejects an invalid demo-role cookie instead of selecting administrator",
    async (cookie) => {
      const rejected = await requireAuthenticatedPerson(
        new Request("http://localhost/admin/event", {
          headers: { cookie },
        }),
        env as unknown as CloudflareEnvironment,
      ).catch((error: unknown) => error);

      expect(rejected).toBeInstanceOf(Response);
      expect((rejected as Response).status).toBe(400);
      expect((rejected as Response).headers.get("set-cookie")).toContain(
        "program_cue_demo_identity=;",
      );
      expect((rejected as Response).headers.get("set-cookie")).toContain(
        "Max-Age=0",
      );
    },
  );

  it("selects the highest authorised role deterministically when memberships overlap", async () => {
    await env.DB.prepare(
      `
      INSERT OR REPLACE INTO memberships (
        id, organisation_id, event_id, person_id, role, invited_at, accepted_at, created_at
      ) VALUES ('membership-demo-admin-chair', 'org-future-events', ?,
                'person-demo-admin', 'committee_chair', unixepoch(), unixepoch(), unixepoch())
    `,
    )
      .bind(eventId)
      .run();

    await expect(
      requireEventRole(
        request,
        env as unknown as CloudflareEnvironment,
        eventId,
        ["owner", "administrator", "committee_chair"],
      ),
    ).resolves.toMatchObject({ role: "administrator" });
  });

  it("applies an accepted organisation administrator membership to every event in that organisation only", async () => {
    await env.DB.batch([
      env.DB.prepare(
        `
        INSERT OR REPLACE INTO events (
          id, organisation_id, name, slug, timezone, starts_at, ends_at,
          file_policy_json
        ) VALUES ('evt-org-admin-scope', 'org-future-events',
                  'Organisation admin event', 'organisation-admin-event',
                  'UTC', 1760000000, 1760086400, ?)
      `,
      ).bind(CANONICAL_EVENT_FILE_POLICY_JSON),
      env.DB.prepare(`
        INSERT OR REPLACE INTO memberships (
          id, organisation_id, event_id, person_id, role,
          invited_at, accepted_at, created_at
        ) VALUES ('membership-demo-org-admin', 'org-future-events', NULL,
                  'person-demo-admin', 'administrator', unixepoch(),
                  unixepoch(), unixepoch())
      `),
    ]);

    await expect(
      requireEventRole(
        request,
        env as unknown as CloudflareEnvironment,
        "evt-org-admin-scope",
        ["administrator"],
      ),
    ).resolves.toMatchObject({
      organisationId: "org-future-events",
      eventId: "evt-org-admin-scope",
      role: "administrator",
    });

    await env.DB.batch([
      env.DB.prepare(`
        INSERT OR REPLACE INTO organisations (id, name, slug)
        VALUES ('org-isolated-auth-test', 'Isolated auth test', 'isolated-auth-test')
      `),
      env.DB.prepare(
        `
        INSERT OR REPLACE INTO events (
          id, organisation_id, name, slug, timezone, starts_at, ends_at,
          file_policy_json
        ) VALUES ('evt-isolated-auth-test', 'org-isolated-auth-test',
                  'Isolated event', 'isolated-auth-event', 'UTC',
                  1760000000, 1760086400, ?)
      `,
      ).bind(CANONICAL_EVENT_FILE_POLICY_JSON),
    ]);
    await expect(
      requireEventRole(
        request,
        env as unknown as CloudflareEnvironment,
        "evt-isolated-auth-test",
        ["administrator"],
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("accepts a valid organisation-administrator invitation through an event in that organisation", async () => {
    await env.DB.batch([
      env.DB.prepare(`
        INSERT OR IGNORE INTO events (
          id, organisation_id, name, slug, timezone, starts_at, ends_at,
          file_policy_json
        ) VALUES ('evt-org-admin-scope', 'org-future-events',
                  'Organisation admin event', 'organisation-admin-event',
                  'UTC', 1760000000, 1760086400,
                  '{"headshotMaximumBytes":10485760,"slidesMaximumBytes":104857600,"supportingDocumentMaximumBytes":104857600,"videoMaximumBytes":1073741824}')
      `),
      env.DB.prepare(`
        INSERT INTO memberships (
          id, organisation_id, event_id, person_id, role, invited_at,
          invitation_expires_at, accepted_at, created_at
        ) VALUES ('membership-demo-org-admin', 'org-future-events', NULL,
                  'person-demo-admin', 'administrator', unixepoch(),
                  unixepoch() + 300, NULL, unixepoch())
      `),
    ]);

    await expect(
      acceptEventInvitation(
        invitationAcceptanceRequest(),
        env as unknown as CloudflareEnvironment,
        "evt-org-admin-scope",
        ["administrator"],
      ),
    ).resolves.toMatchObject({
      eventId: "evt-org-admin-scope",
      role: "administrator",
    });
    const accepted = await env.DB.prepare(
      `
      SELECT accepted_at AS acceptedAt
        FROM memberships
       WHERE id = 'membership-demo-org-admin'
    `,
    ).first<{ acceptedAt: number | null }>();
    expect(accepted?.acceptedAt).toBeTypeOf("number");
  });

  it("allows parallel explicit invitation submissions to share one acceptance", async () => {
    const auditBefore = await env.DB.prepare(
      `
      SELECT COUNT(*) AS count
        FROM audit_events
       WHERE entity_id = ? AND action = 'membership.accepted'
    `,
    )
      .bind(adminMembershipId)
      .first<{ count: number }>();
    await env.DB.prepare(
      `
      UPDATE memberships
         SET accepted_at = NULL, invitation_expires_at = unixepoch() + 300
       WHERE id = ?
    `,
    )
      .bind(adminMembershipId)
      .run();

    const viewers = await Promise.all(
      Array.from({ length: 4 }, () =>
        acceptEventInvitation(
          invitationAcceptanceRequest(),
          env as unknown as CloudflareEnvironment,
          eventId,
          ["administrator"],
        ),
      ),
    );
    expect(viewers).toHaveLength(4);
    expect(viewers.every((viewer) => viewer.role === "administrator")).toBe(
      true,
    );
    const auditAfter = await env.DB.prepare(
      `
      SELECT COUNT(*) AS count
        FROM audit_events
       WHERE entity_id = ? AND action = 'membership.accepted'
    `,
    )
      .bind(adminMembershipId)
      .first<{ count: number }>();
    expect(auditAfter?.count).toBe(Number(auditBefore?.count ?? 0) + 1);
  });

  it("denies a revoked membership even when it was previously accepted", async () => {
    await env.DB.prepare(
      "UPDATE memberships SET revoked_at = unixepoch() WHERE id = ?",
    )
      .bind(adminMembershipId)
      .run();

    await expect(
      requireEventRole(
        request,
        env as unknown as CloudflareEnvironment,
        eventId,
        ["administrator"],
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("keeps loaders read-only and accepts a valid pending invitation only by explicit POST", async () => {
    const auditBefore = await env.DB.prepare(
      `
      SELECT COUNT(*) AS count FROM audit_events
       WHERE entity_id = ? AND action = 'membership.accepted'
    `,
    )
      .bind(adminMembershipId)
      .first<{ count: number }>();
    await env.DB.prepare(
      `
      UPDATE memberships
         SET accepted_at = NULL, invitation_expires_at = unixepoch() + 300
       WHERE id = ?
    `,
    )
      .bind(adminMembershipId)
      .run();

    await expect(
      requireEventRole(
        request,
        env as unknown as CloudflareEnvironment,
        eventId,
        ["administrator"],
      ),
    ).rejects.toMatchObject({ status: 403 });

    const pending = await env.DB.prepare(
      "SELECT accepted_at AS acceptedAt FROM memberships WHERE id = ?",
    )
      .bind(adminMembershipId)
      .first<{ acceptedAt: number | null }>();
    expect(pending?.acceptedAt).toBeNull();

    await expect(
      acceptEventInvitation(
        invitationAcceptanceRequest(),
        env as unknown as CloudflareEnvironment,
        eventId,
        ["administrator"],
      ),
    ).resolves.toMatchObject({
      personId: "person-demo-admin",
      organisationId: "org-future-events",
      eventId,
      role: "administrator",
    });
    await expect(
      requireEventRole(
        request,
        env as unknown as CloudflareEnvironment,
        eventId,
        ["administrator"],
      ),
    ).resolves.toMatchObject({ role: "administrator" });

    const [membership, audit, auditAfter] = await Promise.all([
      env.DB.prepare(
        "SELECT accepted_at AS acceptedAt FROM memberships WHERE id = ?",
      )
        .bind(adminMembershipId)
        .first<{ acceptedAt: number | null }>(),
      env.DB.prepare(
        `
        SELECT organisation_id AS organisationId, event_id AS eventId,
               actor_person_id AS actorPersonId, metadata_json AS metadataJson
          FROM audit_events
         WHERE entity_id = ? AND action = 'membership.accepted'
      `,
      )
        .bind(adminMembershipId)
        .first<{
          organisationId: string;
          eventId: string;
          actorPersonId: string;
          metadataJson: string;
        }>(),
      env.DB.prepare(
        `
        SELECT COUNT(*) AS count FROM audit_events
         WHERE entity_id = ? AND action = 'membership.accepted'
      `,
      )
        .bind(adminMembershipId)
        .first<{ count: number }>(),
    ]);
    expect(membership?.acceptedAt).toBeTypeOf("number");
    expect(audit).toMatchObject({
      organisationId: "org-future-events",
      eventId,
      actorPersonId: "person-demo-admin",
    });
    expect(JSON.parse(audit!.metadataJson)).toEqual({ role: "administrator" });
    expect(auditAfter?.count).toBe(Number(auditBefore?.count ?? 0) + 1);
  });

  it("does not accept an invitation when its required audit insert is suppressed", async () => {
    const auditBefore = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM audit_events
        WHERE entity_id = ? AND action = 'membership.accepted'`,
    )
      .bind(adminMembershipId)
      .first<{ count: number }>();
    await env.DB.batch([
      env.DB.prepare(
        `UPDATE memberships
            SET accepted_at = NULL, invitation_expires_at = unixepoch() + 300,
                last_operation_id = NULL
          WHERE id = ?`,
      ).bind(adminMembershipId),
      env.DB.prepare(
        `CREATE TRIGGER suppress_membership_acceptance_audit
         BEFORE INSERT ON audit_events
         WHEN NEW.action = 'membership.accepted'
         BEGIN
           SELECT RAISE(IGNORE);
         END`,
      ),
    ]);
    try {
      await expect(
        acceptEventInvitation(
          invitationAcceptanceRequest(),
          env as unknown as CloudflareEnvironment,
          eventId,
          ["administrator"],
        ),
      ).rejects.toMatchObject({ status: 403 });
      await expect(
        env.DB.prepare(
          `SELECT accepted_at AS acceptedAt,
                  (SELECT COUNT(*) FROM audit_events
                    WHERE entity_id = ?
                      AND action = 'membership.accepted') AS auditCount
             FROM memberships WHERE id = ?`,
        )
          .bind(adminMembershipId, adminMembershipId)
          .first(),
      ).resolves.toEqual({
        acceptedAt: null,
        auditCount: auditBefore?.count ?? 0,
      });
    } finally {
      await env.DB.prepare(
        "DROP TRIGGER IF EXISTS suppress_membership_acceptance_audit",
      ).run();
    }
  });

  it("denies an expired pending invitation without accepting or auditing it", async () => {
    const before = await env.DB.prepare(
      `
      SELECT COUNT(*) AS count FROM audit_events
       WHERE entity_id = ? AND action = 'membership.accepted'
    `,
    )
      .bind(adminMembershipId)
      .first<{ count: number }>();
    await env.DB.prepare(
      `
      UPDATE memberships
         SET accepted_at = NULL, invitation_expires_at = unixepoch() - 1
       WHERE id = ?
    `,
    )
      .bind(adminMembershipId)
      .run();

    await expect(
      acceptEventInvitation(
        invitationAcceptanceRequest(),
        env as unknown as CloudflareEnvironment,
        eventId,
        ["administrator"],
      ),
    ).rejects.toMatchObject({ status: 403 });

    const after = await env.DB.prepare(
      `
      SELECT COUNT(*) AS count FROM audit_events
       WHERE entity_id = ? AND action = 'membership.accepted'
    `,
    )
      .bind(adminMembershipId)
      .first<{ count: number }>();
    expect(after?.count).toBe(before?.count);
  });

  it("fails closed for a pending invitation without an expiry", async () => {
    await env.DB.prepare(
      `UPDATE memberships
          SET accepted_at = NULL, invited_at = unixepoch(),
              invitation_expires_at = NULL, revoked_at = NULL
        WHERE id = ?`,
    )
      .bind(adminMembershipId)
      .run();

    await expect(
      acceptEventInvitation(
        invitationAcceptanceRequest(),
        env as unknown as CloudflareEnvironment,
        eventId,
        ["administrator"],
      ),
    ).rejects.toMatchObject({ status: 403 });
    await expect(
      requireEventRole(
        request,
        env as unknown as CloudflareEnvironment,
        eventId,
        ["administrator"],
      ),
    ).rejects.toMatchObject({ status: 403 });
  });

  it("rejects GET and cross-origin invitation acceptance", async () => {
    await env.DB.prepare(
      `UPDATE memberships
          SET accepted_at = NULL, invited_at = unixepoch(),
              invitation_expires_at = unixepoch() + 300, revoked_at = NULL
        WHERE id = ?`,
    )
      .bind(adminMembershipId)
      .run();

    await expect(
      Promise.resolve().then(() =>
        acceptEventInvitation(
          request,
          env as unknown as CloudflareEnvironment,
          eventId,
          ["administrator"],
        ),
      ),
    ).rejects.toMatchObject({ status: 405 });
    await expect(
      Promise.resolve().then(() =>
        acceptEventInvitation(
          invitationAcceptanceRequest("https://attacker.example"),
          env as unknown as CloudflareEnvironment,
          eventId,
          ["administrator"],
        ),
      ),
    ).rejects.toMatchObject({ status: 403 });
  });
});

function accountEnvironment() {
  return {
    ...(env as unknown as CloudflareEnvironment),
    APP_ENV: "production",
    DEMO_MODE: "false",
    EVALUATION_MODE: "false",
  } as unknown as CloudflareEnvironment;
}

async function betterAuthCookie(personId: string) {
  const token = `session-${crypto.randomUUID()}`;
  await env.DB.prepare(
    `INSERT INTO auth_sessions (
       id, person_id, token, expires_at, created_at, updated_at
     ) VALUES (?, ?, ?, unixepoch() + 3600, unixepoch(), unixepoch())`,
  )
    .bind(crypto.randomUUID(), personId, token)
    .run();
  return serializeSignedCookie(
    "better-auth.session_token",
    token,
    String((env as unknown as CloudflareEnvironment).BETTER_AUTH_SECRET),
  );
}

/**
 * The state an unverified social sign-up leaves behind: a person keyed by an
 * address it never proved, a provider login and a live session.
 */
async function unprovenIdentity() {
  const personId = `person-unproven-${crypto.randomUUID()}`;
  const email = `invitee-${crypto.randomUUID()}@example.com`;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO people (
         id, email, display_name, email_verified, profile_status,
         created_at, updated_at
       ) VALUES (?, ?, 'Unproven claimant', 0, 'draft', unixepoch(), unixepoch())`,
    ).bind(personId, email),
    env.DB.prepare(
      `INSERT INTO auth_accounts (
         id, person_id, provider_id, account_id, created_at, updated_at
       ) VALUES (?, ?, 'microsoft', ?, unixepoch(), unixepoch())`,
    ).bind(crypto.randomUUID(), personId, `oid-${crypto.randomUUID()}`),
  ]);
  return { personId, email, cookie: await betterAuthCookie(personId) };
}

function acceptanceRequest(cookie: string) {
  return new Request("http://localhost/events/select", {
    method: "POST",
    headers: { origin: "http://localhost", cookie },
  });
}

describe("email-verified identity", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("refuses an unverified session at page and API boundaries", async () => {
    const { cookie } = await unprovenIdentity();
    const page = await requireAuthenticatedPerson(
      new Request("http://localhost/sponsor", { headers: { cookie } }),
      accountEnvironment(),
    ).catch((error: unknown) => error);
    expect(page).toBeInstanceOf(Response);
    expect((page as Response).status).toBe(302);
    expect((page as Response).headers.get("location")).toBe(
      "/sign-in?returnTo=%2Fsponsor",
    );

    const api = await requireAuthenticatedPerson(
      new Request("http://localhost/api/v1/events/evt-foe-2025/changes", {
        headers: { cookie },
      }),
      accountEnvironment(),
      "response",
    ).catch((error: unknown) => error);
    expect(api).toBeInstanceOf(Response);
    expect((api as Response).status).toBe(403);
    await expect((api as Response).text()).resolves.toContain(
      "Confirm your email address",
    );
  });

  it.each([
    ["administrator", ["owner", "administrator"]],
    ["evaluator", ["evaluator"]],
  ] as const)(
    "does not let an unverified pre-registration accept a %s invitation until the address is proven",
    async (role, allowedRoles) => {
      const testEnv = accountEnvironment();
      const claimant = await unprovenIdentity();
      let membershipId: string;
      if (role === "administrator") {
        ({ membershipId } = await new EventAdministratorRepository(
          testEnv,
        ).inviteAdministrator(
          "org-future-events",
          eventId,
          "person-demo-admin",
          {
            name: "Expected invitee",
            email: claimant.email,
            scope: "event",
          },
        ));
      } else {
        membershipId = `membership-unproven-${crypto.randomUUID()}`;
        await env.DB.prepare(
          `INSERT INTO memberships (
             id, organisation_id, event_id, person_id, role, invited_at,
             invitation_expires_at, accepted_at, created_at
           ) VALUES (?, 'org-future-events', ?, ?, 'evaluator', unixepoch(),
                     unixepoch() + 300, NULL, unixepoch())`,
        )
          .bind(membershipId, eventId, claimant.personId)
          .run();
      }

      const refused = await acceptEventInvitation(
        acceptanceRequest(claimant.cookie),
        testEnv,
        eventId,
        allowedRoles,
        "response",
      ).catch((error: unknown) => error);
      expect(refused).toMatchObject({ status: 403 });
      await expect(
        env.DB.prepare(
          `SELECT accepted_at AS acceptedAt,
                  (SELECT COUNT(*) FROM audit_events
                    WHERE entity_id = ? AND action = 'membership.accepted') AS auditCount
             FROM memberships WHERE id = ?`,
        )
          .bind(membershipId, membershipId)
          .first(),
      ).resolves.toEqual({ acceptedAt: null, auditCount: 0 });

      const delivery = vi.fn(
        async () =>
          new Response(JSON.stringify({ id: "email-proof" }), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      );
      vi.stubGlobal("fetch", delivery);
      await createAuth(testEnv).api.signInMagicLink({
        body: { email: claimant.email, callbackURL: "/events/select" },
        headers: new Headers({ origin: "http://localhost" }),
      });
      const [, init] = delivery.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      const link = (
        JSON.parse(String(init.body)) as { text: string }
      ).text.match(/https?:\/\/\S+/u)?.[0];
      const verified = await createAuth(testEnv).handler(new Request(link!));
      expect(verified.status).toBe(302);
      const provenCookie = verified.headers
        .getSetCookie()
        .find((value) => value.startsWith("better-auth.session_token="))
        ?.split(";", 1)[0];
      expect(provenCookie).toBeTruthy();

      // Proving the address revokes the unproven provider login and session.
      await expect(
        env.DB.prepare(
          `SELECT email_verified AS emailVerified,
                  (SELECT COUNT(*) FROM auth_accounts WHERE person_id = people.id) AS accounts
             FROM people WHERE id = ?`,
        )
          .bind(claimant.personId)
          .first(),
      ).resolves.toEqual({ emailVerified: 1, accounts: 0 });
      await expect(
        requireAuthenticatedPerson(
          new Request("http://localhost/events/select", {
            headers: { cookie: claimant.cookie },
          }),
          testEnv,
          "response",
        ),
      ).rejects.toMatchObject({ status: 401 });

      await expect(
        acceptEventInvitation(
          acceptanceRequest(provenCookie!),
          testEnv,
          eventId,
          allowedRoles,
          "response",
        ),
      ).resolves.toMatchObject({ personId: claimant.personId, role });
    },
  );
});

describe("event role access copy", () => {
  it("describes the authorised workspace instead of claiming the person cannot manage the event", () => {
    expect(eventRoleAccessMessage(["owner"])).toContain("organisation owners");
    expect(eventRoleAccessMessage(["owner", "administrator"])).toContain(
      "event administrators",
    );
    expect(eventRoleAccessMessage(["evaluator"])).toContain(
      "organiser must invite",
    );
    expect(
      eventRoleAccessMessage([
        "owner",
        "administrator",
        "committee_chair",
        "evaluator",
      ]),
    ).toContain("organiser must invite");
    expect(eventRoleAccessMessage(["speaker", "submitter"])).toContain(
      "participant workspace",
    );
    expect(
      eventRoleAccessMessage(["owner", "administrator", "committee_chair"]),
    ).toContain("committee chairs");
    expect(eventRoleAccessMessage([])).toContain("no authorised roles");
  });
});
