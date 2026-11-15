import { z } from "zod";
import { processFileScanDispatch } from "../app/modules/files/file-scan-dispatch.server";
import { sourceRevisionForLog } from "../app/platform/observability/source-revision.server";
import { failUnclaimedOperation } from "../app/platform/operations/operation-recovery.server";
import { processAcceleventsExport } from "./queue/accelevents-export-handler";
import { processCalendarSync } from "./queue/calendar-sync-handler";
import {
  errorDetails,
  QUEUE_CLAIM_LEASE_SECONDS,
  QueueClaimLeaseBusyError,
  QueueRetryNotDueError,
} from "./queue/claim-infrastructure";
import {
  COMMUNICATION_SEND_BATCH_SIZE,
  processCommunicationSend,
} from "./queue/communication-send";
import { processContentZipExport } from "./queue/content-zip-export-handler";
import {
  processDecisionNotification,
  processSubmissionNotification,
} from "./queue/notification-handlers";
import { processScheduleCalendarFanout } from "./queue/schedule-calendar-fanout-handler";
import { processWebhookDelivery } from "./queue/webhook-delivery-handler";

export {
  COMMUNICATION_SEND_BATCH_SIZE,
  processAcceleventsExport,
  processCalendarSync,
  processCommunicationSend,
  processDecisionNotification,
  processFileScanDispatch,
  processScheduleCalendarFanout,
  processSubmissionNotification,
  processWebhookDelivery,
  QUEUE_CLAIM_LEASE_SECONDS,
  QueueClaimLeaseBusyError,
};

const operationalIdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);

// Wrangler allows the initial delivery plus three retries before the DLQ.
// Keep pre-claim infrastructure failures recoverable until that last attempt,
// then record the outcome in D1 and acknowledge: the DLQ is never the
// terminal state of a durable operation.
export const PROGRAM_CUE_QUEUE_MAX_ATTEMPTS = 4;

const queueFailureIdentitySchema = z
  .object({
    type: z.enum([
      "communication.send",
      "calendar.sync",
      "decision.notification",
      "submission.notification",
      "schedule.calendar_fanout",
      "integration.accelevents.export",
      "webhook.deliver",
      "file.scan.dispatch",
      "content.zip.export",
    ]),
    operationId: operationalIdentifierSchema,
    eventId: operationalIdentifierSchema,
    organisationId: operationalIdentifierSchema,
  })
  .passthrough();

function queueProvider(input: unknown, env: CloudflareEnvironment): string {
  if (!input || typeof input !== "object") return "unknown";
  const candidate = input as { provider?: unknown; type?: unknown };
  switch (candidate.type) {
    case "communication.send":
    case "decision.notification":
    case "submission.notification":
      return env.EMAIL_PROVIDER === "resend" || env.EMAIL_PROVIDER === "mailpit"
        ? env.EMAIL_PROVIDER
        : "email-unconfigured";
    case "calendar.sync":
      return candidate.provider === "email_ics" ||
        candidate.provider === "google" ||
        candidate.provider === "microsoft"
        ? candidate.provider
        : "calendar-unconfigured";
    case "schedule.calendar_fanout":
      return "calendar";
    case "integration.accelevents.export":
      return "accelevents";
    case "webhook.deliver":
      return "webhook";
    case "file.scan.dispatch":
      return "file-scanner";
    case "content.zip.export":
      return "private-storage";
    default:
      return "unknown";
  }
}

async function finishUnclaimedQueueFailure(
  env: CloudflareEnvironment,
  input: unknown,
  queueMessageId: string,
  error: unknown,
  terminal: boolean,
) {
  const identity = queueFailureIdentitySchema.safeParse(input);
  if (!identity.success) return;
  const details = errorDetails(error);
  const failure = `${details.message} (Queue message ${queueMessageId})`.slice(
    0,
    2_000,
  );
  if (!terminal) {
    await env.DB.prepare(
      `UPDATE operation_jobs
          SET status = 'retrying', attempt_count = attempt_count + 1,
              last_error = ?, completed_at = NULL, claim_token = NULL,
              claim_expires_at = NULL, updated_at = unixepoch()
        WHERE id = ? AND event_id = ? AND organisation_id = ? AND type = ?
          AND status IN ('queued','queue_failed','received','retrying')
          AND claim_token IS NULL`,
    )
      .bind(
        failure,
        identity.data.operationId,
        identity.data.eventId,
        identity.data.organisationId,
        identity.data.type,
      )
      .run();
    return;
  }
  await failUnclaimedOperation(env, identity.data, {
    code: details.code,
    message: failure,
  });
}

