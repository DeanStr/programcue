import { sourceRevisionForLog } from "../../app/platform/observability/source-revision.server";
import { OPERATION_RECOVERY_WINDOW_SECONDS } from "../../app/platform/operations/operation-recovery.server";
import { EventRealtimeService } from "../../app/platform/realtime/event-realtime.server";

export const QUEUE_CLAIM_LEASE_SECONDS = 60;

export class QueueClaimLeaseBusyError extends Error {
  readonly retryAfterSeconds = QUEUE_CLAIM_LEASE_SECONDS;

  constructor() {
    super(
      "This operation is already being processed under an active Queue claim lease.",
    );
    this.name = "QueueClaimLeaseBusyError";
  }
}

/**
 * An email is not sent automatically this long after its operation's first
 * attempt. An earlier attempt may have reached the provider without its
 * outcome being recorded, and the provider's idempotency key absorbs a repeat
 * only for a limited time. An operator retry starts a new window.
 */
export class EmailRetryWindowExpiredError extends Error {
  constructor() {
    super(
      `This email's operation was first attempted more than ${OPERATION_RECOVERY_WINDOW_SECONDS / 3_600} hours ago, so the email was not sent again automatically: the provider may already have accepted it, and its duplicate protection may have lapsed. Check the provider's records before retrying.`,
    );
    this.name = "EmailRetryWindowExpiredError";
  }
}

/** Call with the claimed operation's `first_attempt_at` before an email send. */
export function assertEmailRetryWindowOpen(firstAttemptAt: number | null) {
  if (firstAttemptAt === null)
    throw new Error(
      "The claimed operation has no recorded first attempt, so its email retry window cannot be checked.",
    );
  if (
    firstAttemptAt <=
    Math.floor(Date.now() / 1_000) - OPERATION_RECOVERY_WINDOW_SECONDS
  )
    throw new EmailRetryWindowExpiredError();
}

/**
 * A provider retry is recorded but its backoff has not elapsed. The message
 * waits for the due time instead of calling the provider early.
 */
export class QueueRetryNotDueError extends Error {
  readonly retryAfterSeconds: number;

  constructor(dueInSeconds: number) {
    super("This operation's next provider attempt is not due yet.");
    this.name = "QueueRetryNotDueError";
    this.retryAfterSeconds = Math.max(1, Math.ceil(dueInSeconds));
  }
}

export class QueueClaimLeaseLostError extends Error {
  constructor() {
    super(
      "The Queue claim lease changed before the provider result could be recorded.",
    );
    this.name = "QueueClaimLeaseLostError";
  }
}

export type OperationClaimState = {
  status: string;
  claimToken: string | null;
  claimExpiresAt: number | null;
  nextAttemptAt: number | null;
};

/**
 * Throws when a duplicate or early message reaches an operation that a
 * provider retry released with a due time still in the future.
 */
export function assertOperationRetryDue(claim: OperationClaimState | null) {
  if (!claim || claim.nextAttemptAt === null) return;
  if (
    !["queued", "received", "retrying", "queue_failed"].includes(claim.status)
  )
    return;
  const dueInSeconds = claim.nextAttemptAt - Math.floor(Date.now() / 1_000);
  if (dueInSeconds > 0) throw new QueueRetryNotDueError(dueInSeconds);
}

export async function loadOperationClaim(
  env: CloudflareEnvironment,
  operationId: string,
  eventId: string,
) {
  return env.DB.prepare(
    `
    SELECT status, claim_token AS claimToken, claim_expires_at AS claimExpiresAt,
           next_attempt_at AS nextAttemptAt
      FROM operation_jobs WHERE id = ? AND event_id = ?
  `,
  )
    .bind(operationId, eventId)
    .first<OperationClaimState>();
}

export async function renewOperationClaim(
  env: CloudflareEnvironment,
  scope: { organisationId: string; eventId: string },
  operationId: string,
  claimToken: string,
) {
  const renewed = await env.DB.prepare(
    `
    UPDATE operation_jobs
       SET claim_expires_at = unixepoch() + ?, updated_at = unixepoch()
     WHERE id = ? AND event_id = ? AND organisation_id = ?
       AND status = 'running' AND claim_token = ?
  `,
  )
    .bind(
      QUEUE_CLAIM_LEASE_SECONDS,
      operationId,
      scope.eventId,
      scope.organisationId,
      claimToken,
    )
    .run();
  if ((renewed.meta.changes ?? 0) !== 1) throw new QueueClaimLeaseLostError();
}

