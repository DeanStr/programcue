import { createRequestHandler, RouterContextProvider } from "react-router";

import { reconcileInterruptedAiOperations } from "../app/modules/ai/ai-operation-lease.server";
import { runCommunicationAutomation } from "../app/modules/communications/communication-automation-service.server";
import { cleanupExpiredContentZipExports } from "../app/modules/content/content-archive-service.server";
import { requireRetiredEventBrandAssetCleanup } from "../app/modules/events/event-brand-asset-cleanup.server";
import {
  type CspNonces,
  cloudflareContext,
  cspNonceContext,
  requestCorrelationContext,
} from "../app/platform/cloudflare-context";
import {
  apiCorsHeaders,
  apiPreflightResponse,
  isVersionedApiPath,
} from "../app/platform/http/api-cors";
import {
  rejectCrossOriginBrowserMutation,
  rejectUnsupportedRequestMethod,
} from "../app/platform/http/mutation-origin.server";
import {
  applyPrivateWorkspaceCachePolicy,
  applyScheduleReviewPreviewHeaders,
  applySecurityHeaders,
} from "../app/platform/http/security-headers";
import {
  maintenanceResponse,
  requireMaintenanceMode,
} from "../app/platform/maintenance-mode.server";
import { requestCorrelationId } from "../app/platform/observability/request-correlation";
import {
  requireSourceRevision,
  sourceRevisionForLog,
} from "../app/platform/observability/source-revision.server";
import { recoverStalledOperations } from "../app/platform/operations/operation-recovery.server";
import { WebhookService } from "../app/platform/operations/webhook-service.server";
import { EventRealtimeService } from "../app/platform/realtime/event-realtime.server";
import {
  mayExposeInternalErrors,
  requireRuntimeMode,
} from "../app/platform/runtime-environment.server";
import { requireProductionRuntimeReadiness } from "../app/platform/runtime-readiness.server";
import {
  providerCredentialRotationActive,
  rewrapProviderCredentials,
} from "../app/platform/security/provider-credential-rewrap.server";
import { handleProgramCueQueueMessage } from "./communications-queue";
import {
  D1_BACKUP_CRON,
  D1_BACKUP_MONITOR_CRON,
  scheduleDailyD1Backup,
  verifyDailyD1Backup,
} from "./d1-backup-workflow";
import { processWithConcurrency } from "./queue/bounded-concurrency";

export { ProgramCueEventAgent } from "../app/modules/ai/program-cue-agent.server";
export { D1BackupWorkflow } from "./d1-backup-workflow";
export { EventChannel } from "./event-channel";

declare global {
  interface CloudflareEnvironment extends Env {
    DEFAULT_EVENT_ID?: string;
    EMAIL_PROVIDER?: "resend" | "mailpit";
    BETTER_AUTH_SECRET?: string;
    ANONYMOUS_ITINERARY_SECRET?: string;
    RESEND_API_KEY?: string;
    RESEND_WEBHOOK_SECRET?: string;
    MAILPIT_SEND_API_URL?: string;
    MAILPIT_SEND_API_USERNAME?: string;
    MAILPIT_SEND_API_PASSWORD?: string;
    CALENDAR_CREDENTIALS_KEY?: string;
    CALENDAR_CREDENTIALS_PREVIOUS_KEY?: string;
    GOOGLE_CALENDAR_CLIENT_ID?: string;
    GOOGLE_CALENDAR_CLIENT_SECRET?: string;
    MICROSOFT_CALENDAR_CLIENT_ID?: string;
    MICROSOFT_CALENDAR_CLIENT_SECRET?: string;
    GOOGLE_AUTH_CLIENT_ID?: string;
    GOOGLE_AUTH_CLIENT_SECRET?: string;
    MICROSOFT_AUTH_CLIENT_ID?: string;
    MICROSOFT_AUTH_CLIENT_SECRET?: string;
    INTEGRATION_CREDENTIALS_KEY?: string;
    INTEGRATION_CREDENTIALS_PREVIOUS_KEY?: string;
    WEBHOOK_CREDENTIALS_KEY?: string;
    WEBHOOK_CREDENTIALS_PREVIOUS_KEY?: string;
    TURNSTILE_SITE_KEY?: string;
    TURNSTILE_SECRET_KEY?: string;
    FILE_SCANNER_WEBHOOK_SECRET?: string;
    FILE_SCANNER_API_URL?: string;
    FILE_SCANNER_DISPATCH_SECRET?: string;
    RESOURCE_EMBED_PROVIDERS?: string;
    GOOGLE_MAPS_EMBED_API_KEY?: string;
    R2_ACCOUNT_ID?: string;
    R2_BUCKET_NAME?: string;
    R2_ACCESS_KEY_ID?: string;
    R2_SECRET_ACCESS_KEY?: string;
    D1_REST_API_TOKEN?: string;
    EVALUATION_FIXTURE_SECRET?: string;
    EVALUATION_ACCESS_CODE?: string;
    EVALUATION_SESSION_SECRET?: string;
    EVALUATION_RESEND_API_KEY?: string;
    EVALUATOR_ORGANIZER_EMAIL?: string;
    EVALUATOR_SPEAKER_EMAIL?: string;
    EVALUATOR_SECOND_SPEAKER_EMAIL?: string;
    EVALUATOR_REVIEWER_EMAIL?: string;
    EVALUATOR_SHOWCASE_SUBMITTER_EMAIL?: string;
    EVALUATOR_SHOWCASE_SPEAKER_EMAIL?: string;
  }
}

