import { requireCurrentEventRole } from "~/platform/auth/current-event.server";
import { getCloudflareContext } from "~/platform/cloudflare-context";
import type { Route } from "./+types/schedule-editor";
import { loadSchedulePlanner } from "./schedule-planner.server";

function changed(reason: "workspace_changed" | "schedule_changed") {
  return Response.json(
    { reason },
    { status: 409, headers: { "Cache-Control": "private, no-store" } },
  );
}

// Read independently of router revalidation. A failed refresh must leave the
// unresolved command and local edits mounted in the planner.
export async function loader({ request, context }: Route.LoaderArgs) {
  const { env } = getCloudflareContext(context);
  const viewer = await requireCurrentEventRole(
    request,
    env,
    ["owner", "administrator"],
    "response",
  );
  const query = new URL(request.url).searchParams;
  if (
    query.get("eventId") !== viewer.eventId ||
    request.headers.get("X-Program-Cue-Person") !== viewer.personId
  )
    throw changed("workspace_changed");

  // Calendar invitations, placements and publication controls all depend
  // on the same revision as the editor. Refresh them as one workspace.
  const workspace = await loadSchedulePlanner(request, env, viewer, "editor");
  if (!workspace.version || workspace.version.id !== query.get("versionId"))
    throw changed("schedule_changed");

  return Response.json(workspace, {
    headers: { "Cache-Control": "private, no-store" },
  });
}
