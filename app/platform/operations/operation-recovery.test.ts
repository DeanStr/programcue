import { env } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  communicationEnvironment,
  confirmPreviewed,
  viewer,
} from "~/modules/communications/communication-provider-delivery.test-support";
import { CommunicationService } from "~/modules/communications/communication-service.server";
import {
  handleProgramCueQueueMessage,
  PROGRAM_CUE_QUEUE_MAX_ATTEMPTS,
  QUEUE_CLAIM_LEASE_SECONDS,
} from "../../../workers/communications-queue";
import {
  D1_BACKUP_CRON,
  D1_BACKUP_MONITOR_CRON,
} from "../../../workers/d1-backup-workflow";
import worker from "../../../workers/index";
import {
  EXPIRED_LEASE_GRACE_SECONDS,
  MAX_OPERATION_RECOVERY_DISPATCHES,
  OPERATION_RECOVERY_WINDOW_SECONDS,
  recoverStalledOperations,
  STALLED_OPERATION_SECONDS,
} from "./operation-recovery.server";
import { OperationService } from "./operation-service.server";
import { PROVIDER_RETRY_MAX_DELAY_SECONDS } from "./provider-retry";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function queuedCommunication(label: string) {
  const { testEnv, sent } = await communicationEnvironment();
  const service = new CommunicationService(testEnv);
  const saved = await service.saveTemplate(viewer, {
    name: `Recovery ${label}`,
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
    manualRecipients: `Recovery Recipient <recovery-${label}@example.com>`,
    kind: "transactional",
    idempotencyKey: `recovery-${label}-${crypto.randomUUID()}`,
  });
  if (!confirmed.operationId) throw new Error("Expected a queued operation.");
  return {
    testEnv,
    sent,
    confirmed: { ...confirmed, operationId: confirmed.operationId },
  };
}

function queueMessage(body: unknown, attempts = 1) {
  return {
    id: `recovery-${crypto.randomUUID()}`,
    timestamp: new Date(),
    attempts,
    body,
    ack: vi.fn(),
    retry: vi.fn(),
  } satisfies Message;
}

function messageBatch(messages: Message[]) {
  return {
    queue: "program-cue-operations",
    messages,
    ackAll: vi.fn(),
    retryAll: vi.fn(),
  } as unknown as MessageBatch & {
    ackAll: ReturnType<typeof vi.fn>;
    retryAll: ReturnType<typeof vi.fn>;
  };
}

function stubResend(messageId: string) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      calls.push(url);
      if (url !== "https://api.resend.com/emails")
        return new Response("unexpected request", { status: 500 });
      return Response.json({ id: messageId });
    }),
  );
  return calls;
}

async function age(operationId: string, seconds: number) {
  await env.DB.prepare(
    "UPDATE operation_jobs SET updated_at = unixepoch() - ? WHERE id = ?",
  )
    .bind(seconds, operationId)
    .run();
}

async function operationState(operationId: string) {
  return env.DB.prepare(
    `SELECT o.status AS operationStatus, o.last_error AS lastError,
            o.recovery_dispatch_count AS recoveryDispatches,
            c.status AS communicationStatus, d.status AS deliveryStatus
       FROM operation_jobs o
       JOIN communications c ON c.operation_id = o.id
       JOIN communication_deliveries d ON d.communication_id = c.id
      WHERE o.id = ?`,
  )
    .bind(operationId)
    .first();
}

