import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { beforeEach, describe, expect, it } from "vitest";

import { CalendarService } from "~/modules/calendars/calendar-service.server";
import {
  calendarTestViewer,
  scheduledSpeakerEnvironment,
} from "~/modules/calendars/calendar-service-test-fixture";
import {
  communicationEnvironment,
  confirmPreviewed,
} from "~/modules/communications/communication-provider-delivery.test-support";
import { CommunicationService } from "~/modules/communications/communication-service.server";
import { RecipientQuery } from "~/modules/communications/recipient-query.server";
import { ResendEmailProvider } from "~/modules/communications/resend.server";
import {
  EventInvitationAddressError,
  EventService,
} from "~/modules/events/event-service.server";
import { ApiKeyService } from "~/platform/api/api-key-service.server";
import type { Viewer } from "~/platform/auth/authorize.server";
import { currentEventCookie } from "~/platform/auth/current-event.server";
import { cloudflareContext } from "~/platform/cloudflare-context";
import {
  DEMO_EVENT_ID,
  DEMO_ORGANISATION_ID,
  SBEK_FIXTURE_PEOPLE,
} from "~/platform/demo/demo-identities";
import { ensureDemoData } from "~/platform/demo/seed.server";
import { WebhookEndpointService } from "~/platform/operations/webhook-endpoint-service.server";
import { action as administrationCommandAction } from "~/routes/api-administration-command";
import { action as apiSettingsAction } from "~/routes/api-settings";
import {
  processCalendarSync,
  processCommunicationSend,
} from "../../../workers/communications-queue";
import {
  assertEvaluationRecipientAllowed,
  EVALUATION_CREDENTIALS_UNAVAILABLE_MESSAGE,
  EVALUATION_RECIPIENT_EXCLUSION_REASON,
  EvaluationCredentialPermissionError,
  EvaluationRecipientConfigurationError,
  EvaluationRecipientNotAllowedError,
  evaluationRecipientPolicy,
} from "./evaluation-outbound-policy.server";
import { evaluationSessionCookie } from "./evaluation-session.server";

const CONTROLLED_MAILBOX = "eval-reviewer@programcue.com";
const STRANGER = "stranger@outside-recipient.dev";

function evaluationEnvironment(
  base: CloudflareEnvironment = env as unknown as CloudflareEnvironment,
  overrides: Record<string, unknown> = {},
) {
  return {
    ...base,
    APP_ENV: "production",
    DEMO_MODE: "false",
    EVALUATION_MODE: "true",
    EMAIL_PROVIDER: "resend",
    EVALUATION_ACCESS_CODE: "0123456789abcdef0123456789abcdef",
    EVALUATION_SESSION_SECRET:
      "evaluation-session-secret-with-more-than-thirty-two-characters",
    ...overrides,
  } as CloudflareEnvironment;
}

const evaluationOrganizer: Viewer = {
  personId: SBEK_FIXTURE_PEOPLE.organizer.personId,
  name: SBEK_FIXTURE_PEOPLE.organizer.name,
  email: SBEK_FIXTURE_PEOPLE.organizer.email,
  role: "owner",
  organisationId: DEMO_ORGANISATION_ID,
  eventId: DEMO_EVENT_ID,
  demo: false,
  evaluation: true,
};

function context(testEnv: CloudflareEnvironment) {
  const routeContext = new RouterContextProvider();
  routeContext.set(cloudflareContext, {
    env: testEnv,
    ctx: {} as ExecutionContext,
  });
  return routeContext;
}

async function organizerEvaluationCookie(testEnv: CloudflareEnvironment) {
  await testEnv.DB.prepare(
    `INSERT INTO audit_events (
       id, actor_kind, origin, metadata_version, organisation_id, event_id, actor_id, action,
       entity_type, entity_id, metadata_json, created_at
     ) VALUES (?, 'system', 'internal', 1, ?, ?, 'test-operator',
               'evaluation.fixture.reset', 'event', ?, '{}', unixepoch())`,
  )
    .bind(
      crypto.randomUUID(),
      DEMO_ORGANISATION_ID,
      DEMO_EVENT_ID,
      DEMO_EVENT_ID,
    )
    .run();
  return (await evaluationSessionCookie(testEnv, "organizer")).split(
    ";",
    1,
  )[0]!;
}

beforeEach(async () => {
  await ensureDemoData(env as unknown as CloudflareEnvironment);
  // The operator reset provisions routeable fixture mailboxes; the demo seed
  // uses reserved placeholders, which are never controlled mailboxes.
  await env.DB.prepare("UPDATE people SET email = ? WHERE id = ?")
    .bind(CONTROLLED_MAILBOX, SBEK_FIXTURE_PEOPLE.reviewer.personId)
    .run();
});

