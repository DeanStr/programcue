import { ZodError } from "zod";
import { ResourceContentError } from "~/modules/resources/resource-content";
import {
  ResourceEmbedConfigurationError,
  ResourceEmbedInputError,
} from "~/modules/resources/resource-embed-policy";
import {
  ApiError,
  apiFailure,
  apiSuccess,
  correlationId,
  readJson,
  requireIdempotencyKey,
  requireSameOrigin,
} from "~/platform/api/api.server";
import { ApiAdministrationCommandService } from "~/platform/api/api-administration-command-service.server";
import { apiAdministrationFamilySchema } from "~/platform/api/api-command-contract";
import { requireEventRole } from "~/platform/auth/authorize.server";
import {
  hasRecentAuthentication,
  recentAuthenticationLocation,
} from "~/platform/auth/recent-authentication.server";
import { getCloudflareContext } from "~/platform/cloudflare-context";
import { EVALUATION_CREDENTIALS_UNAVAILABLE_MESSAGE } from "~/platform/evaluation/evaluation-outbound-policy.server";
import { WebhookEndpointCredentialsErasedError } from "~/platform/operations/webhook-errors";
import type { Route } from "./+types/api-administration-command";

function commandError(error: unknown) {
  if (error instanceof ZodError) {
    return new ApiError(
      422,
      "VALIDATION_ERROR",
      "The administration command is invalid",
      error.issues,
    );
  }
  if (
    error instanceof ResourceContentError ||
    error instanceof ResourceEmbedInputError ||
    error instanceof ResourceEmbedConfigurationError
  ) {
    return new ApiError(422, "VALIDATION_ERROR", error.message);
  }
  if (error instanceof Response) {
    return new ApiError(
      error.status,
      error.status === 403
        ? "AUTH_FORBIDDEN"
        : error.status === 404
          ? "RESOURCE_NOT_FOUND"
          : "ADMINISTRATION_COMMAND_FAILED",
      error.statusText || "The administration command failed",
    );
  }
  if (error instanceof WebhookEndpointCredentialsErasedError) {
    return new ApiError(
      409,
      "WEBHOOK_ENDPOINT_CREDENTIALS_ERASED",
      error.message,
    );
  }
  if (
    error instanceof Error &&
    (error.name.includes("RevisionConflict") ||
      error.name.includes("StateError") ||
      error.name.includes("FinalError") ||
      error.name.includes("AlreadyActive") ||
      error.name.includes("NotFound"))
  ) {
    return new ApiError(
      error.name.includes("NotFound") ? 404 : 409,
      error.name.replace(/([a-z])([A-Z])/g, "$1_$2").toUpperCase(),
      error.message,
    );
  }
  if (
    error instanceof Error &&
    (error.name.includes("Permission") || error.name.includes("Authority"))
  ) {
    return new ApiError(403, "AUTH_FORBIDDEN", error.message);
  }
  if (
    error instanceof Error &&
    (error.name.includes("Configuration") ||
      error.name.includes("QueueUnavailable") ||
      error.name.includes("DeliveryError"))
  ) {
    return new ApiError(503, "DEPENDENCY_UNAVAILABLE", error.message, {
      committed:
        "committed" in error && (error as { committed?: unknown }).committed,
    });
  }
  return error;
}

export async function action({ request, params, context }: Route.ActionArgs) {
  const { env } = getCloudflareContext(context);
  const requestCorrelationId = correlationId(request);
  try {
    if (request.method.toUpperCase() !== "POST") {
      throw new ApiError(
        405,
        "METHOD_NOT_ALLOWED",
        "Administration commands require POST",
      );
    }
    requireSameOrigin(
      request,
      "Authenticated administration commands require an exact same-origin request",
    );
    if (!params.eventId) {
      throw new ApiError(404, "EVENT_NOT_FOUND", "Event not found");
    }
    const family = apiAdministrationFamilySchema.parse(params.family);
    const roles =
      family === "decisions"
        ? (["owner", "administrator", "committee_chair"] as const)
        : (["owner", "administrator"] as const);
    const viewer = await requireEventRole(
      request,
      env,
      params.eventId,
      [...roles],
      "response",
    );
    if (
      viewer.evaluation &&
      (family === "webhook-endpoints" ||
        (family === "integration-connections" && params.command === "connect"))
    ) {
      throw new ApiError(
        403,
        "EVALUATION_CREDENTIALS_UNAVAILABLE",
        EVALUATION_CREDENTIALS_UNAVAILABLE_MESSAGE,
      );
    }
    if (
      family === "webhook-endpoints" &&
      (params.command === "save" || params.command === "rotate-secret") &&
      !hasRecentAuthentication(viewer)
    ) {
      throw new ApiError(
        403,
        "RECENT_AUTHENTICATION_REQUIRED",
        "Sign in again before creating or rotating webhook credentials",
        {
          reauthenticationPath: recentAuthenticationLocation(
            "/admin/api?tab=webhooks",
          ),
        },
      );
    }
    const result = await new ApiAdministrationCommandService(env).execute(
      viewer,
      family,
      params.itemId,
      params.command,
      await readJson(request, 512_000),
      requireIdempotencyKey(request),
    );
    return apiSuccess({ result, correlationId: requestCorrelationId });
  } catch (error) {
    return apiFailure(
      commandError(error),
      request,
      env.APP_ENV ?? "unknown",
      requestCorrelationId,
    );
  }
}

export function loader({ request, context }: Route.LoaderArgs) {
  const { env } = getCloudflareContext(context);
  const response = apiFailure(
    new ApiError(
      405,
      "METHOD_NOT_ALLOWED",
      "Administration commands require POST",
    ),
    request,
    env.APP_ENV ?? "unknown",
  );
  response.headers.set("allow", "POST");
  return response;
}
