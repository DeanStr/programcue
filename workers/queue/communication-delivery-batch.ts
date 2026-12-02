import { z } from "zod";
import { sha256Hex } from "~/platform/security/sha256";
import { templateContentSchema } from "../../app/modules/communications/communication-schema";
import { formatMailbox } from "../../app/modules/communications/email-deliverability";
import {
  type EmailProvider,
  type SendEmailResult,
  TRACKED_DELIVERY_EMAIL_TAG,
} from "../../app/modules/communications/email-provider";
import { renderProgramCueEmail } from "../../app/modules/communications/email-templates/render-email.server";
import {
  formatEventDateMarkers,
  renderMergeTemplate,
} from "../../app/modules/communications/merge-template";
import {
  RESEND_IDEMPOTENCY_CONFLICT_CODE,
  ResendDeliveryError,
} from "../../app/modules/communications/resend.server";
import { createCommunicationUnsubscribeUrl } from "../../app/modules/communications/unsubscribe.server";
import { isSubmissionManagementUrl } from "../../app/modules/submissions/submission-management-url.server";
import {
  EvaluationRecipientNotAllowedError,
  evaluationRecipientPolicy,
} from "../../app/platform/evaluation/evaluation-outbound-policy.server";
import {
  exhaustedProviderRetryMessage,
  providerRetryDelaySeconds,
  transientProviderFailure,
} from "../../app/platform/operations/provider-retry";
import { requiresProductionSecurity } from "../../app/platform/runtime-environment.server";
import {
  assertEmailRetryWindowOpen,
  assertOperationClaim,
  errorDetails,
  renewOperationClaim,
} from "./claim-infrastructure";

type CommunicationSendMessage = {
  type: "communication.send";
  operationId: string;
  communicationId: string;
  eventId: string;
  organisationId: string;
  idempotencyKey: string;
};

export function communicationContentSnapshotSchemaForEnvironment(
  appEnvironment: unknown,
) {
  const contentSchema = requiresProductionSecurity(appEnvironment)
    ? templateContentSchema
    : templateContentSchema.safeExtend({
        buttonUrl: z
          .url()
          .refine(
            (url) => ["http:", "https:"].includes(new URL(url).protocol),
            {
              message: "Button URL must use HTTP or HTTPS.",
            },
          )
          .optional(),
      });
  return z.object({
    schemaVersion: z.literal(1),
    renderContractVersion: z.literal(1).optional(),
    category: z.string(),
    subjectTemplate: z.string(),
    sender: z
      .object({
        id: z.string(),
        provider: z.enum(["resend", "mailpit"]).optional(),
        fromName: z.string(),
        fromEmail: z.string(),
        replyToEmail: z.string().nullable(),
      })
      .optional(),
    content: contentSchema,
    event: z.object({
      eventName: z.string(),
      brandAccent: z.string().regex(/^#[0-9a-f]{6}$/i),
      startsAt: z.number(),
      endsAt: z.number(),
    }),
  });
}

export const communicationContentSnapshotSchema =
  communicationContentSnapshotSchemaForEnvironment("production");

type CommunicationSnapshot = z.infer<
  ReturnType<typeof communicationContentSnapshotSchemaForEnvironment>
>;

type ClaimedCommunication = {
  kind: "transactional" | "optional";
  senderProfileId: string;
  senderProvider: "resend" | "mailpit";
  fromName: string;
  fromEmail: string;
  replyToEmail: string | null;
  operationFirstAttemptAt: number | null;
};

type CommunicationDelivery = {
  id: string;
  personId: string | null;
  address: string;
  name: string;
  idempotencyKey: string;
  sourceId: string | null;
  sourceValuesJson: string;
  renderedSubject: string | null;
  renderedBodySha256: string | null;
  attemptCount: number;
  createdAt: number;
};

function deliveryFailureDetails(error: unknown) {
  if (
    error instanceof ResendDeliveryError &&
    error.code === RESEND_IDEMPOTENCY_CONFLICT_CODE
  ) {
    return { code: "provider_idempotency_conflict", message: error.message };
  }
  return errorDetails(error);
}

const sourceMergeValuesSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.null()]),
);