describe("stalled-operation recovery", () => {
  it("waits longer than the longest scheduled provider retry", () => {
    expect(STALLED_OPERATION_SECONDS).toBeGreaterThan(
      PROVIDER_RETRY_MAX_DELAY_SECONDS,
    );
  });

  it("defers Queue work through a maintenance window and recovers it afterwards", async () => {
    const { testEnv, sent, confirmed } = await queuedCommunication("window");
    const providerCalls = stubResend("resend-after-maintenance");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const maintenanceEnv = {
      ...testEnv,
      MAINTENANCE_MODE: "true",
    } as unknown as CloudflareEnvironment;

    // Every delivery during the window is acknowledged untouched instead of
    // burning its retries into the dead-letter queue.
    for (
      let delivery = 1;
      delivery <= PROGRAM_CUE_QUEUE_MAX_ATTEMPTS + 1;
      delivery++
    ) {
      const message = queueMessage(sent[0], delivery);
      const batch = messageBatch([message]);
      await worker.queue(batch, maintenanceEnv);
      expect(batch.ackAll).toHaveBeenCalledOnce();
      expect(batch.retryAll).not.toHaveBeenCalled();
      expect(message.retry).not.toHaveBeenCalled();
    }
    expect(providerCalls).toEqual([]);
    expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
      subsystem: "maintenance",
      event: "queue-work-deferred",
      deferredMessages: 1,
    });
    await expect(operationState(confirmed.operationId)).resolves.toMatchObject({
      operationStatus: "queued",
      communicationStatus: "queued",
      deliveryStatus: "queued",
      recoveryDispatches: 0,
    });

    // A recently queued operation is not mistaken for a lost one.
    sent.length = 0;
    await recoverStalledOperations(testEnv);
    expect(sent).toEqual([]);

    // After the window the saved payload is re-dispatched once and delivered.
    await age(confirmed.operationId, STALLED_OPERATION_SECONDS + 1);
    await expect(recoverStalledOperations(testEnv)).resolves.toMatchObject({
      redispatched: 1,
      failed: 0,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      type: "communication.send",
      operationId: confirmed.operationId,
      communicationId: confirmed.communicationId,
    });
    const recovered = queueMessage(sent[0]);
    await handleProgramCueQueueMessage(recovered, testEnv);
    expect(recovered.ack).toHaveBeenCalledOnce();
    expect(providerCalls).toEqual(["https://api.resend.com/emails"]);
    await expect(operationState(confirmed.operationId)).resolves.toMatchObject({
      operationStatus: "completed",
      communicationStatus: "sent",
      deliveryStatus: "sent",
      recoveryDispatches: 1,
    });
  });

  it("acknowledges Queue work without processing it when runtime readiness fails", async () => {
    const { testEnv, sent, confirmed } = await queuedCommunication("readiness");
    const providerCalls = stubResend("must-not-send");
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const message = queueMessage(sent[0], PROGRAM_CUE_QUEUE_MAX_ATTEMPTS);
    const batch = messageBatch([message]);
    await worker.queue(batch, {
      ...testEnv,
      SOURCE_REVISION: undefined,
    } as unknown as CloudflareEnvironment);
    expect(batch.ackAll).toHaveBeenCalledOnce();
    expect(message.retry).not.toHaveBeenCalled();
    expect(providerCalls).toEqual([]);
    expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
      event: "queue-validation-failed",
      deferredMessages: 1,
    });
    await expect(operationState(confirmed.operationId)).resolves.toMatchObject({
      operationStatus: "queued",
    });
  });

  it("re-dispatches each stalled operation once across overlapping scheduler ticks", async () => {
    const { testEnv, sent, confirmed } = await queuedCommunication("overlap");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    sent.length = 0;
    await age(confirmed.operationId, STALLED_OPERATION_SECONDS + 1);
    await Promise.all([
      recoverStalledOperations(testEnv),
      recoverStalledOperations(testEnv),
      recoverStalledOperations(testEnv),
    ]);
    expect(
      sent.filter(
        (message) =>
          (message as { operationId?: string }).operationId ===
          confirmed.operationId,
      ),
    ).toHaveLength(1);
    await expect(operationState(confirmed.operationId)).resolves.toMatchObject({
      recoveryDispatches: 1,
    });
    // The next tick waits for another stall window instead of resending.
    await recoverStalledOperations(testEnv);
    expect(sent).toHaveLength(1);
  });

  it("recovers a running operation whose worker died with an expired lease", async () => {
    const { testEnv, sent, confirmed } = await queuedCommunication("lease");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const providerCalls = stubResend("resend-after-lease-expiry");
    sent.length = 0;
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE communications SET status = 'sending' WHERE id = ?",
      ).bind(confirmed.communicationId),
      env.DB.prepare(
        `UPDATE operation_jobs
            SET status = 'running', claim_token = 'dead-worker-claim',
                claim_expires_at = unixepoch() - ?, updated_at = unixepoch() - ?
          WHERE id = ?`,
      ).bind(
        EXPIRED_LEASE_GRACE_SECONDS + 1,
        EXPIRED_LEASE_GRACE_SECONDS + QUEUE_CLAIM_LEASE_SECONDS + 1,
        confirmed.operationId,
      ),
    ]);
    await expect(recoverStalledOperations(testEnv)).resolves.toMatchObject({
      redispatched: 1,
    });
    expect(sent).toHaveLength(1);
    await handleProgramCueQueueMessage(queueMessage(sent[0]), testEnv);
    expect(providerCalls).toHaveLength(1);
    await expect(operationState(confirmed.operationId)).resolves.toMatchObject({
      operationStatus: "completed",
      deliveryStatus: "sent",
    });
  });

  it("does not re-run work that stopped longer ago than the recovery window", async () => {
    const { testEnv, sent, confirmed } = await queuedCommunication("stale");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const providerCalls = stubResend("must-not-send-stale-work");
    sent.length = 0;
    // The worker died mid-send long enough ago that the provider's duplicate
    // protection can no longer be relied on.
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE communications SET status = 'sending' WHERE id = ?",
      ).bind(confirmed.communicationId),
      env.DB.prepare(
        `UPDATE communication_deliveries SET status = 'sending', attempt_count = 1
          WHERE communication_id = ?`,
      ).bind(confirmed.communicationId),
      env.DB.prepare(
        `UPDATE operation_jobs
            SET status = 'running', claim_token = 'dead-worker-claim',
                claim_expires_at = unixepoch() - ?, updated_at = unixepoch() - ?
          WHERE id = ?`,
      ).bind(
        OPERATION_RECOVERY_WINDOW_SECONDS,
        OPERATION_RECOVERY_WINDOW_SECONDS + 1,
        confirmed.operationId,
      ),
    ]);
    await expect(recoverStalledOperations(testEnv)).resolves.toMatchObject({
      redispatched: 0,
      failed: 1,
    });
    expect(sent).toEqual([]);
    expect(providerCalls).toEqual([]);
    await expect(operationState(confirmed.operationId)).resolves.toEqual({
      operationStatus: "failed",
      lastError: expect.stringContaining(
        "Check the provider's records before retrying.",
      ),
      recoveryDispatches: 0,
      communicationStatus: "failed",
      deliveryStatus: "failed",
    });
    await expect(
      env.DB.prepare(
        `SELECT status, error_code AS errorCode FROM operation_items
          WHERE operation_id = ?`,
      )
        .bind(confirmed.operationId)
        .first(),
    ).resolves.toEqual({
      status: "failed",
      errorCode: "OPERATION_RECOVERY_WINDOW_EXPIRED",
    });
  });

  it("measures the recovery window from the first attempt, not the latest activity", async () => {
    const { testEnv, sent, confirmed } = await queuedCommunication("anchor");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const providerCalls = stubResend("must-not-send-after-the-window");
    const [original] = sent;
    sent.length = 0;
    // First attempted 30 hours ago, then kept alive by recoveries: the last
    // activity is only eight hours old, but the delivery is still ambiguous.
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE communications SET status = 'sending' WHERE id = ?",
      ).bind(confirmed.communicationId),
      env.DB.prepare(
        `UPDATE communication_deliveries SET status = 'sending', attempt_count = 1
          WHERE communication_id = ?`,
      ).bind(confirmed.communicationId),
      env.DB.prepare(
        `UPDATE operation_jobs
            SET status = 'running', claim_token = 'dead-worker-claim',
                attempt_count = 1, recovery_dispatch_count = 2,
                first_attempt_at = unixepoch() - ?,
                claim_expires_at = unixepoch() - ?, updated_at = unixepoch() - ?
          WHERE id = ?`,
      ).bind(30 * 3_600, 8 * 3_600 - 60, 8 * 3_600, confirmed.operationId),
    ]);

    // A Queue message that arrives anyway never reaches the provider.
    await handleProgramCueQueueMessage(queueMessage(original), testEnv);
    expect(providerCalls).toEqual([]);
    await expect(
      env.DB.prepare(
        `SELECT status, failure_code AS failureCode FROM communication_deliveries
          WHERE communication_id = ?`,
      )
        .bind(confirmed.communicationId)
        .first(),
    ).resolves.toEqual({
      status: "failed",
      failureCode: "EmailRetryWindowExpiredError",
    });

    // Recovery does not re-dispatch it either.
    await env.DB.prepare(
      `UPDATE operation_jobs
          SET status = 'running', claim_token = 'dead-worker-claim',
              claim_expires_at = unixepoch() - ?, updated_at = unixepoch() - ?
        WHERE id = ?`,
    )
      .bind(8 * 3_600 - 60, 8 * 3_600, confirmed.operationId)
      .run();
    await expect(recoverStalledOperations(testEnv)).resolves.toMatchObject({
      redispatched: 0,
      failed: 1,
    });
    expect(sent).toEqual([]);

    // An operator's retry is the explicit decision that reopens the window.
    await new OperationService(testEnv).retry(viewer, confirmed.operationId);
    expect(sent).toHaveLength(1);
    await handleProgramCueQueueMessage(queueMessage(sent[0]), testEnv);
    expect(providerCalls).toHaveLength(1);
    await expect(operationState(confirmed.operationId)).resolves.toMatchObject({
      operationStatus: "completed",
      deliveryStatus: "sent",
    });
  });

  it("does not fail an operation an operator retried after recovery read it", async () => {
    const { testEnv, sent, confirmed } = await queuedCommunication("raced");
    const providerCalls = stubResend("resend-after-raced-retry");
    sent.length = 0;
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE communications SET status = 'sending' WHERE id = ?",
      ).bind(confirmed.communicationId),
      env.DB.prepare(
        `UPDATE communication_deliveries SET status = 'sending', attempt_count = 1
          WHERE communication_id = ?`,
      ).bind(confirmed.communicationId),
      env.DB.prepare(
        `UPDATE operation_jobs
            SET status = 'running', claim_token = 'dead-worker-claim',
                attempt_count = 1, first_attempt_at = unixepoch() - ?,
                claim_expires_at = unixepoch() - ?, updated_at = unixepoch() - ?
          WHERE id = ?`,
      ).bind(30 * 3_600, 3_600, 3_600, confirmed.operationId),
    ]);
    // The operator's retry lands between recovery's read of the expired
    // operation and its decision to fail it.
    const racedEnv = {
      ...testEnv,
      DB: {
        batch: (statements: D1PreparedStatement[]) => env.DB.batch(statements),
        prepare(sql: string) {
          const statement = env.DB.prepare(sql);
          if (!sql.includes("recovery_dispatch_count AS recoveryDispatchCount"))
            return statement;
          return {
            bind: (...values: unknown[]) => ({
              async all() {
                const stalled = await statement.bind(...values).all();
                await new OperationService(testEnv).retry(
                  viewer,
                  confirmed.operationId,
                );
                return stalled;
              },
            }),
          };
        },
      },
    } as unknown as typeof testEnv;

    await expect(recoverStalledOperations(racedEnv)).resolves.toEqual({
      redispatched: 0,
      failed: 0,
      dispatchFailed: 0,
    });
    await expect(operationState(confirmed.operationId)).resolves.toMatchObject({
      operationStatus: "queued",
      lastError: null,
    });
    expect(sent).toHaveLength(1);
    await handleProgramCueQueueMessage(queueMessage(sent[0]), testEnv);
    expect(providerCalls).toHaveLength(1);
    await expect(operationState(confirmed.operationId)).resolves.toMatchObject({
      operationStatus: "completed",
      deliveryStatus: "sent",
    });
  });

  it("fails an operation honestly once automatic recovery is exhausted", async () => {
    const { testEnv, sent, confirmed } = await queuedCommunication("exhausted");
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    sent.length = 0;
    await env.DB.prepare(
      `UPDATE operation_jobs
          SET recovery_dispatch_count = ?, updated_at = unixepoch() - ?
        WHERE id = ?`,
    )
      .bind(
        MAX_OPERATION_RECOVERY_DISPATCHES,
        STALLED_OPERATION_SECONDS + 1,
        confirmed.operationId,
      )
      .run();
    await expect(recoverStalledOperations(testEnv)).resolves.toMatchObject({
      redispatched: 0,
      failed: 1,
    });
    expect(sent).toEqual([]);
    await expect(operationState(confirmed.operationId)).resolves.toEqual({
      operationStatus: "failed",
      lastError: `Automatic recovery re-dispatched this operation ${MAX_OPERATION_RECOVERY_DISPATCHES} times without it finishing. Retry it once the cause is resolved.`,
      recoveryDispatches: MAX_OPERATION_RECOVERY_DISPATCHES,
      communicationStatus: "failed",
      deliveryStatus: "failed",
    });
    await expect(
      env.DB.prepare(
        `SELECT status, error_code AS errorCode FROM operation_items
          WHERE operation_id = ?`,
      )
        .bind(confirmed.operationId)
        .first(),
    ).resolves.toEqual({
      status: "failed",
      errorCode: "OPERATION_RECOVERY_EXHAUSTED",
    });
  });

  it("acknowledges a final lease-busy duplicate instead of dead-lettering it", async () => {
    const { testEnv, sent, confirmed } = await queuedCommunication("busy");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await env.DB.batch([
      env.DB.prepare(
        "UPDATE communications SET status = 'sending' WHERE id = ?",
      ).bind(confirmed.communicationId),
      env.DB.prepare(
        `UPDATE operation_jobs
            SET status = 'running', claim_token = 'active-claim',
                claim_expires_at = unixepoch() + ?, updated_at = unixepoch()
          WHERE id = ?`,
      ).bind(QUEUE_CLAIM_LEASE_SECONDS, confirmed.operationId),
    ]);
    const earlier = queueMessage(sent[0], 1);
    await handleProgramCueQueueMessage(earlier, testEnv);
    expect(earlier.retry).toHaveBeenCalledWith({
      delaySeconds: QUEUE_CLAIM_LEASE_SECONDS,
    });
    const final = queueMessage(sent[0], PROGRAM_CUE_QUEUE_MAX_ATTEMPTS);
    await handleProgramCueQueueMessage(final, testEnv);
    expect(final.retry).not.toHaveBeenCalled();
    expect(final.ack).toHaveBeenCalledOnce();
    await expect(
      env.DB.prepare(
        "SELECT status, claim_token AS claimToken FROM operation_jobs WHERE id = ?",
      )
        .bind(confirmed.operationId)
        .first(),
    ).resolves.toEqual({ status: "running", claimToken: "active-claim" });
  });
});

