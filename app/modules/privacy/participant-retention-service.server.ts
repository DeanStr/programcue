import type { ContextArguments } from "~/lib/context-arguments";
import type { AirtableProviderBoundary } from "~/modules/airtable/airtable-provider-boundary.server";
import { previewRetention } from "./participant-retention-analysis.server";
import { anonymiseExpiredParticipants } from "./participant-retention-execution.server";
import {
  createParticipantRetentionContext,
  type ParticipantRetentionContext,
} from "./participant-retention-foundation.server";

export {
  ParticipantRetentionAccessError,
  ParticipantRetentionConfirmationError,
  ParticipantRetentionStateError,
} from "./participant-retention-foundation.server";

export class ParticipantRetentionService {
  private readonly context: ParticipantRetentionContext;

  constructor(
    env: CloudflareEnvironment,
    dependencies: { airtable?: AirtableProviderBoundary } = {},
  ) {
    this.context = createParticipantRetentionContext(env, dependencies);
  }

  preview(...args: ContextArguments<typeof previewRetention>) {
    return previewRetention(this.context, ...args);
  }

  anonymiseExpiredParticipants(
    ...args: ContextArguments<typeof anonymiseExpiredParticipants>
  ) {
    return anonymiseExpiredParticipants(this.context, ...args);
  }
}
