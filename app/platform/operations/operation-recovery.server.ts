import { sourceRevisionForLog } from "~/platform/observability/source-revision.server";
import {
  genericRetryableOperationTypesSql,
  parseRetryQueueMessage,
} from "./operation-service-support.server";
import { PROVIDER_RETRY_MAX_DELAY_SECONDS } from "./provider-retry";

/**
 * A queued or retrying operation untouched for this long has lost its Queue
 * message (a crash between commit and send, a maintenance window or a
 * dead-lettered delivery). It exceeds the longest delayed provider retry so a
 * scheduled retry is not duplicated.
 */
export const STALLED_OPERATION_SECONDS = PROVIDER_RETRY_MAX_DELAY_SECONDS + 300;
/** A running operation is recovered once its claim lease is this long expired. */
export const EXPIRED_LEASE_GRACE_SECONDS = 60;
/** Automatic re-dispatches before the operation is failed with the reason. */
export const MAX_OPERATION_RECOVERY_DISPATCHES = 5;
/**
 * Automatic work on an operation is limited to this long after its first
 * attempt (`operation_jobs.first_attempt_at`, which recovery and retries never
 * move), or after its last change if no worker ever claimed it. A provider
 * call may have been accepted just before its worker died, and provider
 * duplicate protection is time-limited (Resend honours an idempotency key for
 * 24 hours), so later automatic work could repeat an email. Recovery fails
 * older operations with that reason, and Queue consumers refuse to send an
 * email past the window; both wait for an operator's decision.
 */
export const OPERATION_RECOVERY_WINDOW_SECONDS = 12 * 60 * 60;

const RECOVERY_BATCH_LIMIT = 25;

export type OperationFailureIdentity = {
  type: string;
  operationId: string;
  eventId: string;
  organisationId: string;
};

/** The operation state a recovery decision was made from. */
export type OperationSnapshot = {
  status: string;
  updatedAt: number;
  firstAttemptAt: number | null;
  recoveryDispatchCount: number;
};

/**
 * Records a terminal failure for an operation that no worker holds: it is
 * waiting for a Queue message, or its claim lease has expired. An active
 * claim is never overridden. Pending communication deliveries of the
 * operation fail with the same reason. With `decidedFrom`, the failure is
 * recorded only if the operation is still in that state, so a decision made
 * from an earlier read never overrides an operator retry or a worker's
 * progress since. Returns whether the operation changed.
 */
export async function failUnclaimedOperation(
  env: CloudflareEnvironment,
  identity: OperationFailureIdentity,
  failure: { code: string; message: string },
  decidedFrom?: OperationSnapshot,
) {
  const lastError = failure.message.slice(0, 2_000);
  const [operation] = await env.DB.batch([
    env.DB.prepare(
      `UPDATE operation_jobs
      SET status = 'failed',
          progress_failed = MIN(
            MAX(progress_total, 1),
            progress_failed + MAX(progress_total, 1) - progress_completed
          ),
          progress_completed = MAX(progress_total, 1),
          progress_total = MAX(progress_total, 1),
          last_error = ?, completed_at = unixepoch(), claim_token = NULL,
          claim_expires_at = NULL, next_attempt_at = NULL, updated_at = unixepoch()
      WHERE id = ? AND event_id = ? AND organisation_id = ? AND type = ?
        AND (
          (status IN ('queued','queue_failed','received','retrying')
            AND claim_token IS NULL)
          OR (status = 'running' AND COALESCE(claim_expires_at, 0) <= unixepoch())
        )${
          decidedFrom
            ? `
        AND status = ? AND updated_at = ? AND first_attempt_at IS ?
        AND recovery_dispatch_count = ?`
            : ""
        }`,
    ).bind(
      lastError,
      identity.operationId,
      identity.eventId,
      identity.organisationId,
      identity.type,
      ...(decidedFrom
        ? [
            decidedFrom.status,
            decidedFrom.updatedAt,
            decidedFrom.firstAttemptAt,
            decidedFrom.recoveryDispatchCount,
          ]
        : []),
    ),
    env.DB.prepare(
      `UPDATE communication_deliveries
      SET status = 'failed', failure_code = ?, failure_message = ?, next_attempt_at = NULL,
          updated_at = unixepoch()
      WHERE event_id = ? AND status IN ('queued','sending','failed')
        AND EXISTS (
          SELECT 1 FROM communications c
          JOIN operation_jobs failed_operation ON failed_operation.id = c.operation_id
           WHERE c.id = communication_deliveries.communication_id
             AND c.operation_id = ? AND c.event_id = ?
             AND failed_operation.organisation_id = ?
             AND failed_operation.type = ? AND failed_operation.status = 'failed'
             AND failed_operation.last_error = ?
        )`,
    ).bind(
      failure.code,
      failure.message,
      identity.eventId,
      identity.operationId,
      identity.eventId,
      identity.organisationId,
      identity.type,
      lastError,
    ),
    env.DB.prepare(
      `UPDATE communications
      SET status = 'failed', updated_at = unixepoch()
      WHERE operation_id = ? AND event_id = ? AND status IN ('queued','sending','failed')
        AND EXISTS (
          SELECT 1 FROM operation_jobs failed_operation
           WHERE failed_operation.id = communications.operation_id
             AND failed_operation.organisation_id = ?
             AND failed_operation.type = ? AND failed_operation.status = 'failed'
             AND failed_operation.last_error = ?
        )`,
    ).bind(
      identity.operationId,
      identity.eventId,
      identity.organisationId,
      identity.type,
      lastError,
    ),
    env.DB.prepare(
      `UPDATE operation_items
      SET status = 'failed', error_code = ?, error_message = ?, completed_at = unixepoch(),
          updated_at = unixepoch()
      WHERE operation_id = ? AND status IN ('pending','running','failed')
        AND EXISTS (
          SELECT 1 FROM operation_jobs failed_operation
           WHERE failed_operation.id = operation_items.operation_id
             AND failed_operation.event_id = ? AND failed_operation.organisation_id = ?
             AND failed_operation.type = ? AND failed_operation.status = 'failed'
             AND failed_operation.last_error = ?
        )`,
    ).bind(
      failure.code,
      failure.message,
      identity.operationId,
      identity.eventId,
      identity.organisationId,
      identity.type,
      lastError,
    ),
  ]);
  return (operation?.meta.changes ?? 0) === 1;
}

