import { z } from "zod";

import { readBoundedResponseJson } from "~/platform/http/read-response";
import {
  isTransientHttpStatus,
  parseRetryAfterSeconds,
} from "~/platform/operations/provider-retry";
import { bytesToBase64 } from "~/platform/security/bytes";
import type { EmailProvider, SendEmailInput } from "./email-provider";

const resendResponseSchema = z.object({ id: z.string().min(1).max(512) });
const PROVIDER_REQUEST_TIMEOUT_MS = 20_000;
const PROVIDER_RESPONSE_MAX_BYTES = 64 * 1_024;

export class ResendConfigurationError extends Error {
  constructor() {
    super("RESEND_API_KEY is required before email can be delivered.");
    this.name = "ResendConfigurationError";
  }
}

/**
 * `transient` marks failures that a bounded automatic retry may resolve:
 * network failures, timeouts, HTTP 408/429/5xx and Resend's
 * `concurrent_idempotent_requests` conflict. A different request under the
 * same idempotency key is never transient: Resend already holds an earlier
 * attempt whose outcome Program Cue cannot confirm.
 */
export class ResendDeliveryError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly transient = false,
    readonly retryAfterSeconds: number | null = null,
  ) {
    super(message);
    this.name = "ResendDeliveryError";
  }
}

export const RESEND_IDEMPOTENCY_CONFLICT_CODE = "invalid_idempotent_request";

export class ResendEmailProvider implements EmailProvider {
  readonly name = "resend" as const;
  constructor(
    private readonly apiKey: string | undefined,
    private readonly fetcher: typeof fetch = fetch,
    private readonly endpoint = "https://api.resend.com/emails",
  ) {}

  async send(input: SendEmailInput) {
    if (!this.apiKey?.trim()) throw new ResendConfigurationError();
    // Cloudflare runtime functions reject calls made with an arbitrary object
    // as their `this` receiver. Copy the injected fetch function before calling
    // it so a default global fetch is invoked with normal function semantics.
    const fetcher = this.fetcher;
    const requestBody = JSON.stringify({
      from: input.from,
      to: [input.to],
      subject: input.subject,
      html: input.html,
      text: input.text,
      ...(input.replyTo ? { reply_to: input.replyTo } : {}),
      ...(input.tags?.length ? { tags: input.tags } : {}),
      ...(input.attachments?.length
        ? {
            attachments: input.attachments.map((attachment) => ({
              filename: attachment.filename,
              content: bytesToBase64(
                new TextEncoder().encode(attachment.content),
              ),
              content_type: attachment.contentType,
            })),
          }
        : {}),
    });
    let response: Response;
    try {
      response = await fetcher(this.endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.apiKey}`,
          "content-type": "application/json",
          "idempotency-key": input.idempotencyKey,
        },
        signal: AbortSignal.timeout(PROVIDER_REQUEST_TIMEOUT_MS),
        body: requestBody,
      });
    } catch (error) {
      // The request may or may not have reached Resend. A retry with the same
      // idempotency key and body returns the original result instead of
      // sending twice, so a network failure or timeout is transient.
      throw new ResendDeliveryError(
        0,
        error instanceof Error && error.name === "TimeoutError"
          ? "REQUEST_TIMEOUT"
          : "NETWORK_ERROR",
        `Resend could not be reached: ${error instanceof Error ? error.message : String(error)}`.slice(
          0,
          500,
        ),
        true,
      );
    }
    const body = await readBoundedResponseJson(
      response,
      PROVIDER_RESPONSE_MAX_BYTES,
    ).catch(() => null);
    if (!response.ok) {
      const error =
        body && typeof body === "object"
          ? (body as Record<string, unknown>)
          : {};
      const code = String(error.name ?? error.code ?? "RESEND_ERROR").slice(
        0,
        128,
      );
      if (code === RESEND_IDEMPOTENCY_CONFLICT_CODE) {
        throw new ResendDeliveryError(
          response.status,
          code,
          "Resend already holds a different request under this delivery's idempotency key, so Program Cue cannot confirm whether an earlier attempt was delivered. Check the Resend dashboard before sending it again.",
        );
      }
      throw new ResendDeliveryError(
        response.status,
        code,
        String(
          error.message ?? `Resend returned HTTP ${response.status}.`,
        ).slice(0, 500),
        isTransientHttpStatus(response.status) ||
          code === "concurrent_idempotent_requests",
        parseRetryAfterSeconds(response.headers.get("retry-after")),
      );
    }
    const parsed = resendResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new ResendDeliveryError(
        response.status,
        "INVALID_PROVIDER_RESPONSE",
        "Resend accepted the request without returning a message id.",
        true,
      );
    }
    return { provider: this.name, messageId: parsed.data.id };
  }
}
