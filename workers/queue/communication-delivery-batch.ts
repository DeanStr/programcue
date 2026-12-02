import { z } from "zod";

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
import { ResendDeliveryError } from "../../app/modules/communications/resend.server";
import { createCommunicationUnsubscribeUrl } from "../../app/modules/communications/unsubscribe.server";
import { isSubmissionManagementUrl } from "../../app/modules/submissions/submission-management-url.server";
import { requiresProductionSecurity } from "../../app/platform/runtime-environment.server";
import {
  assertOperationClaim,
  errorDetails,
  PROGRAM_CUE_QUEUE_MAX_ATTEMPTS,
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
  createdAt: number;
  status: string;
  firstDeliveryAttemptAt: number | null;
  attemptCount: number;
};

const sourceMergeValuesSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.null()]),
);

async function sha256(value: string) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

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
             failure_code = NULL, failure_message = NULL, updated_at = unixepoch()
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
    let result: SendEmailResult;
    try {
      // The October schema records the first attempt on the delivery item.
      // Bound an uncertain replay to the same 12-hour window as main.
      if (
        delivery.status === "sending" &&
        (delivery.firstDeliveryAttemptAt === null ||
          delivery.firstDeliveryAttemptAt <=
            Math.floor(Date.now() / 1000) - 12 * 60 * 60)
      ) {
        throw new Error(
          "The automatic email retry window expired. Check the provider before retrying.",
        );
      }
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
        delivery.renderedBodySha256 !== (await sha256(body))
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
      // A lost response can conceal an accepted send. Keep its durable key
      // and stop at the Queue's four-attempt budget before moving on.
      if (
        error instanceof ResendDeliveryError &&
        (error.status === 0 || error.code === "INVALID_PROVIDER_RESPONSE") &&
        delivery.attemptCount + 1 < PROGRAM_CUE_QUEUE_MAX_ATTEMPTS
      )
        throw error;
      const failure = errorDetails(error);
      const failureResults = await env.DB.batch([
        env.DB.prepare(
          `UPDATE communication_deliveries SET status = 'failed', failure_code = ?, failure_message = ?,
        next_attempt_at = unixepoch() + 60, updated_at = unixepoch()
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
          failure.code,
          failure.message,
          delivery.id,
          message.communicationId,
          message.eventId,
          message.operationId,
          claimToken,
        ),
        env.DB.prepare(
          `UPDATE operation_items SET status = 'failed', error_code = ?, error_message = ?,
        completed_at = unixepoch(), updated_at = unixepoch()
        WHERE operation_id = ? AND entity_id = ? AND status = 'running'
          AND EXISTS (
            SELECT 1 FROM communication_deliveries failed_delivery
            JOIN operation_jobs claimed_operation ON claimed_operation.id = operation_items.operation_id
             WHERE failed_delivery.id = operation_items.entity_id
               AND failed_delivery.communication_id = ?
               AND failed_delivery.event_id = ?
               AND failed_delivery.status = 'failed'
               AND claimed_operation.status = 'running'
               AND claimed_operation.claim_token = ?
          )`,
        ).bind(
          failure.code,
          failure.message,
          message.operationId,
          delivery.id,
          message.communicationId,
          message.eventId,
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
