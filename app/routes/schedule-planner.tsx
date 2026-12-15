import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  data,
  isRouteErrorResponse,
  type ShouldRevalidateFunctionArgs,
  useFetcher,
  useLocation,
  useOutletContext,
} from "react-router";
import { DialogsPaused } from "~/components/dialog";
import { ScheduleWorkspaceContext } from "~/components/schedule-content-editor-shared";
import {
  beginPlannerRead,
  isScheduleEntry,
  meetsPlannerMinimum,
  mergePlannerMinimum,
  needsAuthoritativeScheduleMoveRefresh,
  type PlannerRevisionMinimum,
  plannerRevisions,
} from "~/components/schedule-planner-optimistic";
import type { SchedulePlannerWorkspaceData } from "~/components/schedule-planner-panel-types";
import { SchedulePlannerWorkspace } from "~/components/schedule-planner-workspace";
import {
  isPositiveSafeInteger,
  isRecord,
  SCHEDULE_ACTION_INVALID_RESPONSE_MESSAGE,
} from "~/components/schedule-planner-workspace-helpers";
import { Button, ButtonLink } from "~/components/ui/button";
import {
  onlyClientSearchParametersChanged,
  SCHEDULE_SOURCE_CLIENT_SEARCH_PARAMETERS,
} from "~/lib/client-search-revalidation";
import { isTransientHttpStatus } from "~/platform/operations/provider-retry";
import type { Route } from "./+types/schedule-planner";
import type { AdminOutletContext } from "./admin-layout";

export { action, loader } from "./schedule-planner.server";

// Back and Forward change the browser URL before loaders run. Use the
// focus committed by the mounted router instead. Only the client layout
// effect sets this value, and it clears it when the planner unmounts.
type EditorCommit = { versionId: string; revision: number };
let mountedPlanner: {
  pathname: string;
  search: URLSearchParams;
  pendingCommit: RefObject<EditorCommit | null>;
  refreshFailed: boolean;
  onWorkspaceChange(): void;
} | null = null;

function isTransientFailure(request: Request, error: unknown) {
  if (
    request.signal.aborted ||
    (error instanceof Error && error.name === "AbortError")
  )
    return false;
  if (error instanceof Response || isRouteErrorResponse(error))
    return isTransientHttpStatus(error.status);
  return error instanceof Error;
}

export async function clientLoader({
  url,
  request,
  serverLoader,
}: Route.ClientLoaderArgs) {
  const clientReadOrder = beginPlannerRead();
  const mounted = mountedPlanner;
  const refreshingFocus =
    !!mounted &&
    mounted.search.get("session") === url.searchParams.get("session");
  let workspace: Awaited<ReturnType<typeof serverLoader>>;
  try {
    workspace = await serverLoader();
  } catch (error) {
    // A revalidation can race the editor's debounced local write. A
    // client-only filter leaves the same server workspace mounted.
    if (
      !mounted ||
      mounted !== mountedPlanner ||
      mounted.pathname !== url.pathname ||
      (mounted.search.toString() !== url.searchParams.toString() &&
        !onlyClientSearchParametersChanged(
          new URL(`${mounted.pathname}?${mounted.search}`, url.origin),
          url,
          SCHEDULE_SOURCE_CLIENT_SEARCH_PARAMETERS,
        )) ||
      !isTransientFailure(request, error)
    )
      throw error;
    return {
      refreshFailed: true as const,
      pathname: mounted.pathname,
      search: url.searchParams.toString(),
    };
  }
  if (workspace.sessionUnavailable && !refreshingFocus) {
    throw new Response("Schedule session not found in this event", {
      status: 404,
    });
  }
  return { ...workspace, clientReadOrder };
}

function advancesRevision(
  before: FormDataEntryValue | null,
  after: unknown,
): after is number {
  return (
    typeof before === "string" &&
    /^[1-9]\d*$/.test(before) &&
    isPositiveSafeInteger(after) &&
    after === Number(before) + 1
  );
}