export async function handleProgramCueQueueMessage(
  message: Message,
  env: CloudflareEnvironment,
) {
  const body = message.body as { type?: unknown } | null;
  if (
    body?.type !== "communication.send" &&
    body?.type !== "calendar.sync" &&
    body?.type !== "decision.notification" &&
    body?.type !== "submission.notification" &&
    body?.type !== "schedule.calendar_fanout" &&
    body?.type !== "integration.accelevents.export" &&
    body?.type !== "webhook.deliver" &&
    body?.type !== "file.scan.dispatch" &&
    body?.type !== "content.zip.export"
  )
    return false;
  try {
    if (body.type === "communication.send")
      await processCommunicationSend(body, env);
    else if (body.type === "calendar.sync")
      await processCalendarSync(body, env);
    else if (body.type === "decision.notification")
      await processDecisionNotification(body, env);
    else if (body.type === "submission.notification")
      await processSubmissionNotification(body, env);
    else if (body.type === "schedule.calendar_fanout")
      await processScheduleCalendarFanout(body, env);
    else if (body.type === "integration.accelevents.export")
      await processAcceleventsExport(body, env);
    else if (body.type === "webhook.deliver")
      await processWebhookDelivery(body, env);
    else if (body.type === "file.scan.dispatch")
      await processFileScanDispatch(body, env);
    else await processContentZipExport(body, env);
    message.ack();
  } catch (error) {
    const identity = queueFailureIdentitySchema.safeParse(body);
    const leaseBusy = error instanceof QueueClaimLeaseBusyError;
    const retryNotDue = error instanceof QueueRetryNotDueError;
    const failureLog = JSON.stringify({
      level: leaseBusy || retryNotDue ? "warning" : "error",
      sourceRevision: sourceRevisionForLog(env),
      subsystem: "operations-queue",
      event: leaseBusy
        ? "claim-busy"
        : retryNotDue
          ? "retry-not-due"
          : "handler-failed",
      type: body.type,
      ...(identity.success
        ? {
            operationId: identity.data.operationId,
            eventId: identity.data.eventId,
          }
        : {}),
      provider: queueProvider(body, env),
      errorName: error instanceof Error ? error.name : "UnknownError",
      message: leaseBusy
        ? "The Queue operation is already held by an active claim and will retry."
        : retryNotDue
          ? "The Queue operation's provider retry is not due yet and will wait."
          : "The Queue operation handler failed.",
    });
    if (leaseBusy || retryNotDue) console.warn(failureLog);
    else console.error(failureLog);
    const finalAttempt = message.attempts >= PROGRAM_CUE_QUEUE_MAX_ATTEMPTS;
    if (
      error instanceof QueueClaimLeaseBusyError ||
      error instanceof QueueRetryNotDueError
    ) {
      // The active holder finishes the work, the delayed retry message arrives
      // when the backoff ends, or stalled-operation recovery re-dispatches the
      // operation. A final duplicate is acknowledged, not dead-lettered.
      if (finalAttempt) message.ack();
      else message.retry({ delaySeconds: error.retryAfterSeconds });
    } else {
      try {
        await finishUnclaimedQueueFailure(
          env,
          body,
          message.id,
          error,
          finalAttempt,
        );
        if (finalAttempt) {
          message.ack();
          return true;
        }
      } catch (failureError) {
        console.error(
          JSON.stringify({
            level: "error",
            sourceRevision: sourceRevisionForLog(env),
            subsystem: "operations-queue",
            event: "failure-persistence-failed",
            type: body.type,
            ...(identity.success
              ? {
                  operationId: identity.data.operationId,
                  eventId: identity.data.eventId,
                }
              : {}),
            provider: queueProvider(body, env),
            errorName:
              failureError instanceof Error
                ? failureError.name
                : "UnknownError",
            message: "The Queue failure could not be persisted.",
          }),
        );
      }
      message.retry();
    }
  }
  return true;
}
