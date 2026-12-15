import { Lock } from "lucide-react";
import {
  createContext,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useLocation } from "react-router";
import { Button, ButtonLink } from "~/components/ui/button";
import { ConfirmDialog } from "~/components/ui/confirm-dialog";
import {
  SCHEDULE_SOURCE_CLIENT_SEARCH_PARAMETERS,
  serverOwnedSearch,
} from "~/lib/client-search-revalidation";
import { requireValue } from "~/lib/required-value";
import type {
  ScheduleSession,
  ScheduleWorkspace,
} from "~/modules/schedule/schedule-service.server";
import type { DraftRecoveryState } from "~/platform/drafts/draft-recovery";
import {
  beginPlannerRead,
  type PlannerRevisionMinimum,
} from "./schedule-planner-optimistic";
import type { SchedulePlannerWorkspaceData } from "./schedule-planner-panel-types";

/* Which version froze the planner and how to unfreeze it are in the page
   header, beside Edit next version, which never scrolls away on desktop.
   Repeating either here just wrote the same facts again down a 320px column,
   so the marker carries only what the header cannot: that this control, the
   one under the pointer, is the frozen one. It stays per panel because the
   inspector body scrolls independently, and on mobile the header does scroll
   off. The board's marker also names the reason visibly, so a failed drag
   explains itself without hover; screen readers additionally hear the
   detail and remedy that the removed page-level bar used to state. */
export function ScheduleReadOnlyMarker({
  reason,
  description,
}: {
  reason?: string;
  description?: string;
}) {
  return (
    <p
      className="schedule-read-only-marker"
      data-testid="schedule-read-only-marker"
    >
      <Lock aria-hidden size={13} />
      Read-only
      {reason ? ` · ${reason}` : null}
      {description ? <span className="sr-only">. {description}</span> : null}
    </p>
  );
}

export type RecoveryScope = { eventId: string; personId: string };

export type ScheduleCalendarPreview = {
  payload: {
    uid: string;
    sequence: number;
    method: "REQUEST";
    title: string;
    description: string;
    location: string;
    startsAt: number;
    endsAt: number;
    organizerName: string;
    organizerEmail: string;
    attendeeName: string;
    attendeeEmail: string;
  };
  ics: string;
};

export type EditorActionData = {
  ok: boolean;
  intent?: string;
  error?: string;
  warning?: string | null;
  conflict?: boolean;
  plannerChanged?: boolean;
  retryable?: boolean;
  revision?: number;
  scheduleRevision?: number;
  contentRevision?: number;
  contentStatus?: ScheduleSession["contentStatus"];
  sessionId?: string;
  scheduleVersionId?: string;
  currentSession?: ScheduleSession | null;
  currentVersion?: ScheduleWorkspace["version"];
};

export type SessionContentDraft = Pick<
  ScheduleSession,
  | "title"
  | "description"
  | "format"
  | "durationMinutes"
  | "trackId"
  | "visibility"
  | "requiredResources"
>;

export type OnPlannerRefresh = (
  workspace: SchedulePlannerWorkspaceData,
) => boolean;

export const ScheduleWorkspaceContext = createContext<{
  onWorkspaceChange(): void;
  onMixedRead(minimum: PlannerRevisionMinimum): void;
  exportTarget: HTMLElement | null;
} | null>(null);

export function useScheduleWorkspace() {
  return requireValue(
    useContext(ScheduleWorkspaceContext),
    "Schedule workspace is unavailable.",
  );
}

// The planner is inert after a scope change. Render only local downloads
// in the notice outside it, using the editor that still owns each draft.
export function PausedScheduleExport({
  filename,
  label,
  value,
}: {
  filename: string;
  label: string;
  value: unknown;
}) {
  const { exportTarget } = useScheduleWorkspace();
  return exportTarget
    ? createPortal(
        <Button
          size="small"
          type="button"
          onClick={() => downloadRecovery(filename, value)}
        >
          {label}
        </Button>,
        exportTarget,
      )
    : null;
}

