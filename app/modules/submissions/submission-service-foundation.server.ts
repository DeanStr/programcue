import { z } from "zod";
import {
  AirtableProviderBoundary,
  airtableCommandKey,
  airtableIntentCommand,
} from "~/modules/airtable/airtable-provider-boundary.server";
import { parseSessionFormatsConfiguration } from "~/modules/events/event-configuration";
import { sessionFormatInputSchema } from "~/modules/events/event-schema";
import { EventFieldService } from "~/modules/fields/event-field-service.server";
import type { Viewer } from "~/platform/auth/authorize.server";
import { sha256Hex } from "~/platform/security/sha256";
import {
  ApplicantSessionService,
  type PublicForm,
} from "./applicant-session.server";
import {
  type Applicant,
  D1SubmissionRepository,
  SubmissionStateError,
} from "./submission-repository.server";
import {
  participantDraftPayloadSchema,
  participantDraftSavePayloadSchema,
} from "./submission-schema";

export class PublicFormUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PublicFormUnavailableError";
  }
}

export class SubmissionCommittedStateError extends SubmissionStateError {
  readonly committed = true;
}

export type SubmissionApiActor = {
  kind: "api_key";
  organisationId: string;
  eventId: string;
  personId: null;
  actorId: string;
};

export type SubmissionAdminActor = Viewer | SubmissionApiActor;

export function isSubmissionApiActor(
  actor: SubmissionAdminActor,
): actor is SubmissionApiActor {
  return "kind" in actor && actor.kind === "api_key";
}

export const adminIdempotencyKeySchema = z.string().trim().min(8).max(128);

export const directSessionSchema = z.object({
  idempotencyKey: adminIdempotencyKeySchema,
  title: z.string().trim().min(3).max(180),
  description: z.string().trim().max(3_000).default(""),
  trackId: z.string().trim().min(1).max(100),
  format: sessionFormatInputSchema.shape.key,
  durationMinutes: z.preprocess(
    (value) =>
      value === "" || value === null || value === undefined ? undefined : value,
    z.coerce.number().int().min(5).max(480).optional(),
  ),
  speakers: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(120),
        email: z.string().trim().toLowerCase().email().max(254),
        biography: z.string().trim().max(5_000).default(""),
      }),
    )
    .min(1)
    .max(20)
    .superRefine((speakers, context) => {
      const emails = speakers.map((speaker) => speaker.email);
      if (new Set(emails).size !== emails.length) {
        context.addIssue({
          code: "custom",
          path: ["speakers"],
          message: "Each speaker must use a different email address",
        });
      }
    }),
});

export const manualApplicationSchema = z.object({
  idempotencyKey: adminIdempotencyKeySchema,
  title: z.string().trim().min(3).max(180),
  description: z.string().trim().min(1).max(5_000),
  trackIds: z.array(z.string().trim().min(1).max(100)).min(1).max(30),
  format: sessionFormatInputSchema.shape.key,
  submitterName: z.string().trim().min(1).max(120),
  submitterEmail: z.string().trim().toLowerCase().email().max(254),
  speakers: directSessionSchema.shape.speakers,
  routedTeamIds: z.array(z.string().trim().min(1).max(100)).max(30).default([]),
});

export const withdrawSubmissionSchema = z.object({
  submissionId: z.string().min(1).max(100),
  revision: z.coerce.number().int().positive(),
});

export const discardDraftSchema = z.object({
  submissionId: z.string().min(1).max(100),
  revision: z.coerce.number().int().positive(),
});

export function slugify(value: string) {
  return (
    value
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 80) || "session"
  );
}

export async function intentBoundDraftId(
  formId: string,
  operation: "authenticated" | "anonymous",
  personId: string | null,
  intentId: string,
) {
  const digest = await sha256Hex(
    JSON.stringify([
      "program-cue-draft-intent-v1",
      formId,
      operation,
      personId,
      intentId,
    ]),
  );
  return `draft-${digest}`;
}

