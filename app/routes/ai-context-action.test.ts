import { env } from "cloudflare:test";
import { serializeSignedCookie } from "better-call";
import { RouterContextProvider } from "react-router";
import { describe, expect, it } from "vitest";
import { providerFailureMessage } from "~/modules/ai/ai-assistant-errors";
import { WORKERS_AI_MODEL } from "~/modules/ai/ai-provider.server";

import { currentEventCookie } from "~/platform/auth/current-event.server";
import { cloudflareContext } from "~/platform/cloudflare-context";
import {
  DEMO_EVENT_ID,
  SBEK_FIXTURE_PEOPLE,
} from "~/platform/demo/demo-identities";
import { resetProductionEvaluationFixture } from "~/platform/evaluation/evaluation-fixture.server";
import {
  acquireEvaluationFixtureReset,
  markEvaluationFixtureResetFailed,
} from "~/platform/evaluation/evaluation-fixture-reset-lock.server";
import { action } from "./ai-context-action";

function productionEnvironment() {
  return {
    ...(env as unknown as CloudflareEnvironment),
    APP_ENV: "production",
    DEMO_MODE: "false",
    EVALUATION_MODE: "true",
    EVALUATION_ACCESS_CODE: "0123456789abcdef0123456789abcdef",
    EVALUATION_SESSION_SECRET:
      "evaluation-session-secret-with-more-than-thirty-two-characters",
    BETTER_AUTH_SECRET:
      "evaluation-route-better-auth-secret-with-thirty-two-characters",
    BETTER_AUTH_URL: "https://app.programcue.com",
    AUTH_EMAIL_FROM: "Program Cue <auth@programcue.com>",
    EMAIL_PROVIDER: "resend",
    RESEND_API_KEY: "test-resend-key",
    AI: {} as Ai,
    EVALUATOR_ORGANIZER_EMAIL: "eval-organizer@programcue.com",
    EVALUATOR_SPEAKER_EMAIL: "eval-speaker@programcue.com",
    EVALUATOR_SECOND_SPEAKER_EMAIL: "eval-speaker-2@programcue.com",
    EVALUATOR_REVIEWER_EMAIL: "eval-reviewer@programcue.com",
    EVALUATOR_SHOWCASE_SUBMITTER_EMAIL:
      "eval-showcase-submitter@programcue.com",
    EVALUATOR_SHOWCASE_SPEAKER_EMAIL: "eval-showcase-speaker@programcue.com",
  } as CloudflareEnvironment;
}

function context(environment: CloudflareEnvironment) {
  const routerContext = new RouterContextProvider();
  routerContext.set(cloudflareContext, {
    env: environment,
    ctx: {} as ExecutionContext,
  });
  return routerContext;
}

async function organiserCookie(environment: CloudflareEnvironment) {
  await resetProductionEvaluationFixture(environment, "Future of Events 2027", {
    list: async () => [
      {
        id: "resend-domain-programcue",
        name: "programcue.com",
        status: "verified",
      },
    ],
  });
  const sessionToken = `context-action-${crypto.randomUUID()}`;
  await environment.DB.prepare(
    "UPDATE people SET email_verified = 1 WHERE id = ?",
  )
    .bind(SBEK_FIXTURE_PEOPLE.organizer.personId)
    .run();
  await environment.DB.prepare(
    `INSERT INTO auth_sessions (
       id, person_id, token, expires_at, created_at, updated_at
     ) VALUES (?, ?, ?, unixepoch() + 3600, unixepoch(), unixepoch())`,
  )
    .bind(
      crypto.randomUUID(),
      SBEK_FIXTURE_PEOPLE.organizer.personId,
      sessionToken,
    )
    .run();
  const authCookie = await serializeSignedCookie(
    "__Secure-better-auth.session_token",
    sessionToken,
    String(environment.BETTER_AUTH_SECRET),
  );
  const eventCookie = currentEventCookie(DEMO_EVENT_ID, environment).split(
    ";",
    1,
  )[0]!;
  return `${authCookie}; ${eventCookie}`;
}

