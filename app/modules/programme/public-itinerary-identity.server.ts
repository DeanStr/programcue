import { createAuth } from "~/platform/auth/auth.server";
import {
  EVALUATION_ORGANISATION_ID,
  evaluationPersonForSession,
  readEvaluationSession,
} from "~/platform/evaluation/evaluation-session.server";
import { cookieValue } from "~/platform/http/request-cookie";
import { requireRuntimeMode } from "~/platform/runtime-environment.server";
import type { ItineraryIdentity } from "./public-itinerary-service.server";
import {
  signItineraryBrowserCookie,
  verifyItineraryBrowserCookie,
} from "./public-itinerary-token.server";

export const PUBLIC_ITINERARY_COOKIE = "program_cue_itinerary";
export const PRODUCTION_PUBLIC_ITINERARY_COOKIE =
  "__Host-program_cue_itinerary";

export function publicItineraryCookieName(production: boolean) {
  return production
    ? PRODUCTION_PUBLIC_ITINERARY_COOKIE
    : PUBLIC_ITINERARY_COOKIE;
}

export async function itineraryCookie(
  env: CloudflareEnvironment,
  token: string,
  requestUrl: string,
  now = Math.floor(Date.now() / 1_000),
) {
  const production = new URL(requestUrl).protocol === "https:";
  const secure = production ? "; Secure" : "";
  const signed = await signItineraryBrowserCookie(env, token, now);
  const lifetime = `; Expires=${new Date(signed.expiresAt * 1_000).toUTCString()}; Max-Age=${signed.expiresAt - now}`;
  return `${publicItineraryCookieName(production)}=${encodeURIComponent(signed.value)}; Path=/; HttpOnly; SameSite=Lax${lifetime}${secure}`;
}

async function readItineraryBrowserId(
  request: Request,
  env: CloudflareEnvironment,
) {
  const production = new URL(request.url).protocol === "https:";
  return verifyItineraryBrowserCookie(
    env,
    cookieValue(request, publicItineraryCookieName(production)),
  );
}

export async function publicItineraryIdentity(
  request: Request,
  env: CloudflareEnvironment,
  eventId: string,
): Promise<ItineraryIdentity> {
  const visitorToken = await readItineraryBrowserId(request, env);
  const runtime = requireRuntimeMode(env);
  if (runtime.demo) {
    return { personId: null, visitorToken };
  }
  if (runtime.evaluation) {
    const evaluationSession = await readEvaluationSession(request, env);
    if (evaluationSession) {
      if (!evaluationSession.identityKey) {
        return { personId: null, visitorToken };
      }
      const fixtureEvent = await env.DB.prepare(
        `SELECT 1 FROM events
          WHERE id = ? AND organisation_id = ?
            AND activation_status = 'active'`,
      )
        .bind(eventId, EVALUATION_ORGANISATION_ID)
        .first();
      if (!fixtureEvent) return { personId: null, visitorToken };
      const evaluationPerson = await evaluationPersonForSession(
        env,
        evaluationSession,
      );
      return {
        personId: evaluationPerson?.personId ?? null,
        visitorToken,
      };
    }
  }
  const session = await createAuth(env).api.getSession({
    headers: request.headers,
  });
  // An unproven email is not an identity; such a visitor stays anonymous.
  return {
    personId: session?.user.emailVerified ? session.user.id : null,
    visitorToken,
  };
}
