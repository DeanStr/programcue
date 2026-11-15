export class AiPermissionError extends Error {
  constructor(message = "You do not have permission to use this AI action.") {
    super(message);
    this.name = "AiPermissionError";
  }
}

export class AiContextTooLargeError extends Error {
  constructor() {
    super(
      "The authorised evidence is too large for this AI action. Narrow the requested record set before trying again.",
    );
    this.name = "AiContextTooLargeError";
  }
}

export class AiAssistantBusyError extends Error {
  constructor() {
    super(
      "The event assistant is unavailable while the evaluation fixture is resetting. Try again after the reset finishes.",
    );
    this.name = "AiAssistantBusyError";
  }
}

/** A durable AI usage ceiling was reached before any provider call. */
export class AiUsageLimitError extends Error {
  readonly status = 429;
  constructor(message: string) {
    super(message);
    this.name = "AiUsageLimitError";
  }
}

/**
 * An `AiProviderError` carries the upstream provider's own wording — request
 * ids, quota internals, model names — which is a diagnostic, not copy. What
 * the reader needs instead is whether waiting will help. HTTP status answers
 * that for provider responses, while `failureKind` distinguishes a transport
 * failure from a response that arrived but did not match the contract. The
 * original message stays in server logs and durable failure evidence.
 */
export function providerFailureMessage(error: unknown) {
  const status = (error as { status?: number | null }).status ?? null;
  const failureKind = (error as { failureKind?: unknown }).failureKind;
  if (status === 401 || status === 403)
    return "The AI provider rejected Program Cue's credentials. An organisation owner needs to check the provider settings for this organisation.";
  if (status === 404 || status === 422 || status === 400)
    return "The AI provider rejected the configured model or request. An organisation owner needs to review the provider and model selected for this organisation.";
  if (status === 413)
    return "This request is too large for the configured model. Ask about a smaller part of the event, or select a model with a larger context.";
  if (status === 429)
    return "The AI provider is rate limiting or has no quota left. Wait before trying again, or check the plan on your provider account.";
  if (
    failureKind === "transient" ||
    (status !== null && (status === 408 || status === 425 || status >= 500))
  )
    return "The AI provider is temporarily unavailable. Try again in a moment.";
  return "The AI provider returned a response Program Cue could not read. Report this if it keeps happening.";
}

const streamedAssistantErrorNames = new Set([
  "AiAssistantBusyError",
  "AiConfigurationError",
  "AiContextTooLargeError",
  "AiPermissionError",
  "AiToolPermissionError",
  "AiToolValidationError",
  "AiUsageLimitError",
  "ZodError",
]);

/** Reader-facing copy for a failure reported on the assistant stream. */
export function assistantStreamFailureMessage(error: unknown) {
  if (!(error instanceof Error))
    return "The assistant stream failed before producing a result.";
  if (error.name === "AiProviderError") return providerFailureMessage(error);
  return streamedAssistantErrorNames.has(error.name)
    ? error.message
    : "The assistant stream failed before producing a result.";
}

export class AiProposalNotFoundError extends Error {
  constructor() {
    super("The assistant proposal was not found in your current event.");
    this.name = "AiProposalNotFoundError";
  }
}

export class AiProposalStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AiProposalStateError";
  }
}