export function applicantFormView(form: PublicForm) {
  const { accessPasswordHash: _accessPasswordHash, version, ...summary } = form;
  const { routing: _routing, ...publicVersion } = version;
  return { ...summary, version: publicVersion };
}

export function answerValidationError(errors: Record<string, string[]>) {
  return new z.ZodError(
    Object.entries(errors).flatMap(([path, messages]) =>
      messages.map((message) => ({
        code: "custom" as const,
        path: [path],
        message,
        input: undefined,
      })),
    ),
  );
}

export type ApplicantVideoUploadRow = {
  assetId: string;
  assetStatus: string;
  currentVersionId: string | null;
  versionId: string;
  filename: string;
  sizeBytes: number;
  uploadStatus: string;
  signatureStatus: string;
  scanStatus: string;
  releasedAt: number | null;
};

export type PreparedAdminMutation = {
  recordId: string;
  scope:
    | "submission.admin.direct_session.create"
    | "submission.admin.manual.create";
  idempotencyKey: string;
  requestHash: string;
  organisationId: string;
  eventId: string;
  actorId: string;
};

export type AdminMutationRecord = {
  id: string;
  requestHash: string;
  status: "processing" | "completed" | "failed";
  entityId: string | null;
};

export type SubmissionContext = {
  env: CloudflareEnvironment;
  repository: D1SubmissionRepository;
  applicants: ApplicantSessionService;
  airtable: AirtableProviderBoundary;
};

export function createSubmissionContext(
  env: CloudflareEnvironment,
  dependencies: { airtable?: AirtableProviderBoundary } = {},
): SubmissionContext {
  return {
    env,
    repository: new D1SubmissionRepository(env),
    applicants: new ApplicantSessionService(env),
    airtable: dependencies.airtable ?? new AirtableProviderBoundary(env),
  };
}

export async function publicScope(context: SubmissionContext, eventId: string) {
  const event = await context.env.DB.prepare(
    `SELECT organisation_id AS organisationId
       FROM events
      WHERE id = ? AND activation_status = 'active'`,
  )
    .bind(eventId)
    .first<{ organisationId: string }>();
  if (!event)
    throw new Response("This event could not be found.", { status: 404 });
  return { organisationId: event.organisationId, eventId };
}

export async function restoreProtectedParticipantDraftSpeakerFields(
  context: SubmissionContext,
  form: PublicForm,
  applicant: Applicant,
  rawPayload: unknown,
  allowEmptySpeakers: boolean,
) {
  const payload = (
    allowEmptySpeakers
      ? participantDraftSavePayloadSchema
      : participantDraftPayloadSchema
  ).parse(rawPayload);
  if (!applicant.verified || payload.speakers.length === 0) return rawPayload;

  const policies = await new EventFieldService(context.env).profilePolicies(
    await publicScope(context, form.eventId),
  );
  if (policies.name === "editable" && policies.biography === "editable") {
    return rawPayload;
  }
  const draft = (
    await context.repository.getApplicantDrafts(form.id, applicant)
  ).find((candidate) => candidate.id === payload.submissionId);
  if (!draft) {
    throw new Response("Application draft not found", { status: 404 });
  }
  return {
    ...payload,
    speakers: payload.speakers.map((speaker, index) => {
      const saved = draft.speakers[index];
      const profileOwned =
        saved?.personId !== null &&
        saved?.email.toLowerCase() === speaker.email.toLowerCase();
      if (!profileOwned) return speaker;
      return {
        ...speaker,
        ...(policies.name !== "editable" ? { name: saved.name } : {}),
        ...(policies.biography !== "editable"
          ? { biography: saved.biography }
          : {}),
      };
    }),
  };
}

export function getApplicationEventScope(
  context: SubmissionContext,
  eventId: string,
) {
  return publicScope(context, eventId);
}

export async function getPublicForm(
  context: SubmissionContext,
  publicSlug: string,
) {
  const form = await getPublicFormD1(context, publicSlug);
  const freshness = await context.airtable.assertReadable(
    await publicScope(context, form.eventId),
  );
  return freshness === null ? form : getPublicFormD1(context, publicSlug);
}

