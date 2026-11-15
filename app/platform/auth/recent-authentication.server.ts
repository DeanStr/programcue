import { redirect } from "react-router";

import { EVALUATION_CREDENTIALS_UNAVAILABLE_MESSAGE } from "~/platform/evaluation/evaluation-outbound-policy.server";
import type { Viewer } from "./authorize.server";

export const PRIVILEGED_AUTHENTICATION_MAX_AGE_SECONDS = 15 * 60;

/**
 * Step-up guards credential-creating actions (API keys and webhook
 * secrets). An evaluation persona is a shared access code rather than a
 * person, so it can never satisfy step-up; signing in again would not help
 * because the evaluation session takes precedence over ordinary auth.
 */
export function hasRecentAuthentication(viewer: Viewer, now = Date.now()) {
  if (viewer.evaluation) return false;
  if (viewer.demo) return true;
  const createdAt = viewer.authenticationCreatedAt;
  if (!(createdAt instanceof Date) || !Number.isFinite(createdAt.getTime())) {
    return false;
  }
  const age = now - createdAt.getTime();
  return age >= 0 && age <= PRIVILEGED_AUTHENTICATION_MAX_AGE_SECONDS * 1_000;
}

export function recentAuthenticationLocation(returnTo: string) {
  return `/sign-in?${new URLSearchParams({ returnTo, reauthenticate: "true" })}`;
}

export function requireRecentAuthentication(
  request: Request,
  viewer: Viewer,
  now = Date.now(),
) {
  if (viewer.evaluation) {
    throw new Response(EVALUATION_CREDENTIALS_UNAVAILABLE_MESSAGE, {
      status: 403,
      statusText: "Unavailable to evaluation sessions",
      headers: { "cache-control": "no-store" },
    });
  }
  if (hasRecentAuthentication(viewer, now)) return;
  const url = new URL(request.url);
  const returnTo = `${url.pathname}${url.search}`;
  throw redirect(recentAuthenticationLocation(returnTo), 303);
}