export function useScheduleServerCopy(
  active: boolean,
  scope: RecoveryScope,
  onPlannerRefresh: OnPlannerRefresh,
  version: ScheduleWorkspace["version"],
  replaced: boolean,
  session?: ScheduleSession,
  eventRevision?: number,
) {
  const { search } = useLocation();
  // Source filtering updates the URL locally and does not change the
  // record or server settings under comparison.
  const plannerSearch = serverOwnedSearch(
    search,
    SCHEDULE_SOURCE_CLIENT_SEARCH_PARAMETERS,
  );
  const { onWorkspaceChange } = useScheduleWorkspace();
  const [loadingServer, setLoadingServer] = useState(false);
  const [loadFailure, setLoadFailure] = useState<
    "changed" | "superseded" | "failed" | null
  >(null);
  const plannerChanged = replaced || loadFailure === "changed";
  const request = useRef<AbortController | null>(null);
  const loadButton = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const comparisonTrigger = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (loadingServer) return;
    const trigger = comparisonTrigger.current;
    comparisonTrigger.current = null;
    // Disabling a focused button moves focus to the body. A successful
    // comparison hands focus to its dialog and a replacement to its link.
    if (
      !trigger ||
      (loadFailure !== "failed" && loadFailure !== "superseded") ||
      document.activeElement !== document.body
    )
      return;
    if (trigger.isConnected && !trigger.disabled) trigger.focus();
    else panel.current?.focus();
  }, [loadingServer, loadFailure]);
  const [review, setReview] = useState<{
    revision: number;
    sessionRevision?: number;
    eventRevision: number;
    changes: EditorField[];
    accept: () => Promise<void>;
  } | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Cancel a pending read when navigation, workspace or conflict changes.
  useLayoutEffect(() => {
    // The inspector and background conflicts stay mounted. Leaving the
    // editor cancels an unconfirmed comparison, never a confirmed discard.
    if (!active) {
      comparisonTrigger.current = null;
      setReview(null);
    }
    setLoadFailure((reason) => (reason === "changed" ? reason : null));
    return () => request.current?.abort();
  }, [
    active,
    plannerSearch,
    scope.eventId,
    scope.personId,
    replaced,
    version?.id,
    version?.revision,
    session?.id,
    session?.revision,
  ]);

  async function readServer(
    receive: (
      version: NonNullable<ScheduleWorkspace["version"]>,
      session: ScheduleSession | null,
      workspace: SchedulePlannerWorkspaceData,
    ) => void,
  ) {
    if (!active || !version || request.current || review || plannerChanged)
      return;
    const trigger = document.activeElement;
    comparisonTrigger.current =
      trigger instanceof HTMLButtonElement && panel.current?.contains(trigger)
        ? trigger
        : null;
    const controller = new AbortController();
    request.current = controller;
    setLoadingServer(true);
    setLoadFailure(null);
    try {
      const query = new URLSearchParams(plannerSearch);
      // Keep navigation focus in this full workspace read. The loader
      // reports a resolved conflict without rejecting the editor refresh.
      query.set("eventId", scope.eventId);
      query.set("versionId", version.id);
      const clientReadOrder = beginPlannerRead();
      const response = await fetch(`/admin/schedule/editor?${query}`, {
        headers: { "X-Program-Cue-Person": scope.personId },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.any([
          controller.signal,
          AbortSignal.timeout(15000),
        ]),
      });
      if (controller.signal.aborted) return;
      if (response.status === 409) {
        const conflict: { reason: string } = await response.json();
        if (controller.signal.aborted) return;
        if (conflict.reason === "workspace_changed") onWorkspaceChange();
        else if (conflict.reason === "schedule_changed")
          setLoadFailure("changed");
        else throw new Error("Unrecognised schedule conflict.");
        return;
      }
      if (!response.ok) throw new Error("Schedule refresh failed.");
      const workspace: SchedulePlannerWorkspaceData = await response.json();
      if (controller.signal.aborted) return;
      workspace.clientReadOrder = clientReadOrder;
      if (
        workspace.recoveryScope.personId !== scope.personId ||
        workspace.recoveryScope.eventId !== scope.eventId
      ) {
        onWorkspaceChange();
        return;
      }
      const latest = session
        ? workspace.sessions.find((item) => item.id === session.id)
        : null;
      const current = workspace.version;
      if (
        !current ||
        current.id !== version.id ||
        current.versionNumber !== version.versionNumber ||
        !["draft", "published"].includes(current.status) ||
        (version.status === "published" && current.status !== "published") ||
        typeof current.notes !== "string" ||
        !Number.isSafeInteger(current.revision) ||
        current.revision < version.revision ||
        (session &&
          latest &&
          (latest.id !== session.id ||
            !Number.isSafeInteger(latest.revision) ||
            latest.revision < session.revision ||
            typeof latest.title !== "string" ||
            typeof latest.description !== "string" ||
            typeof latest.format !== "string" ||
            !Number.isSafeInteger(latest.durationMinutes) ||
            !(latest.trackId === null || typeof latest.trackId === "string") ||
            !["private", "public", "hidden"].includes(latest.visibility) ||
            !Array.isArray(latest.requiredResources) ||
            latest.requiredResources.some((item) => typeof item !== "string")))
      )
        throw new Error("The current schedule could not be verified.");
      if (!onPlannerRefresh(workspace)) {
        setLoadFailure("superseded");
        return;
      }
      if (session && !latest) {
        // An archived session cannot be loaded or overwritten. Keep the
        // old editor for export while refreshing the rest of the planner.
        setLoadFailure("changed");
        return;
      }
      receive(current, latest ?? null, workspace);
    } catch {
      if (!controller.signal.aborted) setLoadFailure("failed");
    } finally {
      request.current = null;
      setLoadingServer(false);
    }
  }

  function loadServer(
    clear: () => Promise<boolean>,
    prepare: (
      version: NonNullable<ScheduleWorkspace["version"]>,
      session: ScheduleSession | null,
      workspace: SchedulePlannerWorkspaceData,
    ) => {
      fields: EditorField[];
      apply(): void;
    },
  ) {
    return readServer((current, latest, workspace) => {
      const { fields, apply } = prepare(current, latest, workspace);
      setReview({
        revision: current.revision,
        sessionRevision: latest?.revision,
        eventRevision: workspace.event.revision,
        changes: fields.filter(([, server, local]) => server !== local),
        accept: async () => {
          // Keep the original conditional delete. A different browser copy
          // can arrive during the read or while the confirmation is open.
          if (await clear()) apply();
        },
      });
    });
  }
  const superseded =
    !!review &&
    (!version ||
      version.revision > review.revision ||
      (eventRevision !== undefined && eventRevision > review.eventRevision) ||
      (session &&
        review.sessionRevision !== undefined &&
        session.revision > review.sessionRevision));
  const loadDialog =
    active && review && !plannerChanged ? (
      <ConfirmDialog
        title="Load the server version?"
        description={
          superseded ? (
            "The server changed again. Cancel and load the latest version to review it."
          ) : (
            <>
              This discards your unsaved edits and removes their browser copy.
              {review.changes.length ? (
                <EditorChanges
                  changes={review.changes}
                  previousLabel="Server version"
                  currentLabel="Your edit"
                />
              ) : (
                " The fields already match the server version."
              )}
            </>
          )
        }
        confirmLabel="Discard and load"
        confirmDisabled={!!superseded}
        returnFocus={returnFocus}
        onCancel={() => {
          // A recovery copy from another tab can disable the opener.
          const opener = loadButton.current;
          returnFocus.current =
            opener && !opener.disabled ? opener : panel.current;
          setReview(null);
        }}
        onConfirm={() => {
          if (superseded) return;
          returnFocus.current = panel.current;
          setReview(null);
          setLoadingServer(true);
          void review.accept().finally(() => setLoadingServer(false));
        }}
      />
    ) : null;
  return {
    loadingServer,
    readServer,
    loadServer,
    plannerChanged,
    loadError: plannerChanged
      ? "The workspace, schedule or session has changed. These edits cannot be saved to the current planner. Export them before closing this tab."
      : loadFailure === "superseded"
        ? "The planner changed while the comparison was loading. Your local edits are still here. Try again."
        : loadFailure === "failed"
          ? "Could not load the current server version. Your local edits are still here. Try again."
          : null,
    loadDialog,
    loadButton,
    panel,
  };
}

