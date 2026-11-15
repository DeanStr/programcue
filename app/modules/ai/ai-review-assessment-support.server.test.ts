import { describe, expect, it } from "vitest";

import { epochSeconds } from "./ai-review-assessment-support.server";

describe("AI assessment time source", () => {
  it("floors dates to epoch seconds and rejects invalid dates", () => {
    expect(epochSeconds(new Date(1_760_000_000_999))).toBe(1_760_000_000);
    expect(() => epochSeconds(new Date(Number.NaN))).toThrow(
      "AI assessment time source returned an invalid date.",
    );
  });
});
