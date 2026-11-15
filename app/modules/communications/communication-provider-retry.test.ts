import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

import { PROVIDER_RETRY_MAX_ATTEMPTS } from "~/platform/operations/provider-retry";
import { processCommunicationSend } from "../../../workers/communications-queue";
import {
  communicationEnvironment,
  confirmPreviewed,
  viewer,
} from "./communication-provider-delivery.test-support";
import { CommunicationService } from "./communication-service.server";
import { ResendEmailProvider } from "./resend.server";

afterEach(() => vi.restoreAllMocks());

type QueuedSend = { message: unknown; options?: QueueSendOptions };

async function confirmedSend(
  label: string,
  kind: "transactional" | "optional",
) {
  const { testEnv, sent } = await communicationEnvironment();
  const service = new CommunicationService(testEnv);
  const saved = await service.saveTemplate(viewer, {
    name: `Provider retry ${label}`,
    category: "ad_hoc",
    subject: "Update from {{event.name}}",
    content: {
      body: "Hello {{recipient.firstName}}.",
      physicalAddress: "100 Programme Way, Toronto",
    },
  });
  await service.publishTemplate(viewer, saved.versionId);
  const confirmed = await confirmPreviewed(service, {
    templateVersionId: saved.versionId,
    audienceType: "manual",
    manualRecipients: `Retry Recipient <retry-${label}@example.com>`,
    kind,
    idempotencyKey: `provider-retry-${label}-${crypto.randomUUID()}`,
  });
  const sends: QueuedSend[] = [];
  const retryEnv = {
    ...testEnv,
    OPERATIONS_QUEUE: {
      send: async (message: unknown, options?: QueueSendOptions) => {
        sends.push(options ? { message, options } : { message });
      },
    },
  } as unknown as CloudflareEnvironment;
  return { retryEnv, firstMessage: sent[0], sends, confirmed };
}

function recordingProvider(
  respond: (attempt: number) => Response | Promise<Response>,
) {
  const requests: Array<{ key: string; body: string }> = [];
  const provider = new ResendEmailProvider(
    "provider-retry-key",
    async (_input, init) => {
      requests.push({
        key: new Headers(init?.headers).get("idempotency-key") ?? "",
        body: String(init?.body),
      });
      return respond(requests.length);
    },
  );
  return { provider, requests };
}

async function deliveryState(communicationId: string) {
  return env.DB.prepare(
    `SELECT o.status AS operationStatus, c.status AS communicationStatus,
            d.status AS deliveryStatus, d.failure_code AS failureCode,
            d.failure_message AS failureMessage,
            d.next_attempt_at - unixepoch() AS dueInSeconds,
            d.attempt_count AS attemptCount, oi.status AS itemStatus
       FROM communications c
       JOIN operation_jobs o ON o.id = c.operation_id
       JOIN communication_deliveries d ON d.communication_id = c.id
       JOIN operation_items oi ON oi.operation_id = o.id AND oi.entity_id = d.id
      WHERE c.id = ?`,
  )
    .bind(communicationId)
    .first<{
      operationStatus: string;
      communicationStatus: string;
      deliveryStatus: string;
      failureCode: string | null;
      failureMessage: string | null;
      dueInSeconds: number | null;
      attemptCount: number;
      itemStatus: string;
    }>();
}

async function makeDue(communicationId: string) {
  await env.DB.prepare(
    `UPDATE communication_deliveries SET next_attempt_at = unixepoch() - 1
      WHERE communication_id = ? AND next_attempt_at IS NOT NULL`,
  )
    .bind(communicationId)
    .run();
}