// Replay returns the original revisions. Compare with the submitted
// operation even if the board has already moved on to another revision.
function confirmedEditorCommit(
  values: FormData,
  result: Record<string, unknown>,
): EditorCommit | null {
  const versionId = values.get("scheduleVersionId");
  if (
    result.ok !== true ||
    result.committed !== true ||
    result.intent !== values.get("intent") ||
    typeof versionId !== "string" ||
    !versionId ||
    result.scheduleVersionId !== versionId ||
    !advancesRevision(values.get("scheduleRevision"), result.scheduleRevision)
  )
    return null;
  if (
    result.intent === "save-session-content" &&
    (typeof result.sessionId !== "string" ||
      !result.sessionId ||
      result.sessionId !== values.get("sessionId") ||
      !advancesRevision(values.get("sessionRevision"), result.revision) ||
      !isPositiveSafeInteger(result.contentRevision) ||
      result.contentStatus !== "draft")
  )
    return null;
  return { versionId, revision: result.scheduleRevision };
}

// Identify placements from the request. An incomplete reply must never
// fall through as a generic success or expose another move's Undo.
function matchesPlacementRequest(values: FormData, result: unknown) {
  if (!isRecord(result) || result.intent !== "place") return false;
  if (result.committed !== true)
    return (
      result.ok === false &&
      typeof result.error === "string" &&
      !("placement" in result) &&
      !("undo" in result) &&
      !("message" in result)
    );
  const entry = result.placement;
  return (
    result.scheduleVersionId === values.get("scheduleVersionId") &&
    advancesRevision(values.get("scheduleRevision"), result.scheduleRevision) &&
    isScheduleEntry(entry) &&
    entry.sessionId === values.get("sessionId") &&
    entry.roomId === values.get("roomId") &&
    String(entry.startsAt) === values.get("startsAt") &&
    String(entry.endsAt) === values.get("endsAt")
  );
}

// Only the two editors retain an exact request for idempotent replay.
// A transport failure may follow a commit. Keep the editor mounted and
// preserve any refresh owed to an earlier confirmed save.
export async function clientAction({
  request,
  serverAction,
}: Route.ClientActionArgs) {
  const values = await request.clone().formData();
  const intent = values.get("intent");
  if (intent === "place") {
    const result = await serverAction();
    if (matchesPlacementRequest(values, result)) return result;
    return data(
      {
        ok: false,
        intent: "place" as const,
        error: SCHEDULE_ACTION_INVALID_RESPONSE_MESSAGE,
      },
      { status: 502 },
    );
  }
  if (intent !== "save-session-content" && intent !== "save-schedule-notes")
    return serverAction();

  const planner = mountedPlanner;
  const pending = planner?.pendingCommit;
  try {
    const result = await serverAction();
    if (isRecord(result)) {
      if (result.ok === false) {
        if ("workspaceChanged" in result && result.workspaceChanged === true)
          planner?.onWorkspaceChange();
        return result;
      }
      const commit = confirmedEditorCommit(values, result);
      if (commit) {
        if (
          pending &&
          (pending.current?.versionId !== commit.versionId ||
            pending.current.revision < commit.revision)
        )
          pending.current = commit;
        return result;
      }
    }
  } catch (error) {
    // React Router also delivers server exceptions as ordinary Errors.
    // No such rejection proves that the write did not commit. Leave
    // cancellations, redirects and permanent rejections to the router.
    if (!isTransientFailure(request, error)) throw error;
  }
  return data(
    {
      ok: false,
      intent,
      retryable: true,
      error:
        "The server did not confirm this save. Retry the same save to check whether it completed.",
    },
    { status: 503 },
  );
}

export const meta = () => [{ title: "Schedule planner · Program Cue" }];

export function shouldRevalidateScheduleMutation(
  actionResult: unknown,
  defaultShouldRevalidate: boolean,
) {
  if (!isRecord(actionResult)) return defaultShouldRevalidate;
  // A 409 normally skips the loader. An editor can discover an archive
  // without any change to the schedule revision.
  if (actionResult.plannerChanged === true) return true;
  // A stale placement can mean that another author published or replaced
  // the entire draft.
  if (
    actionResult.conflict === true &&
    (actionResult.intent === "place" ||
      (isRecord(actionResult.currentVersion) &&
        actionResult.currentVersion.status === "published"))
  )
    return true;
  if (actionResult.intent === "place")
    return (
      actionResult.skipRevalidation !== true ||
      needsAuthoritativeScheduleMoveRefresh(actionResult)
    );
  return defaultShouldRevalidate;
}

