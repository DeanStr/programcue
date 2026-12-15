import { useCallback, useState } from "react";
import {
  isRouteErrorResponse,
  Outlet,
  useLocation,
  useRevalidator,
  useRouteLoaderData,
} from "react-router";
import { AdminShell } from "~/components/admin-shell";
import { Button, ButtonLink } from "~/components/ui/button";
import { routeErrorCopy, routeErrorMessage } from "~/lib/route-error-copy";
import {
  type RouteErrorRecovery,
  routeErrorRecovery,
  sanitizeRouteErrorMessage,
  shouldOfferErrorRetry,
} from "~/lib/route-error-recovery";
import { AirtableProviderBoundary } from "~/modules/airtable/airtable-provider-boundary.server";
import {
  loadCurrentEventAdminShellContext,
  requireCurrentEventRole,
} from "~/platform/auth/current-event.server";
import { getCloudflareContext } from "~/platform/cloudflare-context";
import {
  CommandPaletteService,
  type RecentCommandRecord,
} from "~/platform/operations/command-palette-service.server";
import { SavedViewService } from "~/platform/operations/saved-view-service.server";
import type { Route } from "./+types/admin-layout";

export { shouldRevalidateScheduleParent as shouldRevalidate } from "~/modules/schedule/schedule-editor-revalidation";

function formatEventDateRange(startDate: string, endDate: string) {
  const start = new Date(`${startDate}T12:00:00Z`);
  const end = new Date(`${endDate}T12:00:00Z`);
  const month = new Intl.DateTimeFormat("en", {
    month: "short",
    timeZone: "UTC",
  });
  const day = new Intl.DateTimeFormat("en", {
    day: "numeric",
    timeZone: "UTC",
  });
  const year = new Intl.DateTimeFormat("en", {
    year: "numeric",
    timeZone: "UTC",
  });
  if (startDate === endDate)
    return `${month.format(start)} ${day.format(start)}, ${year.format(start)}`;
  if (
    start.getUTCFullYear() === end.getUTCFullYear() &&
    start.getUTCMonth() === end.getUTCMonth()
  ) {
    return `${month.format(start)} ${day.format(start)}–${day.format(end)}, ${year.format(end)}`;
  }
  return `${month.format(start)} ${day.format(start)} – ${month.format(end)} ${day.format(end)}, ${year.format(end)}`;
}

export function adminLayoutAllowedRoles(pathname: string) {
  return /^\/admin\/review(?:\.data$|\/|$)/u.test(pathname)
    ? (["owner", "administrator", "committee_chair"] as const)
    : (["owner", "administrator"] as const);
}

export function adminErrorReturn(
  status: number | null,
  adminContextLoaded: boolean,
  options: {
    pathname?: string;
    evaluation?: boolean;
    evaluationWorkspace?: RouteErrorRecovery | null;
  } = {},
) {
  return routeErrorRecovery({
    status,
    pathname: options.pathname ?? "/admin/command",
    evaluation: Boolean(options.evaluation),
    adminContextLoaded,
    evaluationWorkspace: options.evaluationWorkspace ?? null,
  });
}

const scheduleConflictsHref = "/admin/schedule?filter=conflicts";

export type AdminOutletContext = {
  eventId: string;
  personId: string;
  updateScheduleSummary: (
    count: number,
    recentRecords: RecentCommandRecord[],
  ) => void;
};

export async function loader({ request, context }: Route.LoaderArgs) {
  const { env } = getCloudflareContext(context);
  const pathname = new URL(request.url).pathname.replace(/\/$/, "");
  const allowedRoles = adminLayoutAllowedRoles(pathname);
  const viewer = await requireCurrentEventRole(request, env, allowedRoles);
  const commandPalette = new CommandPaletteService(env);
  const [shellContext, savedViews, recentRecords] = await Promise.all([
    loadCurrentEventAdminShellContext(env, viewer, allowedRoles),
    new SavedViewService(env).list(viewer),
    commandPalette.recent(viewer),
    new AirtableProviderBoundary(env).assertReadable(viewer),
  ]);
  const { event } = shellContext;

  return {
    event: {
      id: event.id,
      name: event.name,
      timezone: event.timezone,
      dates: formatEventDateRange(event.startDate, event.endDate),
      venue: event.venue,
      city: event.city,
    },
    eventOptions: shellContext.eventOptions,
    viewer: {
      personId: viewer.personId,
      name: viewer.name,
      email: viewer.email,
      role: viewer.role,
      demo: viewer.demo,
      canCreateEvents: shellContext.canCreateEvents,
    },
    commandPalette: {
      savedViews,
      recentRecords,
      organisationSearchAllowed: shellContext.canSearchOrganisation,
    },
    notifications:
      viewer.role === "committee_chair"
        ? []
        : [
            {
              label: "Overdue tasks",
              count: shellContext.notificationCounts.overdueTasks,
              href: "/admin/tasks?state=overdue",
              severity: "danger" as const,
            },
            {
              label: "Blocking schedule conflicts",
              count: shellContext.notificationCounts.scheduleConflicts,
              href: scheduleConflictsHref,
              severity: "danger" as const,
              detail: "Blocks publication until resolved",
            },
            {
              label: "Failed operations",
              count: shellContext.notificationCounts.failedOperations,
              href: "/admin/operations?status=failed",
              severity: "warning" as const,
            },
          ],
  };
}