const requestHandler = createRequestHandler(
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE,
);

function secure(
  response: Response,
  request: Request,
  env: CloudflareEnvironment,
  cspNonce: CspNonces,
  appEnvironment: unknown = env.APP_ENV,
) {
  const headers = new Headers(response.headers);
  const pathname = new URL(request.url).pathname;
  applySecurityHeaders(
    headers,
    typeof appEnvironment === "string" ? appEnvironment : undefined,
    env.RESOURCE_EMBED_PROVIDERS,
    cspNonce,
  );
  applyPrivateWorkspaceCachePolicy(headers, pathname);
  applyScheduleReviewPreviewHeaders(headers, pathname);
  for (const [name, value] of apiCorsHeaders(request, env))
    headers.set(name, value);

  if (pathname.startsWith("/embed/")) {
    const ancestors = env.EMBED_FRAME_ANCESTORS;
    if (!ancestors)
      return new Response("EMBED_FRAME_ANCESTORS is required", {
        status: 503,
        headers,
      });
    if (/[\r\n;]/.test(ancestors))
      return new Response("Invalid EMBED_FRAME_ANCESTORS configuration", {
        status: 500,
        headers,
      });
    headers.set(
      "content-security-policy",
      String(headers.get("content-security-policy")).replace(
        "frame-ancestors 'self'",
        `frame-ancestors ${ancestors}`,
      ),
    );
  }

  if (response.status === 304) {
    // A 304 reuses the cached representation body and its inline-script
    // nonces. Replacing only its CSP would reject those cached scripts.
    headers.delete("content-security-policy");
  }

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
    webSocket: response.webSocket,
  });
}

function invalidRuntimeConfiguration(
  request: Request,
  env: CloudflareEnvironment,
  correlationId: string,
  cspNonce: CspNonces,
  error: unknown,
) {
  console.error(
    JSON.stringify({
      level: "error",
      correlationId,
      sourceRevision: sourceRevisionForLog(env),
      subsystem: "runtime-configuration",
      event: "validation-failed",
      errorName: error instanceof Error ? error.name : "UnknownError",
      message: "Worker runtime configuration validation failed.",
    }),
  );
  const pathname = new URL(request.url).pathname;
  const response = isVersionedApiPath(pathname)
    ? Response.json(
        {
          error: {
            code: "RUNTIME_CONFIGURATION_INVALID",
            message: "The service runtime configuration is invalid.",
          },
          correlationId,
        },
        { status: 503 },
      )
    : new Response("The service runtime configuration is invalid.", {
        status: 503,
      });
  return secure(response, request, env, cspNonce, "production");
}

function operationalIdentifier(value: unknown) {
  return typeof value === "string" &&
    value.length <= 128 &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)
    ? value
    : null;
}

