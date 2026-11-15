import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Viewer } from "~/platform/auth/authorize.server";
import { ensureDemoData } from "~/platform/demo/seed.server";
import { AiAssistantService } from "./ai-assistant-service.server";
import {
  AI_RUNS_PER_ORGANISATION_PER_24_HOURS,
  type AiOperationType,
  cancelAiOperationLease,
  reconcileInterruptedAiOperations,
  startAiOperationLease,
} from "./ai-operation-lease.server";

const organisationId = "org-future-events";
const eventId = "evt-foe-2025";
const personId = "person-demo-admin";

beforeEach(async () => {
  await ensureDemoData(env as unknown as CloudflareEnvironment);
});

describe("AI operation leases", () => {
  it("atomically fails and audits expired synchronous AI claims without retrying them", async () => {
    const expired = [
      [crypto.randomUUID(), "ai.assistant.run"],
      [crypto.randomUUID(), "ai.context.run"],
      [crypto.randomUUID(), "ai.proposal.revision"],
    ] as const;
    const activeId = crypto.randomUUID();
    const unrelatedId = crypto.randomUUID();
    for (const [operationId, type] of [
      ...expired,
      [activeId, "ai.context.run"],
      [unrelatedId, "webhook.deliver"],
    ] as const) {
      await env.DB.prepare(
        `INSERT INTO operation_jobs (
           id, organisation_id, event_id, requested_by_person_id, type,
           idempotency_key, correlation_id, status, payload_json,
           progress_total, progress_completed, progress_failed, attempt_count,
           cancellable, claim_token, claim_expires_at, started_at, created_at,
           updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 'running', '{}', 1, 0, 0, 1, 0,
                   ?, unixepoch() + ?, unixepoch(), unixepoch(), unixepoch())`,
      )
        .bind(
          operationId,
          organisationId,
          eventId,
          personId,
          type,
          `test-ai-operation:${operationId}`,
          operationId,
          `claim-${operationId}`,
          operationId === activeId ? 60 : -1,
        )
        .run();
    }

    await expect(
      reconcileInterruptedAiOperations(env as unknown as CloudflareEnvironment),
    ).resolves.toBe(3);
    await expect(
      reconcileInterruptedAiOperations(env as unknown as CloudflareEnvironment),
    ).resolves.toBe(0);

    for (const [operationId] of expired) {
      const operation = await env.DB.prepare(
        `SELECT status, progress_failed AS progressFailed,
                claim_token AS claimToken,
                claim_expires_at AS claimExpiresAt,
                json_extract(result_json, '$.errorType') AS errorType,
                json_extract(result_json, '$.retrySafe') AS retrySafe
           FROM operation_jobs WHERE id = ?`,
      )
        .bind(operationId)
        .first();
      expect(operation).toEqual({
        status: "failed",
        progressFailed: 1,
        claimToken: null,
        claimExpiresAt: null,
        errorType: "InterruptedAiOperation",
        retrySafe: 0,
      });
      expect(
        await env.DB.prepare(
          `SELECT COUNT(*) AS count FROM audit_events
            WHERE correlation_id = ? AND action = 'assistant.interrupted'
              AND entity_type = 'operation' AND entity_id = ?`,
        )
          .bind(operationId, operationId)
          .first(),
      ).toEqual({ count: 1 });
    }
    for (const operationId of [activeId, unrelatedId]) {
      expect(
        await env.DB.prepare(
          `SELECT status, claim_token AS claimToken
             FROM operation_jobs WHERE id = ?`,
        )
          .bind(operationId)
          .first(),
      ).toEqual({ status: "running", claimToken: `claim-${operationId}` });
    }
  });

  it("reconciles missing ownership fields only after the lease horizon", async () => {
    const abandoned = [
      { id: crypto.randomUUID(), claimToken: null },
      { id: crypto.randomUUID(), claimToken: crypto.randomUUID() },
    ];
    const recent = [
      { id: crypto.randomUUID(), claimToken: null },
      { id: crypto.randomUUID(), claimToken: crypto.randomUUID() },
    ];
    for (const operation of [...abandoned, ...recent]) {
      const ageSeconds = abandoned.includes(operation) ? 301 : 60;
      await env.DB.prepare(
        `INSERT INTO operation_jobs (
           id, organisation_id, event_id, requested_by_person_id, type,
           idempotency_key, correlation_id, status, payload_json,
           progress_total, progress_completed, progress_failed, attempt_count,
           cancellable, claim_token, claim_expires_at, started_at, created_at,
           updated_at
         ) VALUES (?, ?, ?, ?, 'ai.assistant.run', ?, ?, 'running', '{}',
                   1, 0, 0, 1, 0, ?, NULL, unixepoch() - ?,
                   unixepoch() - ?, unixepoch() - ?)`,
      )
        .bind(
          operation.id,
          organisationId,
          eventId,
          personId,
          `test-ai-operation:${operation.id}`,
          operation.id,
          operation.claimToken,
          ageSeconds,
          ageSeconds,
          ageSeconds,
        )
        .run();
    }

    await expect(
      reconcileInterruptedAiOperations(env as unknown as CloudflareEnvironment),
    ).resolves.toBe(2);

    for (const operation of abandoned) {
      expect(
        await env.DB.prepare(
          `SELECT status, claim_token AS claimToken,
                  claim_expires_at AS claimExpiresAt
             FROM operation_jobs WHERE id = ?`,
        )
          .bind(operation.id)
          .first(),
      ).toEqual({
        status: "failed",
        claimToken: null,
        claimExpiresAt: null,
      });
      expect(
        await env.DB.prepare(
          `SELECT COUNT(*) AS count FROM audit_events
            WHERE correlation_id = ? AND action = 'assistant.interrupted'`,
        )
          .bind(operation.id)
          .first(),
      ).toEqual({ count: 1 });
    }
    for (const operation of recent) {
      expect(
        await env.DB.prepare(
          `SELECT status, claim_token AS claimToken,
                  claim_expires_at AS claimExpiresAt
             FROM operation_jobs WHERE id = ?`,
        )
          .bind(operation.id)
          .first(),
      ).toEqual({
        status: "running",
        claimToken: operation.claimToken,
        claimExpiresAt: null,
      });
      expect(
        await env.DB.prepare(
          `SELECT COUNT(*) AS count FROM audit_events
            WHERE correlation_id = ? AND action = 'assistant.interrupted'`,
        )
          .bind(operation.id)
          .first(),
      ).toEqual({ count: 0 });
    }

    for (const operation of recent) {
      await env.DB.prepare(
        `UPDATE operation_jobs
            SET created_at = unixepoch() - 301
          WHERE id = ?`,
      )
        .bind(operation.id)
        .run();
    }
    await expect(
      reconcileInterruptedAiOperations(env as unknown as CloudflareEnvironment),
    ).resolves.toBe(2);
  });

  it("leaves an expired claim untouched when interruption evidence cannot commit", async () => {
    const operationId = crypto.randomUUID();
    await env.DB.prepare(
      `INSERT INTO operation_jobs (
         id, organisation_id, event_id, requested_by_person_id, type,
         idempotency_key, correlation_id, status, payload_json,
         progress_total, progress_completed, progress_failed, attempt_count,
         cancellable, claim_token, claim_expires_at, started_at, created_at,
         updated_at
       ) VALUES (?, ?, ?, ?, 'ai.context.run', ?, ?, 'running', '{}',
                 1, 0, 0, 1, 0, ?, unixepoch() - 1,
                 unixepoch(), unixepoch(), unixepoch())`,
    )
      .bind(
        operationId,
        organisationId,
        eventId,
        personId,
        `test-ai-operation:${operationId}`,
        operationId,
        `claim-${operationId}`,
      )
      .run();
    await env.DB.prepare(
      `CREATE TRIGGER reject_ai_interruption_audit
       BEFORE INSERT ON audit_events
       WHEN NEW.action = 'assistant.interrupted'
       BEGIN
         SELECT RAISE(ABORT, 'AI interruption audit rejected by test');
       END`,
    ).run();
    try {
      await expect(
        reconcileInterruptedAiOperations(
          env as unknown as CloudflareEnvironment,
        ),
      ).rejects.toThrow("AI interruption audit rejected by test");
    } finally {
      await env.DB.prepare("DROP TRIGGER reject_ai_interruption_audit").run();
    }

    expect(
      await env.DB.prepare(
        `SELECT status, claim_token AS claimToken,
                claim_expires_at IS NOT NULL AS hasClaimExpiry
           FROM operation_jobs WHERE id = ?`,
      )
        .bind(operationId)
        .first(),
    ).toEqual({
      status: "running",
      claimToken: `claim-${operationId}`,
      hasClaimExpiry: 1,
    });
    expect(
      await env.DB.prepare(
        `SELECT COUNT(*) AS count FROM audit_events
          WHERE correlation_id = ? AND action = 'assistant.interrupted'`,
      )
        .bind(operationId)
        .first(),
    ).toEqual({ count: 0 });
  });
});