export function shouldRevalidate({
  currentUrl,
  nextUrl,
  defaultShouldRevalidate,
  formMethod,
  actionResult,
}: ShouldRevalidateFunctionArgs) {
  // A later action or search navigation can cancel a confirmed save's
  // loader, even when it would normally skip revalidation.
  if (mountedPlanner?.pendingCommit.current) return true;
  if (formMethod && formMethod.toUpperCase() !== "GET") {
    return shouldRevalidateScheduleMutation(
      actionResult,
      defaultShouldRevalidate,
    );
  }

  return onlyClientSearchParametersChanged(
    currentUrl,
    nextUrl,
    SCHEDULE_SOURCE_CLIENT_SEARCH_PARAMETERS,
  )
    ? mountedPlanner?.refreshFailed === true
    : defaultShouldRevalidate;
}

type PlannerScope = SchedulePlannerWorkspaceData["recoveryScope"];

function sameWorkspace(a: PlannerScope, b: PlannerScope) {
  return a.eventId === b.eventId && a.personId === b.personId;
}

function behindConfirmedSave(
  workspace: SchedulePlannerWorkspaceData,
  commit: EditorCommit | null,
) {
  return (
    !!commit &&
    workspace.version?.id === commit.versionId &&
    workspace.version.revision < commit.revision
  );
}

// Retry only this loader. A full router revalidation can fail in a parent
// route and discard the editor even though this route handled the failure.
function ScheduleRefreshError({
  scope,
  workspaceChanged,
  pendingCommit,
  minimum,
  onMixedRead,
  stale,
  exportRef,
  onRefresh,
}: {
  scope: PlannerScope;
  workspaceChanged: boolean;
  pendingCommit: RefObject<EditorCommit | null>;
  minimum: PlannerRevisionMinimum | null;
  onMixedRead(minimum: PlannerRevisionMinimum): void;
  stale: boolean;
  exportRef: (node: HTMLSpanElement | null) => void;
  onRefresh: (workspace: SchedulePlannerWorkspaceData) => void;
}) {
  const { pathname, search } = useLocation();
  const refresh = useFetcher<typeof clientLoader>();
  const retry = useRef<HTMLButtonElement>(null);
  const open = useRef<HTMLAnchorElement>(null);
  const refreshed =
    refresh.data && !("refreshFailed" in refresh.data) ? refresh.data : null;
  const changed =
    workspaceChanged ||
    (!!refreshed && !sameWorkspace(scope, refreshed.recoveryScope));
  // A read already in flight can predate an acknowledged write. Request
  // one fresh read, then keep the explicit retry if it is still behind.
  const attempted = useRef(false);
  useEffect(() => {
    if (
      stale &&
      !changed &&
      !attempted.current &&
      refresh.state === "idle" &&
      !refresh.data
    ) {
      attempted.current = true;
      void refresh.load(pathname + search);
    }
  }, [
    stale,
    changed,
    refresh.state,
    refresh.data,
    refresh.load,
    pathname,
    search,
  ]);
  useLayoutEffect(() => {
    if (refresh.state !== "idle") return;
    if (changed) open.current?.focus();
    else if (
      refreshed &&
      meetsPlannerMinimum(refreshed, minimum) &&
      !behindConfirmedSave(refreshed, pendingCommit.current)
    )
      onRefresh(refreshed);
    else {
      // A retry can advance one revision while still missing another.
      // Keep that evidence for the next retry without resuming editing.
      if (refreshed) onMixedRead(plannerRevisions(refreshed));
      retry.current?.focus();
    }
  }, [
    changed,
    refresh.state,
    refreshed,
    onRefresh,
    pendingCommit,
    minimum,
    onMixedRead,
  ]);
  if (changed)
    return (
      <div className="validation-item schedule-notice error mb" role="alert">
        <strong>Schedule workspace changed</strong>
        <span>
          Your event or account changed. Editing is paused and your edits remain
          open in this tab.
        </span>
        <ButtonLink
          ref={open}
          to="/admin/schedule"
          target="_blank"
          rel="noopener noreferrer"
        >
          Open current planner in a new tab
        </ButtonLink>
        <span className="row-actions" ref={exportRef} />
      </div>
    );
  return (
    <div className="validation-item schedule-notice error mb" role="alert">
      <strong>Schedule refresh failed</strong>
      <span>
        The displayed schedule may be out of date. Editing is paused. Your edits
        are still open in this tab.
      </span>
      <Button
        type="button"
        ref={retry}
        disabled={refresh.state !== "idle"}
        onClick={() => void refresh.load(pathname + search)}
      >
        Retry schedule refresh
      </Button>
      <span className="row-actions" ref={exportRef} />
    </div>
  );
}