export async function deliverCommunicationBatch(input: {
  env: CloudflareEnvironment;
  message: CommunicationSendMessage;
  communication: ClaimedCommunication;
  snapshot: CommunicationSnapshot;
  deliveries: { results: CommunicationDelivery[] };
  claimToken: string;
  provider: EmailProvider;
}) {
  const {
    env,
    message,
    communication,
    snapshot,
    deliveries,
    claimToken,
    provider,
  } = input;
  for (const delivery of deliveries.results) {
    await renewOperationClaim(
      env,
      { organisationId: message.organisationId, eventId: message.eventId },
      message.operationId,
      claimToken,
    );
    if (snapshot.category === "accepted_speaker_invitation") {
      const invitationAuthority = await env.DB.batch([
        env.DB.prepare(
          `UPDATE communication_deliveries
              SET status = 'suppressed', failure_code = 'invitation_unavailable',
                  failure_message = 'Speaker invitation is no longer pending.',
                  next_attempt_at = NULL, updated_at = unixepoch()
            WHERE id = ? AND communication_id = ? AND event_id = ?
              AND status IN ('queued','sending')
              AND NOT EXISTS (
                SELECT 1 FROM memberships membership
                 WHERE membership.id = communication_deliveries.source_id
                   AND membership.organisation_id = ?
                   AND membership.event_id = communication_deliveries.event_id
                   AND membership.person_id = communication_deliveries.person_id
                   AND membership.role = 'speaker'
                   AND membership.accepted_at IS NULL
                   AND membership.revoked_at IS NULL
                   AND membership.invitation_expires_at > unixepoch()
              )
              AND EXISTS (
                SELECT 1 FROM communications claimed_communication
                JOIN operation_jobs claimed_operation
                  ON claimed_operation.id = claimed_communication.operation_id
                 AND claimed_operation.event_id = claimed_communication.event_id
                 WHERE claimed_communication.id = communication_deliveries.communication_id
                   AND claimed_communication.event_id = communication_deliveries.event_id
                   AND claimed_communication.status = 'sending'
                   AND claimed_operation.status = 'running'
                   AND claimed_operation.claim_token = ?
              )`,
        ).bind(
          delivery.id,
          message.communicationId,
          message.eventId,
          message.organisationId,
          claimToken,
        ),
        env.DB.prepare(
          `UPDATE operation_items
              SET status = 'skipped',
                  result_json = json_object('reason', 'invitation_unavailable'),
                  completed_at = unixepoch(), updated_at = unixepoch()
            WHERE operation_id = ? AND entity_id = ?
              AND status IN ('pending','failed','running')
              AND EXISTS (
                SELECT 1 FROM communication_deliveries suppressed_delivery
                JOIN operation_jobs claimed_operation
                  ON claimed_operation.id = operation_items.operation_id
                 WHERE suppressed_delivery.id = operation_items.entity_id
                   AND suppressed_delivery.communication_id = ?
                   AND suppressed_delivery.event_id = ?
                   AND suppressed_delivery.status = 'suppressed'
                   AND suppressed_delivery.failure_code = 'invitation_unavailable'
                   AND claimed_operation.status = 'running'
                   AND claimed_operation.claim_token = ?
              )`,
        ).bind(
          message.operationId,
          delivery.id,
          message.communicationId,
          message.eventId,
          claimToken,
        ),
      ]);
      if ((invitationAuthority[0].meta.changes ?? 0) === 1) {
        if ((invitationAuthority[1].meta.changes ?? 0) !== 1) {
          throw new Error(
            "The unavailable speaker invitation could not be recorded consistently.",
          );
        }
        continue;
      }
    }
    const deliveryClaimResults = await env.DB.batch([
      env.DB.prepare(
        `
      UPDATE communication_deliveries
         SET status = 'suppressed', failure_code = 'recipient_unsubscribed',
             failure_message = 'Recipient unsubscribed before provider delivery.',
             next_attempt_at = NULL, updated_at = unixepoch()
       WHERE id = ? AND communication_id = ? AND event_id = ? AND status IN ('queued','sending')
         AND EXISTS (
           SELECT 1 FROM communication_unsubscribes u
            WHERE u.event_id = communication_deliveries.event_id
              AND lower(u.address) = lower(communication_deliveries.recipient_address)
              AND u.revoked_at IS NULL
              AND (u.category = '*' OR (? = 'optional' AND u.category = ?))
         )
         AND EXISTS (
           SELECT 1 FROM communications claimed_communication
           JOIN operation_jobs claimed_operation
             ON claimed_operation.id = claimed_communication.operation_id
            AND claimed_operation.event_id = claimed_communication.event_id
            WHERE claimed_communication.id = communication_deliveries.communication_id
              AND claimed_communication.event_id = communication_deliveries.event_id
              AND claimed_communication.operation_id = ?
              AND claimed_communication.status = 'sending'
              AND claimed_operation.status = 'running'
              AND claimed_operation.claim_token = ?
         )
    `,
      ).bind(
        delivery.id,
        message.communicationId,
        message.eventId,
        communication.kind,
        snapshot.category,
        message.operationId,
        claimToken,
      ),
      env.DB.prepare(
        `
      UPDATE operation_items
         SET status = 'skipped', result_json = json_object('reason', 'recipient_unsubscribed'),
             completed_at = unixepoch(), updated_at = unixepoch()
       WHERE operation_id = ? AND entity_id = ? AND status IN ('pending','failed','running')
         AND EXISTS (
           SELECT 1 FROM communication_deliveries suppressed_delivery
           JOIN operation_jobs claimed_operation ON claimed_operation.id = operation_items.operation_id
            WHERE suppressed_delivery.id = operation_items.entity_id
              AND suppressed_delivery.communication_id = ?
              AND suppressed_delivery.event_id = ?
              AND suppressed_delivery.status = 'suppressed'
              AND suppressed_delivery.failure_code = 'recipient_unsubscribed'
              AND claimed_operation.status = 'running'
              AND claimed_operation.claim_token = ?
         )
    `,
      ).bind(
        message.operationId,
        delivery.id,
        message.communicationId,
        message.eventId,
        claimToken,
      ),
      env.DB.prepare(
        `
      UPDATE communication_deliveries
         SET status = 'sending', attempt_count = attempt_count + 1,
             failure_code = NULL, failure_message = NULL, next_attempt_at = NULL,
             updated_at = unixepoch()
       WHERE id = ? AND communication_id = ? AND event_id = ? AND status IN ('queued','sending')
         AND NOT EXISTS (
             SELECT 1 FROM communication_unsubscribes u
              WHERE u.event_id = communication_deliveries.event_id
                AND lower(u.address) = lower(communication_deliveries.recipient_address)
                AND u.revoked_at IS NULL
                AND (u.category = '*' OR (? = 'optional' AND u.category = ?))
         )
         AND EXISTS (
           SELECT 1 FROM communications claimed_communication
           JOIN operation_jobs claimed_operation
             ON claimed_operation.id = claimed_communication.operation_id
            AND claimed_operation.event_id = claimed_communication.event_id
            WHERE claimed_communication.id = communication_deliveries.communication_id
              AND claimed_communication.event_id = communication_deliveries.event_id
              AND claimed_communication.operation_id = ?
              AND claimed_communication.status = 'sending'
              AND claimed_operation.status = 'running'
              AND claimed_operation.claim_token = ?
         )
    `,
      ).bind(
        delivery.id,
        message.communicationId,
        message.eventId,
        communication.kind,
        snapshot.category,
        message.operationId,
        claimToken,
      ),
      env.DB.prepare(
        `
      UPDATE operation_items
         SET status = 'running', attempt_count = attempt_count + 1,
             started_at = COALESCE(started_at, unixepoch()), completed_at = NULL,
             error_code = NULL, error_message = NULL, updated_at = unixepoch()
       WHERE operation_id = ? AND entity_id = ? AND status IN ('pending','failed','running')
         AND EXISTS (
           SELECT 1 FROM communication_deliveries claimed_delivery
           JOIN operation_jobs claimed_operation ON claimed_operation.id = operation_items.operation_id
            WHERE claimed_delivery.id = operation_items.entity_id
              AND claimed_delivery.communication_id = ?
              AND claimed_delivery.event_id = ?
              AND claimed_delivery.status = 'sending'
              AND claimed_operation.status = 'running'
              AND claimed_operation.claim_token = ?
         )
    `,
      ).bind(
        message.operationId,
        delivery.id,
        message.communicationId,
        message.eventId,
        claimToken,
      ),
    ]);
    if ((deliveryClaimResults[0].meta.changes ?? 0) === 1) {
      if ((deliveryClaimResults[1].meta.changes ?? 0) !== 1) {
        throw new Error(
          "The recipient suppression could not be recorded consistently.",
        );
      }
      continue;
    }
    if ((deliveryClaimResults[2].meta.changes ?? 0) !== 1) {
      await assertOperationClaim(
        env,
        message.operationId,
        message.eventId,
        claimToken,
      );
      throw new Error(
        "The communication delivery could not be claimed while its operation remained active.",
      );
    }
    if ((deliveryClaimResults[3].meta.changes ?? 0) !== 1) {
      throw new Error(
        "The communication operation item could not be claimed consistently with its delivery.",
      );
    }
    const policy = await evaluationRecipientPolicy(env, message.organisationId);
    let result: SendEmailResult;
    try {
      assertEmailRetryWindowOpen(communication.operationFirstAttemptAt);
      if (policy && !policy.allows(delivery.address))
        throw new EvaluationRecipientNotAllowedError(delivery.address);
      const sourceValues = sourceMergeValuesSchema.parse(
        JSON.parse(delivery.sourceValuesJson),
      );
      if (snapshot.category === "submission_confirmation") {
        const applicationUrl = sourceValues["submission.url"];
        if (
          delivery.sourceId === null ||
          typeof applicationUrl !== "string" ||
          snapshot.content.buttonText !== "Manage application" ||
          snapshot.content.buttonUrl !== applicationUrl ||
          !isSubmissionManagementUrl(
            applicationUrl,
            delivery.sourceId,
            env.APP_ENV,
          )
        ) {
          throw new Error(
            "The submission confirmation action does not match its durable application intent.",
          );
        }
      } else if (
        snapshot.content.buttonUrl &&
        new URL(snapshot.content.buttonUrl).protocol !== "https:"
      ) {
        throw new Error("Communication button URLs must use HTTPS.");
      }
      const values = {
        "recipient.name": delivery.name,
        "recipient.firstName":
          delivery.name.trim().split(/\s+/)[0] || delivery.name,
        "event.name": snapshot.event.eventName,
        "event.dates": formatEventDateMarkers(
          snapshot.event.startsAt,
          snapshot.event.endsAt,
        ),
        ...sourceValues,
      };
      const subject = renderMergeTemplate(snapshot.subjectTemplate, values);
      const body = renderMergeTemplate(snapshot.content.body, values);
      if (
        delivery.renderedSubject !== null &&
        delivery.renderedSubject !== subject
      ) {
        throw new Error(
          "The pinned communication subject no longer matches its render contract.",
        );
      }
      if (
        delivery.renderedBodySha256 !== null &&
        delivery.renderedBodySha256 !== (await sha256Hex(body))
      ) {
        throw new Error(
          "The pinned communication body no longer matches its render contract.",
        );
      }
      const rendered = await renderProgramCueEmail({
        preview: subject,
        heading: subject,
        body,
        eventName: snapshot.event.eventName,
        accent: snapshot.event.brandAccent,
        physicalAddress: snapshot.content.physicalAddress,
        buttonText: snapshot.content.buttonText,
        buttonUrl: snapshot.content.buttonUrl,
        // The token is derived from the durable delivery, not the attempt time,
        // so every attempt renders the same body under the same provider
        // idempotency key.
        unsubscribeUrl:
          communication.kind === "optional"
            ? await createCommunicationUnsubscribeUrl(
                env,
                delivery.id,
                delivery.createdAt,
              )
            : undefined,
      });
      result = await provider.send({
        from: formatMailbox(communication.fromName, communication.fromEmail),
        replyTo: communication.replyToEmail,
        to: delivery.address,
        subject: delivery.renderedSubject ?? subject,
        html: rendered.html,
        text: rendered.text,
        idempotencyKey: delivery.idempotencyKey,
        tags: [TRACKED_DELIVERY_EMAIL_TAG],
      });
    } catch (error) {
      const failure = deliveryFailureDetails(error);
      const transient = transientProviderFailure(error);
      const attempt = delivery.attemptCount + 1;
      // A transient provider failure re-queues the delivery with a due time;
      // anything else, or a spent retry budget, is a final failure.
      const retryDelay = transient
        ? providerRetryDelaySeconds(attempt, transient.retryAfterSeconds)
        : null;
      const failureMessage =
        transient && retryDelay === null
          ? exhaustedProviderRetryMessage(
              failure.message,
              attempt,
              transient.retryAfterSeconds,
            )
          : failure.message;
      const failureResults = await env.DB.batch([
        env.DB.prepare(
          `UPDATE communication_deliveries
        SET status = CASE WHEN ? IS NULL THEN 'failed' ELSE 'queued' END,
            failure_code = ?, failure_message = ?,
            next_attempt_at = CASE WHEN ? IS NULL THEN NULL ELSE unixepoch() + ? END,
            updated_at = unixepoch()
        WHERE id = ? AND communication_id = ? AND event_id = ? AND status = 'sending'
          AND EXISTS (
            SELECT 1 FROM communications claimed_communication
            JOIN operation_jobs claimed_operation
              ON claimed_operation.id = claimed_communication.operation_id
             AND claimed_operation.event_id = claimed_communication.event_id
             WHERE claimed_communication.id = communication_deliveries.communication_id
               AND claimed_communication.event_id = communication_deliveries.event_id
               AND claimed_communication.operation_id = ?
               AND claimed_communication.status = 'sending'
               AND claimed_operation.status = 'running'
               AND claimed_operation.claim_token = ?
          )`,
        ).bind(
          retryDelay,
          failure.code,
          failureMessage,
          retryDelay,
          retryDelay,
          delivery.id,
          message.communicationId,
          message.eventId,
          message.operationId,
          claimToken,
        ),
        env.DB.prepare(
          `UPDATE operation_items
        SET status = CASE WHEN ? IS NULL THEN 'failed' ELSE 'pending' END,
            error_code = ?, error_message = ?,
            completed_at = CASE WHEN ? IS NULL THEN unixepoch() ELSE NULL END,
            updated_at = unixepoch()
        WHERE operation_id = ? AND entity_id = ? AND status = 'running'
          AND EXISTS (
            SELECT 1 FROM communication_deliveries failed_delivery
            JOIN operation_jobs claimed_operation ON claimed_operation.id = operation_items.operation_id
             WHERE failed_delivery.id = operation_items.entity_id
               AND failed_delivery.communication_id = ?
               AND failed_delivery.event_id = ?
               AND failed_delivery.status =
                   CASE WHEN ? IS NULL THEN 'failed' ELSE 'queued' END
               AND claimed_operation.status = 'running'
               AND claimed_operation.claim_token = ?
          )`,
        ).bind(
          retryDelay,
          failure.code,
          failureMessage,
          retryDelay,
          message.operationId,
          delivery.id,
          message.communicationId,
          message.eventId,
          retryDelay,
          claimToken,
        ),
      ]);
      if ((failureResults[0].meta.changes ?? 0) !== 1) {
        await assertOperationClaim(
          env,
          message.operationId,
          message.eventId,
          claimToken,
        );
        throw error;
      }
      if ((failureResults[1].meta.changes ?? 0) !== 1) {
        throw new Error(
          "The communication operation item could not record the delivery failure consistently.",
        );
      }
      // The provider is rate limiting or unavailable. Stop this pass so the
      // remaining recipients wait for the same backoff instead of adding load.
      if (retryDelay !== null) break;
      continue;
    }
    // Once the provider accepts the send, database errors must leave the
    // delivery in flight for idempotent replay.
    const deliveryCompletionResults = await env.DB.batch([
      env.DB.prepare(
        `UPDATE communication_deliveries SET status = 'sent', provider_message_id = ?,
        failure_code = NULL, failure_message = NULL, updated_at = unixepoch()
        WHERE id = ? AND communication_id = ? AND event_id = ? AND status = 'sending'
          AND EXISTS (
            SELECT 1 FROM communications claimed_communication
            JOIN operation_jobs claimed_operation
              ON claimed_operation.id = claimed_communication.operation_id
             AND claimed_operation.event_id = claimed_communication.event_id
             WHERE claimed_communication.id = communication_deliveries.communication_id
               AND claimed_communication.event_id = communication_deliveries.event_id
               AND claimed_communication.operation_id = ?
               AND claimed_communication.status = 'sending'
               AND claimed_operation.status = 'running'
               AND claimed_operation.claim_token = ?
          )`,
      ).bind(
        result.messageId,
        delivery.id,
        message.communicationId,
        message.eventId,
        message.operationId,
        claimToken,
      ),
      env.DB.prepare(
        `UPDATE operation_items SET status = 'completed', result_json = ?, completed_at = unixepoch(),
        updated_at = unixepoch() WHERE operation_id = ? AND entity_id = ? AND status = 'running'
          AND EXISTS (
            SELECT 1 FROM communication_deliveries completed_delivery
            JOIN operation_jobs claimed_operation ON claimed_operation.id = operation_items.operation_id
             WHERE completed_delivery.id = operation_items.entity_id
               AND completed_delivery.communication_id = ?
               AND completed_delivery.event_id = ?
               AND completed_delivery.status = 'sent'
               AND completed_delivery.provider_message_id = ?
               AND claimed_operation.status = 'running'
               AND claimed_operation.claim_token = ?
          )`,
      ).bind(
        JSON.stringify({
          provider: provider.name,
          providerMessageId: result.messageId,
        }),
        message.operationId,
        delivery.id,
        message.communicationId,
        message.eventId,
        result.messageId,
        claimToken,
      ),
    ]);
    if ((deliveryCompletionResults[0].meta.changes ?? 0) !== 1) {
      throw new Error(
        "The delivery send claim changed before the provider result could be recorded.",
      );
    }
    if ((deliveryCompletionResults[1].meta.changes ?? 0) !== 1) {
      throw new Error(
        "The communication operation item could not record the provider result consistently.",
      );
    }
  }
}