export async function rejectUnsupportedQueueMessage(
  message: Message,
  env: CloudflareEnvironment,
) {
  const body = message.body as {
    operationId?: unknown;
    eventId?: unknown;
    organisationId?: unknown;
    idempotencyKey?: unknown;
    type?: unknown;
  } | null;
  const operationId = operationalIdentifier(body?.operationId);
  const eventId = operationalIdentifier(body?.eventId);
  const organisationId = operationalIdentifier(body?.organisationId);
  const idempotencyKey = operationalIdentifier(body?.idempotencyKey);
  const operationType = operationalIdentifier(body?.type);
  const reportedType = operationType ?? "invalid";
  const failure = `No queue consumer is registered for operation type ${reportedType}.`;

  if (
    operationId &&
    eventId &&
    organisationId &&
    operationType &&
    idempotencyKey
  ) {
    const auditEventId = crypto.randomUUID();
    const [audit, update] = await env.DB.batch([
      env.DB.prepare(
        `
        INSERT INTO audit_events (
          id, actor_kind, origin, metadata_version, organisation_id, event_id, action, entity_type, entity_id,
          metadata_json, created_at
        )
        SELECT ?, 'system', 'queue', 1, operation.organisation_id, operation.event_id,
               'operation.unsupported', 'operation', operation.id, ?, unixepoch()
          FROM operation_jobs operation
         WHERE operation.id = ? AND operation.event_id = ?
           AND operation.organisation_id = ? AND operation.type = ?
           AND operation.idempotency_key = ?
           AND operation.status IN (
             'queued','queue_failed','received','retrying','partially_failed'
           )
           AND operation.claim_token IS NULL
      `,
      ).bind(
        auditEventId,
        JSON.stringify({ type: operationType, failure }),
        operationId,
        eventId,
        organisationId,
        operationType,
        idempotencyKey,
      ),
      env.DB.prepare(
        `
      UPDATE operation_jobs
         SET status = 'failed', progress_total = MAX(progress_total, 1),
             progress_failed = MAX(progress_failed, 1),
             last_error = ?, completed_at = unixepoch(), updated_at = unixepoch()
       WHERE id = ? AND event_id = ? AND organisation_id = ?
         AND type = ? AND idempotency_key = ?
         AND status IN ('queued','queue_failed','received','retrying','partially_failed')
         AND claim_token IS NULL
         AND EXISTS (
           SELECT 1 FROM audit_events audit
            WHERE audit.id = ?
              AND audit.organisation_id = operation_jobs.organisation_id
              AND audit.event_id = operation_jobs.event_id
              AND audit.action = 'operation.unsupported'
              AND audit.entity_type = 'operation'
              AND audit.entity_id = operation_jobs.id
         )
    `,
      ).bind(
        failure,
        operationId,
        eventId,
        organisationId,
        operationType,
        idempotencyKey,
        auditEventId,
      ),
    ]);
    if ((update.meta.changes ?? 0) > 0) {
      if ((audit.meta.changes ?? 0) !== 1) {
        throw new Error(
          "The unsupported operation failure was not recorded in the audit log.",
        );
      }
      try {
        await new EventRealtimeService(env).recordChange(
          { organisationId, eventId },
          {
            entityType: "operation",
            entityId: operationId,
            changeType: "progress",
          },
        );
      } catch (error) {
        console.error(
          JSON.stringify({
            level: "error",
            sourceRevision: sourceRevisionForLog(env),
            subsystem: "queue-realtime",
            operationId,
            eventId,
            committed: true,
            errorName: error instanceof Error ? error.name : "UnknownError",
            message:
              "The unsupported operation was persisted, but its realtime invalidation failed.",
          }),
        );
      }
    } else {
      if ((audit.meta.changes ?? 0) !== 0) {
        throw new Error(
          "The unsupported operation audit was written without its terminal state.",
        );
      }
      console.warn(
        JSON.stringify({
          level: "warning",
          sourceRevision: sourceRevisionForLog(env),
          subsystem: "queue",
          event: "unsupported-operation-unmatched",
          operationId,
          eventId,
          message:
            "Discarded unsupported operation message that did not match an eligible durable operation.",
        }),
      );
    }
  } else {
    console.error(
      JSON.stringify({
        level: "error",
        sourceRevision: sourceRevisionForLog(env),
        subsystem: "queue",
        event: "malformed-message",
        message:
          "Discarded malformed operation message without complete durable identity fields.",
      }),
    );
  }
  message.ack();
}