export async function getApplicantAccessForm(
  context: SubmissionContext,
  publicSlug: string,
  submissionId?: string | null,
) {
  try {
    return await getPublicForm(context, publicSlug);
  } catch (error) {
    if (!submissionId || !(error instanceof Response) || error.status !== 404) {
      throw error;
    }
  }
  const readHistoricalForm = async () => {
    const form = await context.repository.getSubmittedApplicationForm(
      publicSlug,
      submissionId,
    );
    if (!form) {
      throw new Response("Application form not found", { status: 404 });
    }
    return form;
  };
  const form = await readHistoricalForm();
  const freshness = await context.airtable.assertReadable(
    await publicScope(context, form.eventId),
  );
  return freshness === null ? form : readHistoricalForm();
}

export async function getDraftDiscardAccessForm(
  context: SubmissionContext,
  publicSlug: string,
  submissionId: string,
  expectedRevision: number,
) {
  const readDraftDiscardForm = async () => {
    const form = await context.repository.getDraftDiscardApplicationForm(
      publicSlug,
      submissionId,
      expectedRevision,
    );
    if (!form) {
      throw new Response("Application form not found", { status: 404 });
    }
    return form;
  };
  const form = await readDraftDiscardForm();
  const freshness = await context.airtable.assertReadable(
    await publicScope(context, form.eventId),
  );
  return freshness === null ? form : readDraftDiscardForm();
}

export function applicationRevisionAvailability(
  form: Awaited<ReturnType<typeof getPublicForm>>,
) {
  const now = Math.floor(Date.now() / 1_000);
  if (
    form.status === "published" &&
    form.opensAt !== null &&
    form.opensAt > now
  ) {
    return {
      accepting: false as const,
      reason: "Applications for this event are not open yet.",
    };
  }
  if (
    form.status !== "published" ||
    (form.closesAt !== null && form.closesAt < now)
  ) {
    return {
      accepting: false as const,
      reason: "Applications for this event are closed.",
    };
  }
  return { accepting: true as const, reason: null };
}

async function getPublicFormD1(context: SubmissionContext, publicSlug: string) {
  const form = await context.repository.getPublicForm(publicSlug);
  if (!form) throw new Response("Application form not found", { status: 404 });
  return form;
}

export async function requireCoSpeakerClaimForm(
  context: SubmissionContext,
  publicSlug: string,
  speakerId: string,
  rawToken: string,
) {
  const form = await context.repository.getCoSpeakerClaimForm(
    publicSlug,
    speakerId,
  );
  if (
    !form ||
    !(await getCoSpeakerClaimD1(context, form, speakerId, rawToken))
  ) {
    throw new SubmissionStateError(
      "This co-speaker claim link is invalid or has been replaced.",
    );
  }
  return form;
}

export async function requireClaimedCoSpeakerContext(
  context: SubmissionContext,
  publicSlug: string,
  speakerIdInput: string,
  request: Request,
) {
  const speakerId = z.string().min(1).max(100).parse(speakerIdInput);
  const form = await context.repository.getCoSpeakerClaimForm(
    publicSlug,
    speakerId,
  );
  if (!form) {
    throw new Response("Application form not found", { status: 404 });
  }
  const applicant = await context.applicants.get(request, form);
  const claimedRelationship = applicant?.verified
    ? await context.env.DB.prepare(
        `SELECT 1 AS available
           FROM submission_speakers speaker
           JOIN submissions submission
             ON submission.id = speaker.submission_id
            AND submission.event_id = speaker.event_id
           JOIN form_versions version
             ON version.id = submission.form_version_id
            AND version.event_id = submission.event_id
          WHERE speaker.id = ? AND speaker.person_id = ?
            AND speaker.invitation_status = 'claimed'
            AND version.form_id = ? AND speaker.event_id = ?
          LIMIT 1`,
      )
        .bind(speakerId, applicant.personId, form.id, form.eventId)
        .first<{ available: number }>()
    : null;
  if (!applicant?.verified || !claimedRelationship) {
    throw new Response("Application form not found", { status: 404 });
  }
  return { form, applicant };
}

