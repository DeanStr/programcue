import { describe, expect, it } from "vitest";

import {
  exhaustedProviderRetryMessage,
  isTransientHttpStatus,
  PROVIDER_RETRY_MAX_ATTEMPTS,
  PROVIDER_RETRY_MAX_DELAY_SECONDS,
  parseRetryAfterSeconds,
  providerRetryDelaySeconds,
  transientProviderFailure,
} from "./provider-retry";

describe("provider retry policy", () => {
  it("retries only timeouts, rate limits and server failures", () => {
    expect([408, 429, 500, 502, 503].map(isTransientHttpStatus)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(
      [400, 401, 403, 404, 409, 410, 422].map(isTransientHttpStatus),
    ).toEqual([false, false, false, false, false, false, false]);
  });

  it("parses Retry-After as delta seconds or an HTTP date", () => {
    const now = Date.parse("2026-11-14T12:00:00Z");
    expect(parseRetryAfterSeconds("120", now)).toBe(120);
    expect(parseRetryAfterSeconds("Sat, 14 Nov 2026 12:01:30 GMT", now)).toBe(
      90,
    );
    expect(parseRetryAfterSeconds("Sat, 14 Nov 2026 11:00:00 GMT", now)).toBe(
      0,
    );
    expect(parseRetryAfterSeconds("soon", now)).toBeNull();
    expect(parseRetryAfterSeconds(null, now)).toBeNull();
  });

  it("backs off exponentially, honours Retry-After and stops at the budget", () => {
    const delays = Array.from(
      { length: PROVIDER_RETRY_MAX_ATTEMPTS - 1 },
      (_, index) => providerRetryDelaySeconds(index + 1, null),
    );
    expect(delays).toEqual([5, 20, 80, 320]);
    expect(providerRetryDelaySeconds(1, 45)).toBe(45);
    expect(providerRetryDelaySeconds(3, 10)).toBe(80);
    expect(providerRetryDelaySeconds(PROVIDER_RETRY_MAX_ATTEMPTS, null)).toBe(
      null,
    );
    expect(
      providerRetryDelaySeconds(1, PROVIDER_RETRY_MAX_DELAY_SECONDS + 1),
    ).toBeNull();
    expect(
      exhaustedProviderRetryMessage(
        "Endpoint busy.",
        1,
        PROVIDER_RETRY_MAX_DELAY_SECONDS + 1,
      ),
    ).toContain("beyond the 600-second automatic retry window");
  });

  it("recognises marked transient errors and timeouts only", () => {
    const transient = Object.assign(new Error("rate limited"), {
      transient: true,
      retryAfterSeconds: 7,
    });
    expect(transientProviderFailure(transient)).toEqual({
      retryAfterSeconds: 7,
    });
    expect(
      transientProviderFailure(
        new DOMException("The operation timed out.", "TimeoutError"),
      ),
    ).toEqual({ retryAfterSeconds: null });
    expect(transientProviderFailure(new Error("invalid recipient"))).toBeNull();
    expect(transientProviderFailure("not an error")).toBeNull();
  });
});