export function CurrentPlannerLink() {
  const link = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (document.activeElement === document.body) link.current?.focus();
  }, []);
  return (
    <ButtonLink
      ref={link}
      size="small"
      to="/admin/schedule"
      target="_blank"
      rel="noopener noreferrer"
    >
      Open current planner in a new tab
    </ButtonLink>
  );
}

// Clearing a local draft can leave dirty text on screen. Only a new
// locally saved edit or an explicit restore may start a server autosave.
function canAutosave(state: DraftRecoveryState) {
  return state === "saved" || state === "restored";
}

// An edit clears a rejection. A lost acknowledgement stays unresolved
// until the operation completes, even if a pending replay is debounced away.
export function useScheduleSaveFailure(
  changeToken: string,
  fetcherState: string,
) {
  const [idFailed, setIdFailed] = useState(false);
  const commandId = useCallback(() => {
    try {
      return crypto.randomUUID();
    } catch {
      setIdFailed(true);
      return null;
    }
  }, []);
  const saveIdError =
    idFailed ||
    typeof crypto === "undefined" ||
    typeof crypto.randomUUID !== "function" ? (
      <div className="validation-item error mb" role="alert">
        <span>
          Secure editor save identifiers are unavailable. New changes cannot be
          saved to the server.
        </span>
        {idFailed ? (
          <Button size="small" type="button" onClick={() => setIdFailed(false)}>
            Retry save ID
          </Button>
        ) : null}
      </div>
    ) : null;
  const [failure, setFailure] = useState<{
    message: string;
    submitted: string | null;
    replay: boolean;
  } | null>(null);
  useEffect(() => {
    setFailure((previous) => {
      if (!previous || previous.submitted === null) return null;
      const replay = previous.submitted === changeToken;
      return previous.replay === replay ? previous : { ...previous, replay };
    });
  }, [changeToken]);
  return {
    commandId,
    saveIdError,
    setFailure,
    serverError: fetcherState === "idle" && failure ? failure.message : null,
    retryable: failure !== null && failure.submitted !== null,
    saveBlocked:
      !!failure && (!failure.replay || failure.submitted !== changeToken),
  };
}