export async function getCoSpeakerClaimD1(
  context: SubmissionContext,
  form: PublicForm,
  speakerId: string,
  rawToken: string,
) {
  if (!speakerId || !rawToken) return null;
  const tokenHash = await sha256Hex(
    `co-speaker-claim:${form.id}:${speakerId}:${rawToken}`,
  );
  const claim = await context.env.DB.prepare(
    `SELECT speaker.id, speaker.email, speaker.display_name AS displayName,
            speaker.invitation_expires_at AS expiresAt,
            submission.id AS submissionId,
            submission.title AS submissionTitle
       FROM submission_speakers speaker
       JOIN submissions submission
         ON submission.id = speaker.submission_id
        AND submission.event_id = speaker.event_id
       JOIN form_versions version
         ON version.id = submission.form_version_id
        AND version.event_id = submission.event_id
      WHERE speaker.id = ? AND speaker.event_id = ?
        AND speaker.claim_token_hash = ?
        AND speaker.invitation_status IN ('pending','sent','expired')
        AND version.form_id = ?`,
  )
    .bind(speakerId, form.eventId, tokenHash, form.id)
    .first<{
      id: string;
      email: string;
      displayName: string;
      expiresAt: number | null;
      submissionId: string;
      submissionTitle: string;
    }>();
  if (!claim) return null;
  return {
    ...claim,
    expired:
      claim.expiresAt === null ||
      claim.expiresAt <= Math.floor(Date.now() / 1_000),
  };
}

export async function projectCommand<T>(
  context: SubmissionContext,
  scope: { organisationId: string; eventId: string; personId: string | null },
  operation: string,
  input: unknown,
  execute: () => Promise<T>,
  options: { replay?: "store" | "reject" } = {},
) {
  const idempotencyKey = await airtableCommandKey(operation, scope, input);
  return context.airtable.executeIdempotent(
    scope,
    { idempotencyKey, operation },
    execute,
    options,
  );
}

export async function projectIntentCommand<T>(
  context: SubmissionContext,
  scope: { organisationId: string; eventId: string; personId: string | null },
  operation: string,
  intentId: string,
  input: unknown,
  execute: () => Promise<T>,
  options: { replay?: "store" | "reject" } = {},
) {
  return context.airtable.executeIdempotent(
    scope,
    await airtableIntentCommand(operation, scope, intentId, input),
    execute,
    options,
  );
}

export async function getConfiguredSessionFormats(
  context: SubmissionContext,
  viewer: Pick<Viewer, "organisationId" | "eventId">,
) {
  await context.airtable.assertReadable(viewer);
  return (await getConfiguredSessionFormatSnapshotD1(context, viewer)).formats;
}

export async function getConfiguredSessionFormatSnapshotD1(
  context: SubmissionContext,
  viewer: Pick<Viewer, "organisationId" | "eventId">,
) {
  const event = await context.env.DB.prepare(
    `SELECT session_formats_json AS sessionFormatsJson
       FROM events WHERE id = ? AND organisation_id = ?`,
  )
    .bind(viewer.eventId, viewer.organisationId)
    .first<{ sessionFormatsJson: string }>();
  if (!event) throw new SubmissionStateError("This event could not be found.");
  try {
    return {
      serialized: event.sessionFormatsJson,
      formats: parseSessionFormatsConfiguration(event.sessionFormatsJson),
    };
  } catch (error) {
    throw new SubmissionStateError(
      error instanceof Error
        ? error.message
        : "The event has invalid session-format configuration.",
    );
  }
}

export function assertApplicationManagementAccess(applicant: Applicant) {
  if (applicant.claimOnly) {
    throw new SubmissionStateError(
      "Sign in with a verified Program Cue account to create or manage applications.",
    );
  }
}