describe("scheduled work during maintenance", () => {
  function scheduledContext() {
    const tasks: Promise<unknown>[] = [];
    return {
      tasks,
      ctx: {
        waitUntil: (task: Promise<unknown>) => {
          tasks.push(task.catch((error: unknown) => error));
        },
        passThroughOnException: () => undefined,
      } as unknown as ExecutionContext,
    };
  }

  const maintenanceEnv = () =>
    ({
      ...(env as unknown as CloudflareEnvironment),
      MAINTENANCE_MODE: "true",
    }) as unknown as CloudflareEnvironment;

  it("reports a skipped daily backup instead of logging it as routine", async () => {
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const { tasks, ctx } = scheduledContext();
    await worker.scheduled(
      {
        cron: D1_BACKUP_CRON,
        scheduledTime: Date.now(),
      } as ScheduledController,
      maintenanceEnv(),
      ctx,
    );
    expect(tasks).toEqual([]);
    expect(JSON.parse(String(error.mock.calls[0]?.[0]))).toMatchObject({
      level: "error",
      subsystem: "maintenance",
      event: "d1-backup-skipped",
      trigger: D1_BACKUP_CRON,
    });
  });

  it("keeps the read-only backup monitor running so a missing backup is reported", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { tasks, ctx } = scheduledContext();
    await worker.scheduled(
      {
        cron: D1_BACKUP_MONITOR_CRON,
        scheduledTime: Date.now(),
      } as ScheduledController,
      maintenanceEnv(),
      ctx,
    );
    expect(tasks).toHaveLength(1);
    // The test runtime is not production, so the monitor itself refuses; the
    // point is that it ran rather than being suppressed.
    await expect(tasks[0]).resolves.toMatchObject({
      message: expect.stringContaining("production runtime"),
    });
  });

  it("still suppresses minute-by-minute D1 and provider work", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { tasks, ctx } = scheduledContext();
    await worker.scheduled(
      { cron: "* * * * *", scheduledTime: Date.now() } as ScheduledController,
      maintenanceEnv(),
      ctx,
    );
    expect(tasks).toEqual([]);
    expect(JSON.parse(String(info.mock.calls[0]?.[0]))).toMatchObject({
      event: "scheduled-task-suppressed",
    });
  });
});