export default function SchedulePlanner({ loaderData }: Route.ComponentProps) {
  const { pathname, search } = useLocation();
  const admin = useOutletContext<AdminOutletContext>();
  const pendingCommit = useRef<EditorCommit>(null);
  const [scopeChanged, setScopeChanged] = useState(false);
  const [minimum, setMinimum] = useState<PlannerRevisionMinimum | null>(null);
  const onMixedRead = useCallback((observed: PlannerRevisionMinimum) => {
    setMinimum((current) => mergePlannerMinimum(current, observed));
  }, []);
  const [exportTarget, setExportTarget] = useState<HTMLSpanElement | null>(
    null,
  );
  const [previous, setView] = useState({
    source: loaderData,
    workspace: loaderData,
    failed: false,
  });
  // Apply the incoming result before checking its location. Back or
  // Forward can load a new workspace after the previous URL failed.
  // A full refresh can change both loaders together. The original board
  // still owns any pending operations, corrections and browser copies.
  const workspaceChanged =
    scopeChanged ||
    (!("refreshFailed" in loaderData) &&
      (!sameWorkspace(admin, loaderData.recoveryScope) ||
        (!("refreshFailed" in previous.workspace) &&
          !sameWorkspace(
            previous.workspace.recoveryScope,
            loaderData.recoveryScope,
          ))));
  const stale =
    !("refreshFailed" in loaderData) &&
    behindConfirmedSave(loaderData, pendingCommit.current);
  const failed =
    "refreshFailed" in loaderData ||
    workspaceChanged ||
    stale ||
    !meetsPlannerMinimum(loaderData, minimum);
  const view =
    previous.source === loaderData
      ? previous
      : {
          source: loaderData,
          workspace: failed ? previous.workspace : loaderData,
          failed,
        };
  if (view !== previous) {
    setView(view);
    if (!workspaceChanged && !("refreshFailed" in loaderData)) {
      // The first read behind a confirmed save may already have seen
      // newer event settings or policies, even before a minimum exists.
      if (failed) onMixedRead(plannerRevisions(loaderData));
      else if (minimum) setMinimum(null);
    }
  }
  const refreshFailed = view.failed || !!minimum;
  useLayoutEffect(() => {
    mountedPlanner = {
      pathname,
      search: new URLSearchParams(search),
      pendingCommit,
      refreshFailed,
      onWorkspaceChange: () => setScopeChanged(true),
    };
    return () => {
      mountedPlanner = null;
    };
  }, [pathname, search, refreshFailed]);
  const version =
    "refreshFailed" in view.workspace ? null : view.workspace.version;
  useLayoutEffect(() => {
    const pending = pendingCommit.current;
    if (
      pending &&
      (version?.id !== pending.versionId ||
        version.revision >= pending.revision)
    )
      pendingCommit.current = null;
  }, [version]);
  if (
    "refreshFailed" in view.workspace ||
    // A link to this same URL creates a new history entry. Retain the
    // failed view only while the normalised destination still matches.
    (view.failed &&
      "refreshFailed" in view.source &&
      (pathname !== view.source.pathname ||
        new URLSearchParams(search).toString() !== view.source.search))
  )
    throw new Error("Schedule refresh failed.");
  const mismatched = !sameWorkspace(admin, view.workspace.recoveryScope);
  const paused = view.failed || workspaceChanged || mismatched || !!minimum;
  return (
    <>
      {paused ? (
        <ScheduleRefreshError
          scope={view.workspace.recoveryScope}
          pendingCommit={pendingCommit}
          minimum={minimum}
          onMixedRead={onMixedRead}
          stale={stale || !!minimum}
          workspaceChanged={workspaceChanged || mismatched}
          exportRef={setExportTarget}
          onRefresh={(workspace) => {
            setMinimum(null);
            setView({ source: loaderData, workspace, failed: false });
          }}
        />
      ) : null}
      <ScheduleWorkspaceContext
        value={{
          onWorkspaceChange: () => setScopeChanged(true),
          onMixedRead,
          exportTarget,
        }}
      >
        <DialogsPaused value={paused}>
          <SchedulePlannerWorkspace
            workspace={view.workspace}
            onPlannerRead={admin.updateScheduleSummary}
            refreshFailed={paused}
          />
        </DialogsPaused>
      </ScheduleWorkspaceContext>
    </>
  );
}
