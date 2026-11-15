import { z } from "zod";

import { emailDeliveryIssue } from "~/modules/communications/email-deliverability";
import type { Viewer } from "~/platform/auth/authorize.server";
import {
  DEMO_IDENTITIES,
  DEMO_ORGANISATION_ID,
  SBEK_FIXTURE_PEOPLE,
} from "~/platform/demo/demo-identities";
import { requireRuntimeMode } from "~/platform/runtime-environment.server";

type EvaluationRecipientEnvironment = CloudflareEnvironment & {
  /**
   * Optional, operator-provisioned exact addresses the evaluation organisation
   * may also email, for example a human evaluator's own inbox.
   */
  EVALUATION_CONTROLLED_RECIPIENTS?: string;
};

/**
 * The six fixture people whose routeable addresses the operator reset
 * provisions. Their persisted D1 addresses are the controlled evaluation
 * mailboxes.
 */
export const EVALUATION_FIXTURE_EMAIL_PEOPLE = {
  organizer: SBEK_FIXTURE_PEOPLE.organizer,
  speaker: SBEK_FIXTURE_PEOPLE.speaker,
  speaker2: SBEK_FIXTURE_PEOPLE.speaker2,
  reviewer: SBEK_FIXTURE_PEOPLE.reviewer,
  showcaseSubmitter: DEMO_IDENTITIES.submitter,
  showcaseSpeaker: DEMO_IDENTITIES.speaker,
} as const;

const MAXIMUM_CONTROLLED_RECIPIENTS = 20;

export const EVALUATION_RECIPIENT_EXCLUSION_REASON =
  "Outside the controlled evaluation mailboxes";

export class EvaluationRecipientNotAllowedError extends Error {
  constructor(readonly address: string) {
    super(
      `Email from the evaluation organisation can be sent only to the controlled evaluation mailboxes. ${address} is not one of them; the evaluation operator can add it to EVALUATION_CONTROLLED_RECIPIENTS.`,
    );
    this.name = "EvaluationRecipientNotAllowedError";
  }
}

export class EvaluationRecipientConfigurationError extends Error {
  constructor(detail: string) {
    super(`EVALUATION_CONTROLLED_RECIPIENTS is invalid: ${detail}`);
    this.name = "EvaluationRecipientConfigurationError";
  }
}

const recipientSchema = z.email();

function normalise(address: string) {
  return address.trim().toLowerCase();
}

function configuredControlledRecipients(env: EvaluationRecipientEnvironment) {
  const configured = env.EVALUATION_CONTROLLED_RECIPIENTS?.trim() ?? "";
  if (!configured) return [];
  const addresses = configured.split(",").map(normalise);
  if (addresses.length > MAXIMUM_CONTROLLED_RECIPIENTS) {
    throw new EvaluationRecipientConfigurationError(
      `list at most ${MAXIMUM_CONTROLLED_RECIPIENTS} exact addresses.`,
    );
  }
  for (const address of addresses) {
    if (
      !recipientSchema.safeParse(address).success ||
      emailDeliveryIssue(address, "production") !== null
    ) {
      throw new EvaluationRecipientConfigurationError(
        "every comma-separated entry must be a deliverable exact address.",
      );
    }
  }
  return addresses;
}

async function fixtureMailboxes(env: CloudflareEnvironment) {
  const personIds = Object.values(EVALUATION_FIXTURE_EMAIL_PEOPLE).map(
    (person) => person.personId,
  );
  const rows = await env.DB.prepare(
    `SELECT email FROM people
      WHERE id IN (${personIds.map(() => "?").join(",")})`,
  )
    .bind(...personIds)
    .all<{ email: string | null }>();
  return rows.results
    .map((row) => normalise(row.email ?? ""))
    .filter(
      (email) => email && emailDeliveryIssue(email, "production") === null,
    );
}

export type EvaluationRecipientPolicy = {
  allows(address: string): boolean;
};

/**
 * Anyone holding the shared evaluation access code can act as an owner of the
 * dedicated evaluation organisation, so while evaluation mode is enabled that
 * organisation may email only the controlled evaluation mailboxes. Every other
 * organisation is unaffected (`null`).
 */
export async function evaluationRecipientPolicy(
  env: CloudflareEnvironment,
  organisationId: string,
): Promise<EvaluationRecipientPolicy | null> {
  if (!requireRuntimeMode(env).evaluation) return null;
  if (organisationId !== DEMO_ORGANISATION_ID) return null;
  const allowed = new Set([
    ...configuredControlledRecipients(env),
    ...(await fixtureMailboxes(env)),
  ]);
  return { allows: (address) => allowed.has(normalise(address)) };
}

export async function assertEvaluationRecipientAllowed(
  env: CloudflareEnvironment,
  organisationId: string,
  address: string,
) {
  const policy = await evaluationRecipientPolicy(env, organisationId);
  if (policy && !policy.allows(address)) {
    throw new EvaluationRecipientNotAllowedError(normalise(address));
  }
}

export const EVALUATION_CREDENTIALS_UNAVAILABLE_MESSAGE =
  "Evaluation sessions cannot create or manage API keys, webhook endpoints or external provider connections. Sign in with an ordinary Program Cue account to manage integrations.";

/**
 * Credentials and connections outlive the eight-hour evaluation session and
 * are not attributable to a person, so a shared-code persona cannot create
 * them. The error name carries "Permission" so command boundaries map it to a
 * 403 with this message.
 */
export class EvaluationCredentialPermissionError extends Error {
  constructor() {
    super(EVALUATION_CREDENTIALS_UNAVAILABLE_MESSAGE);
    this.name = "EvaluationCredentialPermissionError";
  }
}

export function assertNotEvaluationCredentialActor(
  viewer: Pick<Viewer, "evaluation">,
) {
  if (viewer.evaluation === true) {
    throw new EvaluationCredentialPermissionError();
  }
}
