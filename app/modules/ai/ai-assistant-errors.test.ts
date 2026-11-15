import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  AiUsageLimitError,
  assistantStreamFailureMessage,
  providerFailureMessage,
} from "./ai-assistant-errors";
import { AiProviderError } from "./openai-responses-provider.server";

describe("assistant provider failure copy", () => {
  it("offers a retry for transport failures without an HTTP status", () => {
    const error = new AiProviderError(
      "Provider connection failed.",
      null,
      null,
      {
        failureKind: "transient",
      },
    );

    expect(providerFailureMessage(error)).toBe(
      "The AI provider is temporarily unavailable. Try again in a moment.",
    );
  });

  it("does not present an invalid provider response as transient", () => {
    expect(
      providerFailureMessage(
        new AiProviderError("Provider response did not match the contract."),
      ),
    ).toBe(
      "The AI provider returned a response Program Cue could not read. Report this if it keeps happening.",
    );
  });
});

describe("assistant stream failure copy", () => {
  it("replaces the provider's own wording with sanitised copy", () => {
    const message = assistantStreamFailureMessage(
      new AiProviderError(
        "OpenAI request failed: quota exceeded for org-secret (req_123).",
        429,
        "req_123",
      ),
    );
    expect(message).toBe(
      "The AI provider is rate limiting or has no quota left. Wait before trying again, or check the plan on your provider account.",
    );
    expect(message).not.toContain("req_123");
  });

  it("passes through Program Cue's own reader-facing errors", () => {
    expect(
      assistantStreamFailureMessage(
        new AiUsageLimitError("You already have an AI request running."),
      ),
    ).toBe("You already have an AI request running.");
    expect(
      assistantStreamFailureMessage(
        z.string().min(2).safeParse("").error ?? new Error("unexpected"),
      ),
    ).toContain("Too small");
  });

  it("hides unexpected internal errors", () => {
    expect(
      assistantStreamFailureMessage(new Error("D1_ERROR: no such table")),
    ).toBe("The assistant stream failed before producing a result.");
  });
});
