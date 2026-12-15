import { data } from "react-router";
import { ZodError, z } from "zod";
import { PersonDuplicateService } from "~/modules/people/person-duplicate-service.server";
import { requireCurrentEventRole } from "~/platform/auth/current-event.server";
import { getCloudflareContext } from "~/platform/cloudflare-context";
import {
  EvaluatorEmailAliasContextError,
  resolveEvaluatorEmailAlias,
} from "~/platform/evaluation/evaluator-email-alias.server";
import {
  RequestBodyTooLargeError,
  readBoundedText,
} from "~/platform/http/read-body";
import type { Route } from "./+types/admin-person-search";

function methodNotAllowed() {
  throw new Response("Method not allowed", {
    status: 405,
    headers: { allow: "POST" },
  });
}

export function loader() {
  return methodNotAllowed();
}

export async function action({ request, context }: Route.ActionArgs) {
  if (request.method !== "POST") methodNotAllowed();
  if (request.headers.get("origin") !== new URL(request.url).origin)
    throw new Response("Same-origin request required", { status: 403 });
  const { env } = getCloudflareContext(context);
  const viewer = await requireCurrentEventRole(
    request,
    env,
    ["owner", "administrator"],
    "response",
  );
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim() !==
    "application/x-www-form-urlencoded"
  ) {
    throw new Response("Expected form data", { status: 415 });
  }
  let query: string;
  try {
    const body = await readBoundedText(request, 4096);
    const params = new URLSearchParams(body);
    if (params.get("eventId") !== viewer.eventId)
      throw new Response("The current event changed. Reload the page.", {
        status: 409,
      });
    query = params.get("query")?.trim() ?? "";
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError)
      throw new Response("Search too long", { status: 413 });
    throw error;
  }
  try {
    const email = z.email().safeParse(query);
    const resolvedQuery = email.success
      ? (await resolveEvaluatorEmailAlias(env, viewer, email.data)).email
      : query;
    const matches = await new PersonDuplicateService(
      env,
    ).searchOrganisationPeople(viewer, resolvedQuery);
    return { query, matches };
  } catch (error) {
    if (error instanceof EvaluatorEmailAliasContextError) {
      return data(
        { query, matches: [], error: error.message },
        { status: 422 },
      );
    }
    if (error instanceof ZodError) {
      const issue = error.issues[0];
      if (!issue) throw error;
      return data(
        { query, matches: [], error: issue.message },
        { status: 400 },
      );
    }
    throw error;
  }
}