export function useScheduleAutosave(input: {
  canSubmit: boolean;
  dirty: boolean;
  blocked: boolean;
  recoveryState: DraftRecoveryState;
  verifySavedCopy: () => Promise<boolean>;
  changeToken: string;
  submit: () => void;
}) {
  const {
    canSubmit,
    dirty,
    blocked,
    recoveryState,
    verifySavedCopy,
    changeToken,
    submit,
  } = input;
  // biome-ignore lint/correctness/useExhaustiveDependencies: The change token deliberately restarts the autosave debounce after each edit.
  useEffect(() => {
    if (!canSubmit || !dirty || blocked || !canAutosave(recoveryState)) return;
    let cancelled = false;
    const timer = window.setTimeout(async () => {
      if ((await verifySavedCopy()) && !cancelled && navigator.onLine) submit();
    }, 900);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    blocked,
    changeToken,
    dirty,
    canSubmit,
    recoveryState,
    verifySavedCopy,
    submit,
  ]);
}

export function downloadRecovery(filename: string, value: unknown) {
  const blob = new Blob([JSON.stringify(value, null, 2)], {
    type: "application/json",
  });
  const href = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = href;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(href);
}

export type EditorField = [
  label: string,
  previous: string,
  current: string,
  display?: (value: string) => string,
];

function EditorChanges({
  changes,
  previousLabel,
  currentLabel,
}: {
  changes: EditorField[];
  previousLabel: string;
  currentLabel: string;
}) {
  return changes.map(([label, previous, current, display]) => (
    <span className="pc-block pc-pre-wrap" key={label}>
      <strong className="pc-block">{label}</strong>
      <span className="pc-block">
        {previousLabel} — {display ? display(previous) : previous || "(empty)"}
      </span>
      <span className="pc-block">
        {currentLabel} — {display ? display(current) : current || "(empty)"}
      </span>
    </span>
  ));
}

export function ScheduleOverwriteButton({
  label,
  revision,
  disabled,
  editorInput,
  fields,
  refreshComparison,
  overwrite,
}: {
  label: string;
  revision: string;
  disabled: boolean;
  editorInput: RefObject<HTMLElement | null>;
  fields: EditorField[];
  refreshComparison?(show: (revision: string) => void): void;
  overwrite(): void;
}) {
  const opener = useRef<HTMLButtonElement>(null);
  const [reviewedRevision, setReviewedRevision] = useState<string | null>(null);
  const superseded = reviewedRevision !== null && reviewedRevision !== revision;
  const returnFocus = useRef<HTMLElement | null>(null);
  const changes = fields.filter(
    ([, previous, current]) => previous !== current,
  );
  return (
    <>
      <Button
        variant="primary"
        size="small"
        type="button"
        disabled={disabled}
        ref={opener}
        onClick={() => {
          if (refreshComparison) refreshComparison(setReviewedRevision);
          else setReviewedRevision(revision);
        }}
      >
        {label}
      </Button>
      {reviewedRevision !== null ? (
        <ConfirmDialog
          title="Save over the server version?"
          description={
            superseded ? (
              "The server changed again. Cancel and compare the latest version before saving."
            ) : changes.length ? (
              <>
                Your edits will replace these server values.
                <EditorChanges
                  changes={changes}
                  previousLabel="Server version"
                  currentLabel="Your edit"
                />
              </>
            ) : (
              "These fields already match the server version. Save to confirm this revision."
            )
          }
          confirmLabel="Save my changes"
          confirmDisabled={disabled || superseded}
          returnFocus={returnFocus}
          onCancel={() => {
            returnFocus.current = disabled
              ? editorInput.current
              : opener.current;
            setReviewedRevision(null);
          }}
          onConfirm={() => {
            if (disabled || superseded) return;
            returnFocus.current = editorInput.current;
            setReviewedRevision(null);
            overwrite();
          }}
        />
      ) : null}
    </>
  );
}