describe("evaluation recipient bound", () => {
  it("allows only the controlled mailboxes for the evaluation organisation", async () => {
    const evaluation = evaluationEnvironment();
    await expect(
      evaluationRecipientPolicy(
        env as unknown as CloudflareEnvironment,
        DEMO_ORGANISATION_ID,
      ),
    ).resolves.toBeNull();
    await expect(
      evaluationRecipientPolicy(evaluation, "org-customer"),
    ).resolves.toBeNull();

    const policy = await evaluationRecipientPolicy(
      evaluation,
      DEMO_ORGANISATION_ID,
    );
    expect(policy?.allows(" Eval-Reviewer@ProgramCue.com ")).toBe(true);
    expect(policy?.allows(STRANGER)).toBe(false);
    await expect(
      assertEvaluationRecipientAllowed(
        evaluation,
        DEMO_ORGANISATION_ID,
        STRANGER,
      ),
    ).rejects.toBeInstanceOf(EvaluationRecipientNotAllowedError);

    const withJudge = evaluationEnvironment(undefined, {
      EVALUATION_CONTROLLED_RECIPIENTS: `judge@programcue.com, ${STRANGER}`,
    });
    await expect(
      assertEvaluationRecipientAllowed(
        withJudge,
        DEMO_ORGANISATION_ID,
        "Judge@programcue.com",
      ),
    ).resolves.toBeUndefined();

    const misconfigured = evaluationEnvironment(undefined, {
      EVALUATION_CONTROLLED_RECIPIENTS: "judge@example.com",
    });
    await expect(
      assertEvaluationRecipientAllowed(
        misconfigured,
        DEMO_ORGANISATION_ID,
        CONTROLLED_MAILBOX,
      ),
    ).rejects.toBeInstanceOf(EvaluationRecipientConfigurationError);
  });

  it("excludes other addresses from a recipient preview with a visible reason", async () => {
    const preview = await new RecipientQuery(evaluationEnvironment()).preview(
      evaluationOrganizer,
      {
        audienceType: "manual",
        manualRecipients: `${CONTROLLED_MAILBOX}, ${STRANGER}`,
        category: "ad_hoc",
        kind: "transactional",
      },
    );
    expect(preview.deliverable.map((recipient) => recipient.address)).toEqual([
      CONTROLLED_MAILBOX,
    ]);
    expect(preview.invalid).toEqual([
      expect.objectContaining({
        address: STRANGER,
        reason: EVALUATION_RECIPIENT_EXCLUSION_REASON,
      }),
    ]);
  });

  it("fails an already queued delivery to another address without calling the provider", async () => {
    const { testEnv, sent } = await communicationEnvironment();
    const service = new CommunicationService(testEnv);
    const saved = await service.saveTemplate(
      { ...evaluationOrganizer, evaluation: false, demo: true },
      {
        name: "Evaluation recipient bound",
        category: "ad_hoc",
        subject: "Evaluation recipient bound",
        content: {
          body: "Bounded body.",
          physicalAddress: "100 Programme Way, Toronto",
        },
      },
    );
    const author = { ...evaluationOrganizer, evaluation: false, demo: true };
    await service.publishTemplate(author, saved.versionId);
    // Queued before evaluation mode applied, as work created through an API
    // key, automation or earlier deploy would be.
    const confirmed = await confirmPreviewed(service, {
      templateVersionId: saved.versionId,
      audienceType: "manual",
      manualRecipients: `${CONTROLLED_MAILBOX}, ${STRANGER}`,
      kind: "transactional",
      idempotencyKey: `evaluation-recipient-${crypto.randomUUID()}`,
    });
    const recipients: string[] = [];
    const provider = new ResendEmailProvider(
      "evaluation-bound-key",
      async (_input, init) => {
        recipients.push(
          String((JSON.parse(String(init?.body)) as { to: unknown }).to),
        );
        return Response.json({ id: `resend-${recipients.length}` });
      },
    );

    await processCommunicationSend(sent[0], evaluationEnvironment(testEnv), {
      email: provider,
    });

    expect(recipients).toEqual([CONTROLLED_MAILBOX]);
    const deliveries = await env.DB.prepare(
      `SELECT recipient_address AS address, status, failure_code AS failureCode,
              failure_message AS failureMessage
         FROM communication_deliveries
        WHERE communication_id = ?
        ORDER BY recipient_address`,
    )
      .bind(confirmed.communicationId)
      .all<{
        address: string;
        status: string;
        failureCode: string | null;
        failureMessage: string | null;
      }>();
    expect(deliveries.results).toEqual([
      expect.objectContaining({ address: CONTROLLED_MAILBOX, status: "sent" }),
      expect.objectContaining({
        address: STRANGER,
        status: "failed",
        failureCode: "EvaluationRecipientNotAllowedError",
        failureMessage: expect.stringContaining(
          "controlled evaluation mailboxes",
        ),
      }),
    ]);
  });

  it("fails a queued calendar email to another address without calling the provider", async () => {
    const { testEnv, queued, sessionId } = await scheduledSpeakerEnvironment();
    const result = await new CalendarService(testEnv).queueLifecycle(
      calendarTestViewer,
      {
        sessionId,
        personId: "person-demo-speaker",
        method: "REQUEST",
        provider: "email_ics",
        idempotencyKey: `calendar-evaluation-bound-${crypto.randomUUID()}`,
      },
    );
    // A durable recipient outside the controlled mailboxes, as an earlier
    // deploy or a non-evaluation actor could have recorded.
    await testEnv.DB.prepare(
      `UPDATE communication_deliveries SET recipient_address = ?
        WHERE id = (SELECT delivery_id FROM calendar_invitations WHERE id = ?)`,
    )
      .bind(STRANGER, result.invitationId)
      .run();
    let providerCalls = 0;
    const provider = new ResendEmailProvider(
      "calendar-evaluation-key",
      async () => {
        providerCalls += 1;
        return Response.json({ id: "must-not-send" });
      },
    );

    await processCalendarSync(queued[0], evaluationEnvironment(testEnv), {
      email: provider,
    });

    expect(providerCalls).toBe(0);
    await expect(
      testEnv.DB.prepare(
        `SELECT delivery.status, operation.last_error AS lastError
           FROM calendar_invitations invitation
           JOIN communication_deliveries delivery
             ON delivery.id = invitation.delivery_id
           JOIN communications communication
             ON communication.id = delivery.communication_id
           JOIN operation_jobs operation
             ON operation.id = communication.operation_id
          WHERE invitation.id = ?`,
      )
        .bind(result.invitationId)
        .first(),
    ).resolves.toEqual({
      status: "failed",
      lastError: expect.stringContaining("controlled evaluation mailboxes"),
    });
  });

  it("refuses an administrator invitation to another address before mutation", async () => {
    await expect(
      new EventService(evaluationEnvironment()).inviteAdministrator(
        evaluationOrganizer,
        { name: "Stranger", email: STRANGER, scope: "event" },
      ),
    ).rejects.toBeInstanceOf(EventInvitationAddressError);
    await expect(
      env.DB.prepare("SELECT id FROM people WHERE email = ?")
        .bind(STRANGER)
        .first(),
    ).resolves.toBeNull();
  });
});

