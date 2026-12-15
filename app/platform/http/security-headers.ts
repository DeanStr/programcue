import { resourceEmbedFrameOrigins } from "~/modules/resources/resource-embed-policy";
import {
  isScheduleReviewPreviewPath,
  scheduleReviewPreviewHeaders,
} from "~/modules/schedule/schedule-review-preview-http";
import type { CspNonces } from "~/platform/cloudflare-context";
import { requiresProductionSecurity } from "~/platform/runtime-environment.server";

export const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
  "cross-origin-opener-policy": "same-origin",
} as const;

function isPrivateWorkspacePath(pathname: string) {
  return (
    pathname === "/sponsor" ||
    pathname === "/sponsor.data" ||
    pathname.startsWith("/sponsor/") ||
    pathname === "/admin" ||
    pathname === "/admin.data" ||
    pathname.startsWith("/admin/") ||
    pathname === "/review" ||
    pathname === "/review.data" ||
    pathname.startsWith("/review/") ||
    pathname === "/participant" ||
    pathname === "/participant.data" ||
    pathname.startsWith("/participant/") ||
    pathname === "/apply" ||
    pathname === "/apply.data" ||
    pathname.startsWith("/apply/") ||
    pathname === "/events/select" ||
    pathname === "/events/select.data" ||
    pathname === "/ai/context" ||
    pathname === "/ai/context.data"
  );
}

export function applyPrivateWorkspaceCachePolicy(
  headers: Headers,
  pathname: string,
) {
  if (
    isPrivateWorkspacePath(pathname) ||
    isScheduleReviewPreviewPath(pathname)
  ) {
    headers.set("cache-control", "private, no-store");
  }
}

export function applyScheduleReviewPreviewHeaders(
  headers: Headers,
  pathname: string,
) {
  if (!isScheduleReviewPreviewPath(pathname)) return;
  for (const [name, value] of Object.entries(scheduleReviewPreviewHeaders())) {
    headers.set(name, value);
  }
  const csp = headers.get("content-security-policy");
  if (csp?.includes("frame-ancestors 'self'")) {
    headers.set(
      "content-security-policy",
      csp.replace("frame-ancestors 'self'", "frame-ancestors 'none'"),
    );
  }
}

// Pinned CSS emitted at runtime by Sonner (empty style, then toast sheet)
// and Scalar (its toast sheet and API theme). No arbitrary inline CSS.
const runtimeStyles = [
  "'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='",
  "'sha256-StEaX+se6YS7pqjzrzMIA0KaX9zF/8zAhvQXZAe5epY='",
  "'sha256-l/2OpPg0d+2VLTLgwjf5mQo2CYwHDEqdj5TjbfEyVJI='",
  "'sha256-T13Uev3xCax2N28XaoAE8DOzQZKvPp7ZQVAi1iRREjo='",
].join(" ");

// Only Scalar's two fixed scrollbar probes.
const scalarStyleAttributes = [
  "'sha256-im4bR8m0i9OTwS6FwAG4MKlk4URQdZkDu1Tx9kDpKNw='",
  "'sha256-v6FGbsebOHJ39qjwyswuNyhVylA7DHti/pqoiIvwbXQ='",
].join(" ");

function contentSecurityPolicy(
  resourceEmbedProviders: unknown,
  cspNonce: CspNonces,
) {
  const validNonce = /^[A-Za-z0-9_-]{16,128}$/u;
  if (
    !validNonce.test(cspNonce.script) ||
    !validNonce.test(cspNonce.style) ||
    cspNonce.script === cspNonce.style
  ) {
    throw new Error("A valid per-response CSP nonce is required.");
  }
  let origins: string[] = [];
  try {
    origins = resourceEmbedFrameOrigins(resourceEmbedProviders);
  } catch {
    // Runtime readiness reports invalid production configuration. Security
    // headers still fail closed while that error response is being produced.
  }
  const frameSources = [
    "'self'",
    "https://challenges.cloudflare.com",
    ...origins,
  ].join(" ");
  return `default-src 'self'; script-src 'self' 'nonce-${cspNonce.script}' https://challenges.cloudflare.com https://static.cloudflareinsights.com; script-src-attr 'none'; style-src 'self' 'nonce-${cspNonce.style}' ${runtimeStyles}; style-src-attr 'unsafe-hashes' ${scalarStyleAttributes}; img-src 'self' data: blob: https:; connect-src 'self' https://challenges.cloudflare.com https://*.r2.cloudflarestorage.com; font-src 'self'; frame-src ${frameSources}; object-src 'none'; base-uri 'self'; frame-ancestors 'self'; form-action 'self'`;
}

export function applySecurityHeaders(
  headers: Headers,
  environment: string | undefined,
  resourceEmbedProviders: unknown,
  cspNonce: CspNonces,
) {
  for (const [name, value] of Object.entries(SECURITY_HEADERS))
    headers.set(name, value);
  headers.set(
    "content-security-policy",
    contentSecurityPolicy(resourceEmbedProviders, cspNonce),
  );
  if (requiresProductionSecurity(environment)) {
    headers.set("strict-transport-security", "max-age=31536000");
  }
}