export async function assertOperationClaim(
  env: CloudflareEnvironment,
  operationId: string,
  eventId: string,
  claimToken: string,
) {
  const claim = await loadOperationClaim(env, operationId, eventId);
  if (claim?.status !== "running" || claim.claimToken !== claimToken) {
    throw new QueueClaimLeaseLostError();
  }
}

export function errorDetails(error: unknown) {
  return {
    code:
      error instanceof Error
        ? error.name.slice(0, 120)
        : "UNKNOWN_PROVIDER_ERROR",
    message: (error instanceof Error ? error.message : String(error)).slice(
      0,
      2_000,
    ),
  };
}

/**
 * Sends the delayed Queue message for a provider retry that is already
 * committed as a queued operation. A send failure is logged rather than
 * thrown: the durable operation stays queued and stalled-operation recovery
 * re-dispatches it, so the provider attempt is never reported as successful.
 */
export async function dispatchProviderRetry(
  env: CloudflareEnvironment,
  message: { type: string; operationId: string; eventId: string },
  delaySeconds: number,
) {
  try {
    if (!env.OPERATIONS_QUEUE)
      throw new Error("Required OPERATIONS_QUEUE binding is unavailable.");
    await env.OPERATIONS_QUEUE.send(message, { delaySeconds });
  } catch (error) {
    console.error(
      JSON.stringify({
        level: "error",
        sourceRevision: sourceRevisionForLog(env),
        subsystem: "operations-queue",
        event: "provider-retry-dispatch-failed",
        type: message.type,
        operationId: message.operationId,
        eventId: message.eventId,
        errorName: error instanceof Error ? error.name : "UnknownError",
        message:
          "The provider retry is recorded, but its delayed Queue message was not sent; stalled-operation recovery will re-dispatch it.",
      }),
    );
  }
}

export function returnedChangeSequence(
  result: { results?: unknown[] } | undefined,
) {
  const row = result?.results?.[0] as { sequence?: unknown } | undefined;
  return typeof row?.sequence === "number" && Number.isSafeInteger(row.sequence)
    ? row.sequence
    : null;
}

/**
 * Provider and D1 results are already committed at this boundary. A realtime
 * failure is recorded as an operation warning and logged, while authoritative
 * cursor polling remains available; it must never turn a successful provider
 * call into another delivery attempt.
 */
export async function notifyRealtimeAfterCommit(
  env: CloudflareEnvironment,
  scope: { organisationId: string; eventId: string },
  sequence: number | null,
  operationId: string,
) {
  let warningKind: "missing-sequence" | "delivery-failed" | null =
    sequence === null ? "missing-sequence" : null;
  let warning: string | null =
    sequence === null
      ? "The committed event change did not return a sequence."
      : null;
  if (sequence !== null) {
    try {
      await new EventRealtimeService(env).notifyCommittedChange(
        scope,
        sequence,
      );
    } catch (error) {
      warningKind = "delivery-failed";
      warning = `Realtime invalidation failed after commit: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
  if (!warning) return;
  const message = warning.slice(0, 2_000);
  try {
    await env.DB.prepare(
      `UPDATE operation_jobs
      SET result_json = json_set(COALESCE(result_json, '{}'), '$.realtimeWarning', ?), updated_at = unixepoch()
      WHERE id = ? AND event_id = ?`,
    )
      .bind(message, operationId, scope.eventId)
      .run();
  } catch (error) {
    console.error(
      JSON.stringify({
        level: "error",
        sourceRevision: sourceRevisionForLog(env),
        subsystem: "realtime-invalidation",
        event: "warning-persistence-failed",
        operationId,
        eventId: scope.eventId,
        errorName: error instanceof Error ? error.name : "UnknownError",
        message: "The committed realtime warning could not be persisted.",
      }),
    );
  }
  console.warn(
    JSON.stringify({
      level: "warning",
      sourceRevision: sourceRevisionForLog(env),
      subsystem: "realtime-invalidation",
      event: "delivery-degraded",
      operationId,
      eventId: scope.eventId,
      changeSequence: sequence,
      warningKind,
      message: "Realtime invalidation was degraded after commit.",
    }),
  );
}
