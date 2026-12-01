import { Form, redirect, useRouteLoaderData } from "react-router";
import { BrandMark } from "~/components/brand-mark";
import { Button, ButtonLink } from "~/components/ui/button";
import { SponsorService } from "~/modules/sponsors/sponsor-service.server";
import type { ViewerRole } from "~/platform/auth/authorize.server";
import { requireAuthenticatedPerson } from "~/platform/auth/authorize.server";
import {
  chooseInitialEvent,
  clearCurrentEventCookie,
  currentEventCookie,
  listAuthorisedEvents,
  selectedEventId,
} from "~/platform/auth/current-event.server";
import { getCloudflareContext } from "~/platform/cloudflare-context";
import type { Route } from "./+types/home";

const landingPage: Record<ViewerRole, string> = {
  owner: "/admin/event",
  administrator: "/admin/event",
  committee_chair: "/admin/review",
  evaluator: "/review/workbench",
  speaker: "/participant/dashboard",
  submitter: "/participant/dashboard",
};

export async function loader({ request, context }: Route.LoaderArgs) {
  const { env } = getCloudflareContext(context);
  const events = await listAuthorisedEvents(request, env);
  if (events.length === 0) {
    const person = await requireAuthenticatedPerson(request, env);
    if ((await new SponsorService(env).listPortal(person)).length)
      return redirect("/sponsor");
    return { hasWorkspaceAccess: false as const };
  }
  const selected = selectedEventId(request, env);
  const eventId = selected ?? chooseInitialEvent(events, env.DEFAULT_EVENT_ID);
  if (!eventId) throw redirect("/events/select?returnTo=%2F");
  const event = events.find((candidate) => candidate.eventId === eventId);
  if (!event) {
    throw redirect("/events/select?returnTo=%2F", {
      headers: {
        "set-cookie": clearCurrentEventCookie(env),
        "cache-control": "private, no-store",
      },
    });
  }
  if (event.invitationPending) throw redirect("/events/select?returnTo=%2F");
  return redirect(landingPage[event.role], {
    headers: selected
      ? undefined
      : {
          "set-cookie": currentEventCookie(event.eventId, env),
          "cache-control": "private, no-store",
        },
  });
}

export const headers: Route.HeadersFunction = () => ({
  "cache-control": "private, no-store",
});

export default function Home({ loaderData }: Route.ComponentProps) {
  const rootData = useRouteLoaderData("root") as
    | { evaluation?: { name: string } | null }
    | undefined;
  if (loaderData.hasWorkspaceAccess) return null;
  const evaluation = Boolean(rootData?.evaluation);
  return (
    <main
      className="design-board"
      id="main"
      tabIndex={-1}
      style={{ minHeight: "100dvh", display: "grid", placeItems: "center" }}
    >
      <section
        className="card pad"
        style={{ width: "min(520px, calc(100vw - 32px))" }}
      >
        <div className="brand" style={{ color: "var(--ink)", padding: 0 }}>
          <BrandMark />
          <span>Program Cue</span>
        </div>
        <h1>No workspace access yet</h1>
        <p>
          {evaluation
            ? "This evaluation identity has no event membership yet. An organiser must invite the account before a private workspace can open."
            : "Your account is signed in, but it has not been granted access to an organisation or event."}
        </p>
        <p className="subtle">
          {evaluation
            ? "Return to the evaluation guide to switch persona. A published application link will not grant reviewer access."
            : "Open the invitation from your organiser, or use the application link to submit a proposal."}
        </p>
        {!evaluation && (
          <p>
            Organising a new event?{" "}
            <a href="mailto:support@programcue.com?subject=Organiser%20access">
              Request organiser access
            </a>
            .
          </p>
        )}
        <ButtonLink to="/sponsor">Sponsor invitations</ButtonLink>
        <Form method="post" action="/sign-out">
          {evaluation ? null : (
            <input type="hidden" name="returnTo" value="/" />
          )}
          <Button type="submit">
            {evaluation ? "Change persona" : "Sign out"}
          </Button>
        </Form>
      </section>
    </main>
  );
}