type StalledOperation = {
  id: string;
  organisationId: string;
  eventId: string;
  type: string;
  status: string;
  payloadJson: string;
  updatedAt: number;
  firstAttemptAt: number | null;
  recoveryDispatchCount: number;
};

function savedQueueMessage(operation: StalledOperation) {
  try {
    return parseRetryQueueMessage(operation.payloadJson, operation, operation);
  } catch {
    return null;
  }
}

/**
 * Re-dispatches durable Queue work that is recorded but not progressing:
 * queued or retrying operations untouched for STALLED_OPERATION_SECONDS, and
 * running operations whose claim lease expired. The saved operation payload is
 * the original Queue message, so a duplicate is absorbed by the consumers'
 * claim guards. Each re-dispatch is claimed by compare-and-set first, so
 * overlapping scheduler ticks send at most one message per operation. After
 * MAX_OPERATION_RECOVERY_DISPATCHES the operation fails with that reason, and
 * work first attempted more than OPERATION_RECOVERY_WINDOW_SECONDS ago is
 * failed for an operator to reconcile instead of being re-run.
 *
 * Never-dispatched outbound webhooks stay with WebhookService's outbox, which
 * dispatches them without waiting for this threshold.
 */
export async function recoverStalledOperations(
  env: CloudflareEnvironment,
  now = Math.floor(Date.now() / 1_000),
  limit = RECOVERY_BATCH_LIMIT,
) {
  const queue = env.OPERATIONS_QUEUE;
  if (!queue)
    throw new Error(
      "Required OPERATIONS_QUEUE binding is unavailable; stalled operations cannot be recovered.",
    );
  const stalled = await env.DB.prepare(
    `SELECT id, organisation_id AS organisationId, event_id AS eventId, type,
            status, payload_json AS payloadJson, updated_at AS updatedAt,
            first_attempt_at AS firstAttemptAt,
            recovery_dispatch_count AS recoveryDispatchCount
       FROM operation_jobs
      WHERE type IN (${genericRetryableOperationTypesSql})
        AND organisation_id IS NOT NULL AND event_id IS NOT NULL
        AND (
          (
            status IN ('queued','retrying') AND claim_token IS NULL
            AND updated_at <= ?
            AND NOT (type = 'webhook.deliver' AND dispatched_at IS NULL)
          )
          OR (
            status = 'running' AND claim_expires_at IS NOT NULL
            AND claim_expires_at <= ? AND updated_at <= ?
          )
        )
      ORDER BY updated_at, id
      LIMIT ?`,
  )
    .bind(
      now - STALLED_OPERATION_SECONDS,
      now - EXPIRED_LEASE_GRACE_SECONDS,
      now - EXPIRED_LEASE_GRACE_SECONDS,
      Math.max(1, Math.min(100, Math.trunc(limit))),
    )
    .all<StalledOperation>();
  let redispatched = 0;
  let failed = 0;
  let dispatchFailed = 0;
  for (const operation of stalled.results) {
    const identity = {
      type: operation.type,
      operationId: operation.id,
      eventId: operation.eventId,
      organisationId: operation.organisationId,
    };
    const message = savedQueueMessage(operation);
    const outsideRecoveryWindow =
      (operation.firstAttemptAt ?? operation.updatedAt) <
      now - OPERATION_RECOVERY_WINDOW_SECONDS;
    if (
      !message ||
      outsideRecoveryWindow ||
      operation.recoveryDispatchCount >= MAX_OPERATION_RECOVERY_DISPATCHES
    ) {
      const recorded = await failUnclaimedOperation(
        env,
        identity,
        !message
          ? {
              code: "OPERATION_RECOVERY_EXHAUSTED",
              message:
                "The operation stopped progressing and its saved Queue payload is invalid, so it cannot be re-dispatched.",
            }
          : outsideRecoveryWindow
            ? {
                code: "OPERATION_RECOVERY_WINDOW_EXPIRED",
                message: `This operation stopped progressing more than ${OPERATION_RECOVERY_WINDOW_SECONDS / 3_600} hours after its first attempt, so automatic recovery did not re-run it: a provider may already have accepted work that was in flight, and its duplicate protection may have lapsed. Check the provider's records before retrying.`,
              }
            : {
                code: "OPERATION_RECOVERY_EXHAUSTED",
                message: `Automatic recovery re-dispatched this operation ${operation.recoveryDispatchCount} times without it finishing. Retry it once the cause is resolved.`,
              },
        operation,
      );
      if (recorded) {
        failed += 1;
        console.error(
          JSON.stringify({
            level: "error",
            sourceRevision: sourceRevisionForLog(env),
            subsystem: "operation-recovery",
            event: "stalled-operation-failed",
            type: operation.type,
            operationId: operation.id,
            eventId: operation.eventId,
            recoveryDispatches: operation.recoveryDispatchCount,
            outsideRecoveryWindow,
            message: outsideRecoveryWindow
              ? "A stalled operation is too old for automatic recovery and awaits an operator."
              : "A stalled operation exhausted automatic recovery.",
          }),
        );
      }
      continue;
    }
    const claimed = await env.DB.prepare(
      `UPDATE operation_jobs
          SET recovery_dispatch_count = recovery_dispatch_count + 1,
              dispatched_at = COALESCE(dispatched_at, unixepoch()),
              updated_at = unixepoch()
        WHERE id = ? AND event_id = ? AND status = ? AND updated_at = ?
          AND recovery_dispatch_count = ?`,
    )
      .bind(
        operation.id,
        operation.eventId,
        operation.status,
        operation.updatedAt,
        operation.recoveryDispatchCount,
      )
      .run();
    // Another scheduler tick or a consumer changed the operation first.
    if ((claimed.meta.changes ?? 0) !== 1) continue;
    try {
      await queue.send(message);
      redispatched += 1;
      console.warn(
        JSON.stringify({
          level: "warning",
          sourceRevision: sourceRevisionForLog(env),
          subsystem: "operation-recovery",
          event: "stalled-operation-redispatched",
          type: operation.type,
          operationId: operation.id,
          eventId: operation.eventId,
          status: operation.status,
          recoveryDispatch: operation.recoveryDispatchCount + 1,
          message: "A stalled operation was re-dispatched to the Queue.",
        }),
      );
    } catch (error) {
      dispatchFailed += 1;
      console.error(
        JSON.stringify({
          level: "error",
          sourceRevision: sourceRevisionForLog(env),
          subsystem: "operation-recovery",
          event: "stalled-operation-dispatch-failed",
          type: operation.type,
          operationId: operation.id,
          eventId: operation.eventId,
          errorName: error instanceof Error ? error.name : "UnknownError",
          message:
            "A stalled operation could not be re-dispatched; the next recovery window retries it.",
        }),
      );
    }
  }
  return { redispatched, failed, dispatchFailed };
}
