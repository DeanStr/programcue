import type { ContextArguments } from "~/lib/context-arguments";
import type { AirtableProviderBoundary } from "~/modules/airtable/airtable-provider-boundary.server";
import {
  cancel,
  confirm,
  confirmDraft,
  replayDraftConfirmation,
  schedule,
  testSend,
} from "./communication-delivery-actions.server";
import {
  type CommunicationDeliveryContext,
  createCommunicationDeliveryContext,
} from "./communication-delivery-foundation.server";
import {
  preview,
  previewCandidate,
} from "./communication-delivery-preview.server";

export class CommunicationDeliveryService {
  private readonly context: CommunicationDeliveryContext;

  constructor(
    env: CloudflareEnvironment,
    dependencies: { airtable?: AirtableProviderBoundary } = {},
  ) {
    this.context = createCommunicationDeliveryContext(env, dependencies);
  }

  preview(...args: ContextArguments<typeof preview>) {
    return preview(this.context, ...args);
  }

  previewCandidate(...args: ContextArguments<typeof previewCandidate>) {
    return previewCandidate(this.context, ...args);
  }

  confirm(...args: ContextArguments<typeof confirm>) {
    return confirm(this.context, ...args);
  }

  schedule(...args: ContextArguments<typeof schedule>) {
    return schedule(this.context, ...args);
  }

  confirmDraft(...args: ContextArguments<typeof confirmDraft>) {
    return confirmDraft(this.context, ...args);
  }

  replayDraftConfirmation(
    ...args: ContextArguments<typeof replayDraftConfirmation>
  ) {
    return replayDraftConfirmation(this.context, ...args);
  }

  testSend(...args: ContextArguments<typeof testSend>) {
    return testSend(this.context, ...args);
  }

  cancel(...args: ContextArguments<typeof cancel>) {
    return cancel(this.context, ...args);
  }
}
