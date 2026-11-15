import { sha256Hex } from "~/platform/security/sha256";
import { SubmissionStateError } from "./submission-repository.server";
import {
  type AdminMutationRecord,
  isSubmissionApiActor,
  type PreparedAdminMutation,
  type SubmissionAdminActor,
  type SubmissionContext,
} from "./submission-service-foundation.server";

async function readAdminMutation(
  context: SubmissionContext,
  command: Omit<PreparedAdminMutation, "recordId">,
) {
  const row = await context.env.DB.prepare(
    `SELECT id, request_hash AS requestHash, status, entity_id AS entityId
       FROM idempotency_records
      WHERE organisation_id = ? AND event_id = ? AND actor_id = ?
        AND scope = ? AND idempotency_key = ?
        AND expires_at > unixepoch()`,
  )
    .bind(
      command.organisationId,
      command.eventId,
      command.actorId,
      command.scope,
      command.idempotencyKey,
    )
    .first<AdminMutationRecord>();
  if (!row) return null;
  if (row.requestHash !== command.requestHash) {
    throw new SubmissionStateError(
      "This idempotency key was already used with different record details. Refresh before trying again.",
    );
  }
  if (row.status !== "completed") {
    throw new SubmissionStateError(
      "This record creation request is already being processed. Wait for it to finish before retrying.",
    );
  }
  if (!row.entityId) {
    throw new Error(
      "A completed submission administration idempotency record is missing its entity ID.",
    );
  }
  return { entityId: row.entityId, recordId: row.id };
}

export async function prepareAdminMutation(
  context: SubmissionContext,
  actor: SubmissionAdminActor,
  scope: PreparedAdminMutation["scope"],
  idempotencyKey: string,
  requestPayload: unknown,
) {
  if (isSubmissionApiActor(actor) && !actor.actorId.startsWith("api_key:")) {
    throw new Error("Submission API actor IDs must identify an API key.");
  }
  const requestHash = await sha256Hex(JSON.stringify(requestPayload));
  const identity = {
    scope,
    idempotencyKey,
    requestHash,
    organisationId: actor.organisationId,
    eventId: actor.eventId,
    actorId: isSubmissionApiActor(actor) ? actor.actorId : actor.personId,
  };
  const replay = await readAdminMutation(context, identity);
  return replay
    ? { replay, command: null }
    : {
        replay: null,
        command: { ...identity, recordId: crypto.randomUUID() },
      };
}

export function adminMutationClaimStatements(
  context: SubmissionContext,
  command: PreparedAdminMutation,
) {
  return [
    context.env.DB.prepare(
      `DELETE FROM idempotency_records
        WHERE organisation_id = ? AND event_id = ? AND actor_id = ?
          AND scope = ? AND idempotency_key = ?
          AND expires_at <= unixepoch()`,
    ).bind(
      command.organisationId,
      command.eventId,
      command.actorId,
      command.scope,
      command.idempotencyKey,
    ),
    context.env.DB.prepare(
      `INSERT OR IGNORE INTO idempotency_records (
         id, organisation_id, event_id, actor_id, scope, idempotency_key,
         request_hash, status, expires_at, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 'processing',
                 unixepoch() + 2592000, unixepoch())`,
    ).bind(
      command.recordId,
      command.organisationId,
      command.eventId,
      command.actorId,
      command.scope,
      command.idempotencyKey,
      command.requestHash,
    ),
  ];
}

export async function resolveAdminMutationRace(
  context: SubmissionContext,
  command: PreparedAdminMutation,
) {
  const row = await context.env.DB.prepare(
    `SELECT id, request_hash AS requestHash, status, entity_id AS entityId
       FROM idempotency_records
      WHERE organisation_id = ? AND event_id = ? AND actor_id = ?
        AND scope = ? AND idempotency_key = ?
        AND expires_at > unixepoch()`,
  )
    .bind(
      command.organisationId,
      command.eventId,
      command.actorId,
      command.scope,
      command.idempotencyKey,
    )
    .first<AdminMutationRecord>();
  if (!row) return null;
  if (row.requestHash !== command.requestHash) {
    throw new SubmissionStateError(
      "This idempotency key was already used with different record details. Refresh before trying again.",
    );
  }
  if (row.status === "completed") {
    if (!row.entityId) {
      throw new Error(
        "A completed submission administration idempotency record is missing its entity ID.",
      );
    }
    return { entityId: row.entityId, recordId: row.id };
  }
  if (row.id !== command.recordId) {
    throw new SubmissionStateError(
      "This record creation request is already being processed. Wait for it to finish before retrying.",
    );
  }
  await context.env.DB.prepare(
    `DELETE FROM idempotency_records
      WHERE id = ? AND organisation_id = ? AND event_id = ?
        AND actor_id = ? AND status = 'processing'`,
  )
    .bind(
      command.recordId,
      command.organisationId,
      command.eventId,
      command.actorId,
    )
    .run();
  return null;
}