describe("transient email provider failures", () => {
  it("honours Retry-After, then resends the identical body under the same idempotency key", async () => {
    const { retryEnv, firstMessage, sends, confirmed } = await confirmedSend(
      "rate-limit",
      "optional",
    );
    const { provider, requests } = recordingProvider((attempt) =>
      attempt === 1
        ? Response.json(
            { name: "rate_limit_exceeded", message: "Too many requests." },
            { status: 429, headers: { "retry-after": "30" } },
          )
        : Response.json({ id: "resend-after-rate-limit" }),
    );

    await processCommunicationSend(firstMessage, retryEnv, { email: provider });
    expect(requests).toHaveLength(1);
    const waiting = await deliveryState(confirmed.communicationId);
    expect(waiting).toMatchObject({
      operationStatus: "queued",
      communicationStatus: "queued",
      deliveryStatus: "queued",
      failureCode: "ResendDeliveryError",
      failureMessage: "Too many requests.",
      attemptCount: 1,
      itemStatus: "pending",
    });
    expect(waiting?.dueInSeconds).toBeGreaterThanOrEqual(29);
    expect(waiting?.dueInSeconds).toBeLessThanOrEqual(30);
    expect(sends).toHaveLength(1);
    expect(sends[0]?.message).toMatchObject({
      type: "communication.send",
      operationId: confirmed.operationId,
    });
    expect(sends[0]?.options?.delaySeconds).toBeGreaterThanOrEqual(29);
    expect(sends[0]?.options?.delaySeconds).toBeLessThanOrEqual(30);

    // An early redelivery keeps waiting instead of calling the provider.
    await processCommunicationSend(sends[0]?.message, retryEnv, {
      email: provider,
    });
    expect(requests).toHaveLength(1);
    expect(sends).toHaveLength(2);
    expect(sends[1]?.options?.delaySeconds).toBeGreaterThan(0);

    await makeDue(confirmed.communicationId);
    await processCommunicationSend(sends[1]?.message, retryEnv, {
      email: provider,
    });
    expect(requests).toHaveLength(2);
    expect(requests[1]?.key).toBe(requests[0]?.key);
    // The optional unsubscribe link is derived from the delivery, so the
    // retried body matches the first attempt byte for byte.
    expect(requests[0]?.body).toContain("/communications/unsubscribe/");
    expect(requests[1]?.body).toBe(requests[0]?.body);
    await expect(
      deliveryState(confirmed.communicationId),
    ).resolves.toMatchObject({
      operationStatus: "completed",
      communicationStatus: "sent",
      deliveryStatus: "sent",
      failureCode: null,
      dueInSeconds: null,
      attemptCount: 2,
      itemStatus: "completed",
    });
  });

  it("fails with the provider reason once the retry budget is spent", async () => {
    const { retryEnv, firstMessage, sends, confirmed } = await confirmedSend(
      "exhausted",
      "transactional",
    );
    const { provider, requests } = recordingProvider(() =>
      Response.json(
        { name: "internal_server_error", message: "Resend is unavailable." },
        { status: 503 },
      ),
    );
    let message = firstMessage;
    for (let attempt = 1; attempt <= PROVIDER_RETRY_MAX_ATTEMPTS; attempt++) {
      await processCommunicationSend(message, retryEnv, { email: provider });
      expect(requests).toHaveLength(attempt);
      if (attempt < PROVIDER_RETRY_MAX_ATTEMPTS) {
        expect(sends).toHaveLength(attempt);
        message = sends.at(-1)?.message;
        await makeDue(confirmed.communicationId);
      }
    }
    expect(sends).toHaveLength(PROVIDER_RETRY_MAX_ATTEMPTS - 1);
    await expect(
      deliveryState(confirmed.communicationId),
    ).resolves.toMatchObject({
      operationStatus: "failed",
      communicationStatus: "failed",
      deliveryStatus: "failed",
      failureCode: "ResendDeliveryError",
      failureMessage: `Resend is unavailable. Automatic retries stopped after ${PROVIDER_RETRY_MAX_ATTEMPTS} attempts.`,
      dueInSeconds: null,
      attemptCount: PROVIDER_RETRY_MAX_ATTEMPTS,
      itemStatus: "failed",
    });
  });

  it("keeps a permanent rejection final without an automatic retry", async () => {
    const { retryEnv, firstMessage, sends, confirmed } = await confirmedSend(
      "permanent",
      "transactional",
    );
    const { provider, requests } = recordingProvider(() =>
      Response.json(
        { name: "validation_error", message: "Invalid recipient." },
        { status: 422 },
      ),
    );
    await processCommunicationSend(firstMessage, retryEnv, { email: provider });
    expect(requests).toHaveLength(1);
    expect(sends).toEqual([]);
    await expect(
      deliveryState(confirmed.communicationId),
    ).resolves.toMatchObject({
      operationStatus: "failed",
      deliveryStatus: "failed",
      failureMessage: "Invalid recipient.",
      dueInSeconds: null,
    });
  });

  it("records an idempotency conflict as an unconfirmed outcome, not a retry or a success", async () => {
    const { retryEnv, firstMessage, sends, confirmed } = await confirmedSend(
      "conflict",
      "transactional",
    );
    const { provider, requests } = recordingProvider(() =>
      Response.json(
        {
          name: "invalid_idempotent_request",
          message:
            "Same idempotency key used with a different request payload.",
        },
        { status: 409 },
      ),
    );
    await processCommunicationSend(firstMessage, retryEnv, { email: provider });
    expect(requests).toHaveLength(1);
    expect(sends).toEqual([]);
    const state = await deliveryState(confirmed.communicationId);
    expect(state).toMatchObject({
      operationStatus: "failed",
      deliveryStatus: "failed",
      failureCode: "provider_idempotency_conflict",
      dueInSeconds: null,
    });
    expect(state?.failureMessage).toContain(
      "cannot confirm whether an earlier attempt was delivered",
    );
  });

  it("treats a network failure as transient", async () => {
    const { retryEnv, firstMessage, sends, confirmed } = await confirmedSend(
      "network",
      "transactional",
    );
    const { provider, requests } = recordingProvider(() => {
      throw new TypeError("Network connection lost.");
    });
    await processCommunicationSend(firstMessage, retryEnv, { email: provider });
    expect(requests).toHaveLength(1);
    expect(sends).toHaveLength(1);
    await expect(
      deliveryState(confirmed.communicationId),
    ).resolves.toMatchObject({
      operationStatus: "queued",
      deliveryStatus: "queued",
      failureMessage: "Resend could not be reached: Network connection lost.",
    });
  });
});