function contextAction(
  environment: CloudflareEnvironment,
  cookie: string,
  body: Record<string, string>,
) {
  return action({
    request: new Request("https://app.programcue.com/actions/ai/context", {
      method: "POST",
      headers: {
        cookie,
        origin: "https://app.programcue.com",
      },
      body: new URLSearchParams(body),
    }),
    params: {},
    context: context(environment),
  } as never);
}

describe("contextual AI action", () => {
  it("returns an explicit conflict while the evaluation fixture is resetting", async () => {
    const environment = productionEnvironment();
    const cookie = await organiserCookie(environment);
    const ownerToken = crypto.randomUUID();
    await acquireEvaluationFixtureReset(environment, ownerToken);

    try {
      const response = await contextAction(environment, cookie, {
        kind: "readiness_summary",
      });
      expect(response).toMatchObject({
        data: {
          ok: false,
          error:
            "The event assistant is unavailable while the evaluation fixture is resetting. Try again after the reset finishes.",
        },
        init: { status: 409 },
      });
    } finally {
      await markEvaluationFixtureResetFailed(
        environment,
        ownerToken,
        new Error("Contextual route conflict test completed."),
      );
    }
  });

  it("returns 429 while the organiser already has an AI request running", async () => {
    const environment = productionEnvironment();
    const cookie = await organiserCookie(environment);
    const runningId = crypto.randomUUID();
    await environment.DB.prepare(
      `INSERT INTO operation_jobs (
         id, organisation_id, event_id, requested_by_person_id, type,
         idempotency_key, correlation_id, status, payload_json,
         progress_total, progress_completed, progress_failed, attempt_count,
         cancellable, claim_token, claim_expires_at, started_at, created_at,
         updated_at
       ) SELECT ?, organisation_id, id, ?, 'ai.assistant.run', ?, ?,
                'running', '{}', 1, 0, 0, 1, 0, ?, unixepoch() + 120,
                unixepoch(), unixepoch(), unixepoch()
           FROM events WHERE id = ?`,
    )
      .bind(
        runningId,
        SBEK_FIXTURE_PEOPLE.organizer.personId,
        `ai.assistant.run:${runningId}`,
        runningId,
        `claim-${runningId}`,
        DEMO_EVENT_ID,
      )
      .run();
    try {
      const response = await contextAction(environment, cookie, {
        kind: "readiness_summary",
      });
      expect(response).toMatchObject({
        data: {
          ok: false,
          error: expect.stringContaining(
            "You already have an AI request running.",
          ),
        },
        init: { status: 429 },
      });
    } finally {
      await environment.DB.prepare("DELETE FROM operation_jobs WHERE id = ?")
        .bind(runningId)
        .run();
    }
  });

  it("returns sanitised copy instead of the provider's own failure wording", async () => {
    const environment = {
      ...productionEnvironment(),
      AI: {
        run: async () => ({
          id: "workers-refusal-route",
          model: WORKERS_AI_MODEL,
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: {
                role: "assistant",
                content: null,
                refusal: "Internal provider policy 42 for account acct_123",
              },
            },
          ],
        }),
      } as unknown as Ai,
    } as CloudflareEnvironment;
    const cookie = await organiserCookie(environment);
    const response = await contextAction(environment, cookie, {
      kind: "readiness_summary",
    });
    expect(response).toMatchObject({
      data: { ok: false, error: providerFailureMessage(new Error("unread")) },
      init: { status: 502 },
    });
    expect(JSON.stringify(response)).not.toContain("acct_123");
  });

  it("no longer offers the unguarded review aid", async () => {
    const environment = productionEnvironment();
    const cookie = await organiserCookie(environment);
    const response = await contextAction(environment, cookie, {
      kind: "review_aid",
      assignmentId: "any-assignment",
    });
    expect(response).toMatchObject({
      data: { ok: false, error: "Unsupported contextual AI action." },
      init: { status: 400 },
    });
  });
});