describe("AI usage ceilings", () => {
  const owner: Viewer = {
    personId: "person-demo-owner",
    name: "Morgan Chen",
    email: "owner@example.com",
    role: "owner",
    organisationId,
    eventId,
    demo: true,
  };
  const providerConfiguration = {
    apiKey: "test-openai-key-with-more-than-twenty-characters",
    model: "gpt-5.6-terra",
  };
  const runtime = env as unknown as CloudflareEnvironment;

  function start(viewer: Viewer, type: AiOperationType) {
    const id = crypto.randomUUID();
    return startAiOperationLease(runtime, viewer, {
      id,
      type,
      payload: { runId: id },
      audit: {
        actorKind: "person",
        action: "assistant.requested",
        entityType: "assistant_run",
        entityId: id,
        correlationId: id,
        metadata: { operationId: id },
      },
    });
  }

  function cancel(viewer: Viewer, lease: Awaited<ReturnType<typeof start>>) {
    return cancelAiOperationLease(
      runtime,
      viewer,
      lease,
      { errorType: "TestCleanup", message: "Usage ceiling test cleanup." },
      {
        actorKind: "person",
        action: "assistant.cancelled",
        entityType: "assistant_run",
        entityId: lease.id,
        correlationId: lease.id,
        metadata: { operationId: lease.id },
      },
    );
  }

  beforeEach(async () => {
    await env.DB.prepare(
      `UPDATE operation_jobs
          SET status = 'cancelled', claim_token = NULL, claim_expires_at = NULL
        WHERE organisation_id = ? AND status = 'running'
          AND type IN ('ai.assistant.run', 'ai.context.run')`,
    )
      .bind(organisationId)
      .run();
  });

  it("allows one running provider-backed AI request per person", async () => {
    const running = await start(owner, "ai.assistant.run");
    const fetcher = vi.fn<typeof fetch>();
    const service = new AiAssistantService(runtime, {
      fetcher,
      providerConfiguration,
    });
    const limited = {
      name: "AiUsageLimitError",
      status: 429,
      message: expect.stringContaining(
        "You already have an AI request running",
      ),
    };
    await expect(
      service.ask(owner, "What is blocking event readiness?"),
    ).rejects.toMatchObject(limited);
    await expect(service.summarizeReadiness(owner)).rejects.toMatchObject(
      limited,
    );
    expect(fetcher).not.toHaveBeenCalled();
    expect(
      await env.DB.prepare(
        `SELECT COUNT(*) AS count FROM operation_jobs
          WHERE organisation_id = ? AND requested_by_person_id = ?
            AND status = 'running'`,
      )
        .bind(organisationId, owner.personId)
        .first(),
    ).toEqual({ count: 1 });

    const otherPerson = await start(
      { ...owner, personId, role: "administrator" },
      "ai.context.run",
    );
    const revision = await start(owner, "ai.proposal.revision");
    await cancel({ ...owner, personId, role: "administrator" }, otherPerson);
    await cancel(owner, revision);
    await cancel(owner, running);
    await cancel(owner, await start(owner, "ai.context.run"));
  });

  it("stops provider-backed AI requests at the organisation's rolling 24-hour ceiling", async () => {
    const prefix = `usage-ceiling-${crypto.randomUUID()}-`;
    const recent = await env.DB.prepare(
      `SELECT COUNT(*) AS count FROM operation_jobs
        WHERE organisation_id = ?
          AND type IN ('ai.assistant.run', 'ai.context.run')
          AND created_at > unixepoch() - 86400`,
    )
      .bind(organisationId)
      .first<{ count: number }>();
    const missing =
      AI_RUNS_PER_ORGANISATION_PER_24_HOURS - (recent?.count ?? 0);
    await env.DB.prepare(
      `WITH RECURSIVE sequence(value) AS (
         VALUES (1) UNION ALL SELECT value + 1 FROM sequence WHERE value < ?
       )
       INSERT INTO operation_jobs (
         id, organisation_id, event_id, requested_by_person_id, type,
         idempotency_key, correlation_id, status, payload_json,
         cancellable, completed_at, created_at, updated_at
       )
       SELECT ? || value, ?, ?, ?, 'ai.context.run', ? || value, ? || value,
              'completed', '{}', 0, unixepoch(), unixepoch(), unixepoch()
         FROM sequence`,
    )
      .bind(missing, prefix, organisationId, eventId, personId, prefix, prefix)
      .run();
    try {
      const fetcher = vi.fn<typeof fetch>();
      await expect(
        new AiAssistantService(runtime, { fetcher, providerConfiguration }).ask(
          owner,
          "What is blocking event readiness?",
        ),
      ).rejects.toMatchObject({
        name: "AiUsageLimitError",
        status: 429,
        message: `This organisation has reached its limit of ${AI_RUNS_PER_ORGANISATION_PER_24_HOURS} AI requests in the last 24 hours. Try again later.`,
      });
      expect(fetcher).not.toHaveBeenCalled();

      await env.DB.prepare(
        `UPDATE operation_jobs SET created_at = unixepoch() - 86401
          WHERE substr(id, 1, length(?)) = ?`,
      )
        .bind(prefix, prefix)
        .run();
      await cancel(owner, await start(owner, "ai.assistant.run"));
    } finally {
      await env.DB.prepare(
        "DELETE FROM operation_jobs WHERE substr(id, 1, length(?)) = ?",
      )
        .bind(prefix, prefix)
        .run();
    }
  });
});