export default function AdminLayout({ loaderData }: Route.ComponentProps) {
  const { notifications } = loaderData;
  // Editor saves refresh only the planner. Keep its count and activity
  // together until a fresh admin read replaces both.
  const [planner, setPlanner] = useState<{
    source: typeof notifications;
    count: number;
    recentRecords: RecentCommandRecord[];
  }>();
  const updateScheduleSummary = useCallback(
    (count: number, recentRecords: RecentCommandRecord[]) => {
      setPlanner({ source: notifications, count, recentRecords });
    },
    [notifications],
  );
  const currentNotifications =
    planner?.source === notifications
      ? notifications.map((item) =>
          item.href === scheduleConflictsHref
            ? { ...item, count: planner.count }
            : item,
        )
      : notifications;
  return (
    <AdminShell
      event={loaderData.event}
      eventOptions={loaderData.eventOptions}
      viewer={loaderData.viewer}
      notifications={currentNotifications.filter((item) => item.count > 0)}
      commandPalette={
        planner?.source === notifications
          ? {
              ...loaderData.commandPalette,
              recentRecords: planner.recentRecords,
            }
          : loaderData.commandPalette
      }
    >
      <Outlet
        context={
          {
            eventId: loaderData.event.id,
            personId: loaderData.viewer.personId,
            updateScheduleSummary,
          } satisfies AdminOutletContext
        }
      />
    </AdminShell>
  );
}

/**
 * A failure below this layout replaces the page, not the product. Without it
 * any loader throw fell through to the root boundary, which discards the whole
 * document — navigation, event context and all — for a recoverable error.
 */
export function ErrorBoundary({ error, loaderData }: Route.ErrorBoundaryProps) {
  const revalidator = useRevalidator();
  const location = useLocation();
  const rootData = useRouteLoaderData("root") as
    | {
        evaluation?: {
          name: string;
          workspace?: RouteErrorRecovery | null;
        } | null;
      }
    | undefined;

  const routeError = isRouteErrorResponse(error) ? error : null;
  const title = routeError
    ? routeErrorCopy(routeError.status).title
    : "This page could not load";
  const message = routeError
    ? sanitizeRouteErrorMessage(
        routeError.status,
        routeErrorMessage(routeError.status, routeError.data),
      )
    : "The page failed to load. Check your latest changes before trying again.";
  const errorReturn = adminErrorReturn(
    routeError?.status ?? null,
    Boolean(loaderData),
    {
      pathname: location.pathname,
      evaluation: Boolean(rootData?.evaluation),
      evaluationWorkspace: rootData?.evaluation?.workspace ?? null,
    },
  );
  const showRetry = shouldOfferErrorRetry(routeError?.status ?? null);

  const errorContent = (
    <section className="card pad pc-access-card">
      <h1 className="pc-access-heading">{title}</h1>
      <p className="subtle">{message}</p>
      <div className="page-actions mt">
        {showRetry ? (
          <Button
            disabled={revalidator.state === "loading"}
            onClick={() => revalidator.revalidate()}
            type="button"
          >
            {revalidator.state === "loading" ? "Retrying…" : "Try again"}
          </Button>
        ) : null}
        <ButtonLink variant="primary" to={errorReturn.href}>
          {errorReturn.label}
        </ButtonLink>
      </div>
    </section>
  );

  if (!loaderData) return errorContent;

  return (
    <AdminShell
      event={loaderData.event}
      eventOptions={loaderData.eventOptions}
      viewer={loaderData.viewer}
      notifications={loaderData.notifications.filter((item) => item.count > 0)}
      commandPalette={loaderData.commandPalette}
    >
      {errorContent}
    </AdminShell>
  );
}