export default {
  async fetch(request, env, ctx) {
    const correlationId = requestCorrelationId(request);
    // Email preview srcdoc contains its style nonce. It must never grant script execution.
    const cspNonce = {
      script: crypto.randomUUID().replaceAll("-", ""),
      style: crypto.randomUUID().replaceAll("-", ""),
    };
    let sourceRevision: string;
    try {
      requireRuntimeMode(env);
      sourceRevision = requireSourceRevision(env);
      requireProductionRuntimeReadiness(env);
      if (requireMaintenanceMode(env)) {
        return secure(
          maintenanceResponse(request, correlationId),
          request,
          env,
          cspNonce,
        );
      }
    } catch (error) {
      return invalidRuntimeConfiguration(
        request,
        env,
        correlationId,
        cspNonce,
        error,
      );
    }
    const rejectedMethod = rejectUnsupportedRequestMethod(request);
    if (rejectedMethod) return secure(rejectedMethod, request, env, cspNonce);
    const preflight = apiPreflightResponse(request, env, correlationId);
    if (preflight) return secure(preflight, request, env, cspNonce);
    const rejectedMutation = rejectCrossOriginBrowserMutation(request);
    if (rejectedMutation)
      return secure(rejectedMutation, request, env, cspNonce);

    try {
      const routerContext = new RouterContextProvider();
      routerContext.set(cloudflareContext, { env, ctx });
      routerContext.set(cspNonceContext, cspNonce);
      routerContext.set(requestCorrelationContext, correlationId);
      const response = await requestHandler(request, routerContext);
      if (response.status >= 500) {
        console.error(
          JSON.stringify({
            level: "error",
            subsystem: "request",
            event: "error-response",
            correlationId,
            sourceRevision,
            method: request.method,
            status: response.status,
            message: "The request completed with a server error response.",
          }),
        );
      }
      return secure(response, request, env, cspNonce);
    } catch (error) {
      const pathname = new URL(request.url).pathname;
      console.error(
        JSON.stringify({
          level: "error",
          subsystem: "request",
          event: "unhandled-exception",
          correlationId,
          sourceRevision,
          method: request.method,
          errorName: error instanceof Error ? error.name : "UnknownError",
          message: "The request failed with an unhandled exception.",
        }),
      );
      const message = mayExposeInternalErrors(env.APP_ENV)
        ? String(error)
        : "Unexpected server error";
      const response = isVersionedApiPath(pathname)
        ? Response.json(
            { error: { code: "INTERNAL_ERROR", message }, correlationId },
            { status: 500 },
          )
        : new Response(message, { status: 500 });
      return secure(response, request, env, cspNonce);
    }
  },

  async queue(batch, env) {
    // Every message is backed by a durable D1 operation. While the runtime
    // cannot process work, acknowledge without touching D1 instead of burning
    // retries into the dead-letter queue: stalled-operation recovery
    // re-dispatches the saved operations once the scheduler runs again, however
    // long the window lasts.
    let maintenance: boolean;
    try {
      requireRuntimeMode(env);
      requireSourceRevision(env);
      requireProductionRuntimeReadiness(env);
      maintenance = requireMaintenanceMode(env);
    } catch (error) {
      console.error(
        JSON.stringify({
          level: "error",
          sourceRevision: sourceRevisionForLog(env),
          subsystem: "runtime-configuration",
          event: "queue-validation-failed",
          errorName: error instanceof Error ? error.name : "UnknownError",
          deferredMessages: batch.messages.length,
          message:
            "Queue runtime configuration validation failed; messages were acknowledged unprocessed and their durable operations await recovery.",
        }),
      );
      batch.ackAll();
      return;
    }
    if (maintenance) {
      console.warn(
        JSON.stringify({
          level: "warning",
          sourceRevision: sourceRevisionForLog(env),
          subsystem: "maintenance",
          event: "queue-work-deferred",
          deferredMessages: batch.messages.length,
          message:
            "Queue work was acknowledged unprocessed during production maintenance; its durable operations await recovery.",
        }),
      );
      batch.ackAll();
      return;
    }
    await processWithConcurrency(batch.messages, 4, async (message) => {
      const body = message.body as { type?: unknown } | null;
      const operationType = operationalIdentifier(body?.type) ?? "invalid";
      const enqueuedAt = message.timestamp.getTime();
      console.info(
        JSON.stringify({
          level: "info",
          sourceRevision: sourceRevisionForLog(env),
          subsystem: "queue",
          event: "message-started",
          operationType,
          queueAgeMs: Math.max(0, Date.now() - enqueuedAt),
        }),
      );
      if (!(await handleProgramCueQueueMessage(message, env))) {
        await rejectUnsupportedQueueMessage(message, env);
      }
    });
  },

  scheduled(controller, env, ctx) {
    let sourceRevision: string;
    try {
      requireRuntimeMode(env);
      sourceRevision = requireSourceRevision(env);
      requireProductionRuntimeReadiness(env);
      // The backup monitor only reads private R2, so it keeps running and
      // reports a backup that maintenance prevented. Everything else touches
      // D1 or providers and stays quiet until maintenance ends.
      if (
        requireMaintenanceMode(env) &&
        controller.cron !== D1_BACKUP_MONITOR_CRON
      ) {
        const skippedBackup = controller.cron === D1_BACKUP_CRON;
        const log = JSON.stringify({
          level: skippedBackup ? "error" : "info",
          sourceRevision,
          subsystem: "maintenance",
          event: skippedBackup
            ? "d1-backup-skipped"
            : "scheduled-task-suppressed",
          trigger: controller.cron,
          message: skippedBackup
            ? "The daily D1 backup was not scheduled because production maintenance is active; the backup monitor will report it missing."
            : "Scheduled work was suppressed during production maintenance.",
        });
        if (skippedBackup) console.error(log);
        else console.info(log);
        return;
      }
    } catch (error) {
      console.error(
        JSON.stringify({
          level: "error",
          sourceRevision: sourceRevisionForLog(env),
          subsystem: "runtime-configuration",
          event: "scheduled-validation-failed",
          trigger: controller.cron,
          errorName: error instanceof Error ? error.name : "UnknownError",
          message: "Scheduled runtime configuration validation failed.",
        }),
      );
      throw error;
    }
    const observe = <T>(subsystem: string, task: Promise<T>) =>
      task.catch((error) => {
        console.error(
          JSON.stringify({
            level: "error",
            sourceRevision,
            subsystem,
            event: "scheduled-task-failed",
            trigger: controller.cron,
            errorName: error instanceof Error ? error.name : "UnknownError",
            message: "The scheduled task failed.",
          }),
        );
        throw error;
      });
    const rewrapCredentials = () =>
      observe(
        "provider-credential-rewrap",
        rewrapProviderCredentials(env),
      ).then((result) => {
        const rewrapped =
          result.calendar + result.integrations + result.webhooks;
        if (
          rewrapped === 0 &&
          result.remaining === 0 &&
          !providerCredentialRotationActive(env)
        ) {
          return;
        }
        console.info(
          JSON.stringify({
            level: "info",
            sourceRevision,
            subsystem: "provider-credential-rewrap",
            event: "scheduled-task-completed",
            trigger: controller.cron,
            rewrapped,
            remaining: result.remaining,
          }),
        );
      });
    if (controller.cron === "* * * * *") {
      if (providerCredentialRotationActive(env)) {
        ctx.waitUntil(rewrapCredentials());
      }
      ctx.waitUntil(
        observe(
          "outbound-webhook-dispatch",
          new WebhookService(env).dispatchPendingEvents(),
        ),
      );
      ctx.waitUntil(
        observe("stalled-operation-recovery", recoverStalledOperations(env)),
      );
      ctx.waitUntil(
        observe("communication-automation", runCommunicationAutomation(env)),
      );
      ctx.waitUntil(
        observe(
          "event-brand-asset-cleanup",
          requireRetiredEventBrandAssetCleanup(env),
        ),
      );
      ctx.waitUntil(
        observe(
          "content-zip-export-cleanup",
          cleanupExpiredContentZipExports(env),
        ),
      );
      ctx.waitUntil(
        observe(
          "interrupted-ai-operation-reconciliation",
          reconcileInterruptedAiOperations(env),
        ),
      );
      return;
    }
    if (controller.cron === D1_BACKUP_CRON) {
      ctx.waitUntil(
        observe(
          "d1-backup-scheduler",
          scheduleDailyD1Backup(env, controller.scheduledTime),
        ),
      );
      return;
    }
    if (controller.cron === D1_BACKUP_MONITOR_CRON) {
      ctx.waitUntil(
        observe(
          "d1-backup-monitor",
          verifyDailyD1Backup(env, controller.scheduledTime),
        ),
      );
      return;
    }
    console.error(
      JSON.stringify({
        level: "error",
        sourceRevision,
        subsystem: "scheduler",
        event: "unsupported-trigger",
        trigger: controller.cron,
        message: "The Worker received an unsupported scheduled trigger.",
      }),
    );
    throw new Error(`Unsupported scheduled trigger: ${controller.cron}`);
  },
} satisfies ExportedHandler<CloudflareEnvironment>;