describe("evaluation credential bound", () => {
  it("refuses API keys and webhook endpoints at the service boundary", async () => {
    const testEnv = evaluationEnvironment();
    await expect(
      new ApiKeyService(testEnv).create(evaluationOrganizer, {
        name: "Evaluation key",
        scopes: ["events:read"],
      }),
    ).rejects.toBeInstanceOf(EvaluationCredentialPermissionError);
    await expect(
      new WebhookEndpointService(testEnv).create(evaluationOrganizer, {
        name: "Evaluation hook",
        url: "https://hooks.outside-recipient.dev/program-cue",
        eventTypes: ["session.updated"],
      }),
    ).rejects.toBeInstanceOf(EvaluationCredentialPermissionError);
    await expect(
      env.DB.prepare(
        `SELECT (SELECT COUNT(*) FROM api_keys WHERE created_by_person_id = ?) +
                (SELECT COUNT(*) FROM webhook_endpoints WHERE created_by_person_id = ?) AS count`,
      )
        .bind(evaluationOrganizer.personId, evaluationOrganizer.personId)
        .first(),
    ).resolves.toEqual({ count: 0 });
  });

  it("returns a specific refusal from the API settings page and command API", async () => {
    const testEnv = evaluationEnvironment();
    const cookie = await organizerEvaluationCookie(testEnv);
    const selectedEvent = currentEventCookie(DEMO_EVENT_ID, testEnv).split(
      ";",
      1,
    )[0];

    const settings = await apiSettingsAction({
      request: new Request("http://localhost/admin/api", {
        method: "POST",
        headers: {
          cookie: `${cookie}; ${selectedEvent}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          intent: "create",
          name: "Evaluation key",
          scopes: "events:read",
        }),
      }),
      params: {},
      context: context(testEnv),
    } as never);
    expect(settings).toMatchObject({
      init: { status: 403 },
      data: {
        ok: false,
        message: EVALUATION_CREDENTIALS_UNAVAILABLE_MESSAGE,
        token: null,
      },
    });

    const command = await administrationCommandAction({
      request: new Request(
        `http://localhost/api/v1/events/${DEMO_EVENT_ID}/administration/webhook-endpoints/new/save`,
        {
          method: "POST",
          headers: {
            cookie,
            origin: "http://localhost",
            "content-type": "application/json",
            "idempotency-key": `evaluation-webhook-${crypto.randomUUID()}`,
          },
          body: JSON.stringify({
            name: "Evaluation hook",
            url: "https://hooks.outside-recipient.dev/program-cue",
            eventTypes: ["session.updated"],
          }),
        },
      ),
      params: {
        eventId: DEMO_EVENT_ID,
        family: "webhook-endpoints",
        itemId: "new",
        command: "save",
      },
      context: context(testEnv),
    } as never);
    expect(command.status).toBe(403);
    await expect(command.json()).resolves.toMatchObject({
      error: { code: "EVALUATION_CREDENTIALS_UNAVAILABLE" },
    });
  });
});