// A later successful save says nothing about an earlier failed delivery.
// Keep each distinct warning visible without repeating it on every autosave.
export function useScheduleSaveWarnings() {
  const [warnings, setWarnings] = useState<string[]>([]);
  const reportWarning = useCallback((warning: string | null | undefined) => {
    if (warning)
      setWarnings((current) =>
        current.includes(warning) ? current : [...current, warning],
      );
  }, []);
  const warningNotice = warnings.length
    ? warnings.map((warning) => (
        <div key={warning} className="validation-item warn mb" role="status">
          <span>{warning}</span>
          <Button
            type="button"
            size="small"
            onClick={() =>
              setWarnings((current) =>
                current.filter((item) => item !== warning),
              )
            }
          >
            Dismiss warning
          </Button>
        </div>
      ))
    : null;
  return { reportWarning, warningNotice };
}

export function ScheduleSaveError({
  message,
  retryable,
  canSubmit,
  editorInput,
  fields,
  retry,
}: {
  message: string;
  retryable: boolean;
  canSubmit: boolean;
  editorInput: RefObject<HTMLElement | null>;
  fields(): EditorField[];
  retry(): void;
}) {
  const [changes, setChanges] = useState<EditorField[] | null>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  return (
    <div className="validation-item error mb" role="alert">
      <strong>{retryable ? "Retry required" : "Save rejected"}</strong>
      <span>{message}</span>
      {retryable ? (
        <Button
          size="small"
          className="right"
          type="button"
          disabled={!canSubmit}
          onClick={() => {
            const changed = fields().filter(
              ([, submitted, current]) => submitted !== current,
            );
            if (changed.length) setChanges(changed);
            else retry();
          }}
        >
          Retry the same save
        </Button>
      ) : null}
      {changes ? (
        <ConfirmDialog
          title="Retry the earlier save?"
          description={
            <>
              This sends the earlier values again. Your current edits will need
              a separate save.
              <EditorChanges
                changes={changes}
                previousLabel="Earlier save"
                currentLabel="Current edit"
              />
            </>
          }
          confirmLabel="Retry earlier save"
          confirmDisabled={!canSubmit}
          returnFocus={returnFocus}
          onCancel={() => {
            // The editor provides a focusable target even after publication.
            returnFocus.current = canSubmit ? null : editorInput.current;
            setChanges(null);
          }}
          onConfirm={() => {
            if (!canSubmit) return;
            returnFocus.current = editorInput.current;
            setChanges(null);
            retry();
          }}
        />
      ) : null}
    </div>
  );
}

export function PersistenceStatus({
  label,
  tone,
}: {
  label: string;
  tone: "success" | "info" | "warning" | "danger";
}) {
  return (
    <span className={`status ${tone}`} role="status" aria-live="polite">
      {label}
    </span>
  );
}

export function statusFor(input: {
  saveIdUnavailable: boolean;
  conflict: boolean;
  online: boolean;
  serverError: string | null;
  retryable: boolean;
  submitting: boolean;
  dirty: boolean;
  saved: boolean;
  recoveryState: DraftRecoveryState;
}) {
  if (input.conflict) return { label: "Conflict", tone: "danger" as const };
  if (!input.online) return { label: "Offline", tone: "warning" as const };
  if (input.serverError)
    return {
      label: input.retryable ? "Retry required" : "Save rejected",
      tone: "danger" as const,
    };
  if (input.dirty && input.saveIdUnavailable && !input.submitting)
    return { label: "Autosave paused", tone: "warning" as const };
  if (input.recoveryState === "restored")
    return { label: "Restored", tone: "warning" as const };
  if (
    input.dirty &&
    !input.submitting &&
    input.recoveryState !== "saving" &&
    !canAutosave(input.recoveryState)
  )
    return { label: "Autosave paused", tone: "warning" as const };
  if (input.submitting || input.dirty)
    return { label: "Saving", tone: "info" as const };
  if (input.saved) return { label: "Saved", tone: "success" as const };
  return null;
}

export function formatTime(epoch: number, timezone: string) {
  return new Intl.DateTimeFormat("en", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: timezone,
  }).format(new Date(epoch * 1_000));
}

export function formatDate(epoch: number, timezone: string) {
  return new Intl.DateTimeFormat("en", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: timezone,
  }).format(new Date(epoch * 1_000));
}
