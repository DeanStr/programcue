/**
 * Bounded automatic retry for transient provider failures (HTTP 408, 429 and
 * 5xx responses, network failures and request timeouts). Permanent rejections
 * stay terminal. The first attempt is attempt 1; after
 * PROVIDER_RETRY_MAX_ATTEMPTS the failure is recorded as final.
 */
export const PROVIDER_RETRY_MAX_ATTEMPTS = 5;

/**
 * Automatic retries never wait longer than this. A provider that asks for a
 * longer pause gets an honest terminal failure that names its request instead
 * of an open-ended wait. Stalled-operation recovery waits longer than this
 * before it treats a queued operation as lost.
 */
export const PROVIDER_RETRY_MAX_DELAY_SECONDS = 600;

const PROVIDER_RETRY_BASE_DELAY_SECONDS = 5;

export function isTransientHttpStatus(status: number) {
  return status === 408 || status === 429 || status >= 500;
}

/** Parses an HTTP Retry-After value given in delta seconds or as an HTTP date. */
export function parseRetryAfterSeconds(
  value: string | null | undefined,
  nowMs = Date.now(),
) {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  if (/^\d{1,9}$/.test(trimmed)) return Number(trimmed);
  const date = Date.parse(trimmed);
  if (Number.isNaN(date)) return null;
  return Math.max(0, Math.ceil((date - nowMs) / 1_000));
}

export type TransientProviderFailure = { retryAfterSeconds: number | null };

/**
 * Provider adapters mark retryable failures with `transient: true` and an
 * optional `retryAfterSeconds`. Request timeouts are always transient. Every
 * other error is permanent.
 */
export function transientProviderFailure(
  error: unknown,
): TransientProviderFailure | null {
  if (!(error instanceof Error)) return null;
  const candidate = error as Error & {
    transient?: unknown;
    retryAfterSeconds?: unknown;
  };
  if (candidate.transient === true) {
    return {
      retryAfterSeconds:
        typeof candidate.retryAfterSeconds === "number" &&
        Number.isFinite(candidate.retryAfterSeconds) &&
        candidate.retryAfterSeconds >= 0
          ? candidate.retryAfterSeconds
          : null,
    };
  }
  return error.name === "TimeoutError" ? { retryAfterSeconds: null } : null;
}

/**
 * Returns the delay before the next automatic attempt after `attempt` failed
 * transiently, or null when the retry budget is spent or the provider asked
 * for a pause longer than PROVIDER_RETRY_MAX_DELAY_SECONDS.
 */
export function providerRetryDelaySeconds(
  attempt: number,
  retryAfterSeconds: number | null,
) {
  if (!Number.isInteger(attempt) || attempt < 1) return null;
  if (attempt >= PROVIDER_RETRY_MAX_ATTEMPTS) return null;
  const backoff = Math.min(
    PROVIDER_RETRY_MAX_DELAY_SECONDS,
    PROVIDER_RETRY_BASE_DELAY_SECONDS * 4 ** (attempt - 1),
  );
  const delay = Math.ceil(Math.max(backoff, retryAfterSeconds ?? 0));
  return delay > PROVIDER_RETRY_MAX_DELAY_SECONDS ? null : delay;
}

/** Explains why a transient failure is now final, for the recorded error. */
export function exhaustedProviderRetryMessage(
  message: string,
  attempt: number,
  retryAfterSeconds: number | null,
) {
  const reason =
    retryAfterSeconds !== null &&
    retryAfterSeconds > PROVIDER_RETRY_MAX_DELAY_SECONDS
      ? `The provider asked to retry after ${retryAfterSeconds} seconds, beyond the ${PROVIDER_RETRY_MAX_DELAY_SECONDS}-second automatic retry window.`
      : `Automatic retries stopped after ${attempt} attempts.`;
  return `${message} ${reason}`.slice(0, 2_000);
}
