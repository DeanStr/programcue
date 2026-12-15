import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useFetcher } from "react-router";
import {
  DraftRecoveryFeedback,
  DraftRecoveryStatus,
} from "~/components/draft-recovery-feedback";
import { Button, ButtonLink } from "~/components/ui/button";
import { CharacterCount } from "~/components/ui/character-count";
import {
  DomainStatusBadge,
  statusPresentation,
} from "~/components/ui/domain-status-badge";
import { ScopedStyle } from "~/components/ui/scoped-style";
import { requireValue } from "~/lib/required-value";
import type { ScheduleEditLock } from "~/modules/schedule/schedule-edit-lock";
import type {
  ScheduleSession,
  ScheduleWorkspace,
} from "~/modules/schedule/schedule-service.server";
import { useDraftRecovery } from "~/platform/drafts/draft-recovery";
import {
  CurrentPlannerLink,
  downloadRecovery,
  type EditorActionData,
  type EditorField,
  formatDate,
  formatTime,
  type OnPlannerRefresh,
  PausedScheduleExport,
  PersistenceStatus,
  type RecoveryScope,
  type ScheduleCalendarPreview,
  ScheduleOverwriteButton,
  ScheduleReadOnlyMarker,
  ScheduleSaveError,
  type SessionContentDraft,
  statusFor,
  useScheduleAutosave,
  useScheduleSaveFailure,
  useScheduleSaveWarnings,
  useScheduleServerCopy,
} from "./schedule-content-editor-shared";
import {
  scheduleTrackChoices,
  scheduleTrackLabel,
  UNASSIGNED_TRACK_LABEL,
} from "./schedule-planner-workspace-helpers";

export type SessionEditorRecord = {
  workspace: ScheduleWorkspace;
  session: ScheduleSession;
  calendarPreview: ScheduleCalendarPreview | null;
};

export type PendingSessionEditor = SessionEditorRecord & {
  keepOnSwitch: boolean;
};

type SessionContentEditorProps = SessionEditorRecord & {
  inspectorOpen: boolean;
  selected: boolean;
  replaced: boolean;
  onPending: (id: string, editor: PendingSessionEditor | null) => void;
  editLock: ScheduleEditLock;
  recoveryScope: RecoveryScope;
  onPlannerRefresh: OnPlannerRefresh;
};

function editorFormatLabel(
  formats: ScheduleWorkspace["sessionFormats"],
  key: string,
) {
  return (
    formats.find((format) => format.key === key)?.label ??
    `${key} (unavailable)`
  );
}

function trimTitle(current: SessionContentDraft) {
  return { ...current, title: current.title.trim() };
}

// Compare server baselines and local edits with the same title rule.
// A stored title can include padding even before anyone edits it.
function fingerprint(draft: SessionContentDraft) {
  return JSON.stringify(trimTitle(draft));
}

function useSessionContentEditorState({
  workspace,
  inspectorOpen,
  selected,
  replaced,
  onPending,
  session,
  editLock,
  recoveryScope,
  onPlannerRefresh,
  calendarPreview,
}: SessionContentEditorProps) {
  const version = workspace.version;
  const editable = editLock.editable;
  const initialDraft = useMemo<SessionContentDraft>(
    () => ({
      title: session.title,
      description: session.description,
      format: session.format,
      durationMinutes: session.durationMinutes,
      trackId: session.trackId,
      visibility: session.visibility,
      requiredResources: [...session.requiredResources],
    }),
    [session],
  );
  const [draft, setDraft] = useState(initialDraft);
  // Keep the text being typed intact until blur. Recovery, retries and
  // acknowledgements all use the same trimmed title as the server.
  const content = useMemo(() => trimTitle(draft), [draft]);
  const draftRef = useRef(content);
  const [savedFingerprint, setSavedFingerprint] = useState(() =>
    fingerprint(initialDraft),
  );
  const [serverRevision, setServerRevision] = useState(session.revision);
  const [scheduleRevision, setScheduleRevision] = useState(
    version?.revision ?? 0,
  );
  const [conflict, setConflict] = useState<{
    session: ScheduleSession;
    version: NonNullable<ScheduleWorkspace["version"]>;
  } | null>(null);
  const [saved, setSaved] = useState(false);
  const [surface, setSurface] = useState<"card" | "detail" | "calendar">(
    "card",
  );
  const [viewport, setViewport] = useState<"desktop" | "mobile">("desktop");
  const fetcher = useFetcher<EditorActionData>();
  const [handledData, setHandledData] = useState<EditorActionData>();
  const { reportWarning, warningNotice } = useScheduleSaveWarnings();
  const currentFingerprint = fingerprint(content);
  const {
    commandId,
    saveIdError,
    setFailure,
    serverError,
    retryable,
    saveBlocked,
  } = useScheduleSaveFailure(currentFingerprint, fetcher.state);
  // A pending save may already have committed. Even the prior baseline
  // needs local recovery through the render that processes the response.
  const pendingSave =
    retryable ||
    fetcher.state !== "idle" ||
    (!!fetcher.data && fetcher.data !== handledData);
  const dirty = currentFingerprint !== savedFingerprint || pendingSave;
  // The key covers the revisions as well as the content, including on retry.
  const operationRef = useRef<{
    key: string;
    scope: RecoveryScope;
    restoredAfterSubmit: boolean;
    payload: SessionContentDraft;
    sessionRevision: number;
    scheduleRevision: number;
    reviewedEventRevision?: number;
  } | null>(null);
  draftRef.current = content;
  const recoveryRevision = `${version?.id ?? "none"}:${serverRevision}:${scheduleRevision}`;
  const [restoredRevision, setRestoredRevision] = useState<string | null>(null);
  const recovery = useDraftRecovery({
    clearOnRevert: true,
    pauseOnDiscard: true,
    scope: {
      ...recoveryScope,
      recordType: "session_content",
      recordId: session.id,
    },
    serverRevision: restoredRevision ?? recoveryRevision,
    payload: content,
    dirty: dirty || !!conflict,
    onRestore: (payload, snapshotRevision) => {
      // Restoring browser text does not authorize replacing newer server data.
      // Replaying an older request cannot authorize a later restore.
      const pending = operationRef.current;
      if (pending) pending.restoredAfterSubmit = true;
      const stale = !!pending || snapshotRevision !== recoveryRevision;
      setRestoredRevision(stale ? snapshotRevision : null);
      if (version && (stale || !editable))
        setConflict((current) => current ?? { session, version });
      setDraft({
        ...payload,
        requiredResources: [...payload.requiredResources],
      });
      setSaved(false);
    },
    // A published schedule can still have local edits to review or export.
    enabled: !!version,
  });
  const { online } = recovery;
  const {
    loadingServer,
    readServer,
    loadServer,
    plannerChanged,
    loadError,
    loadDialog,
    loadButton,
    panel,
  } = useScheduleServerCopy(
    inspectorOpen && selected,
    recoveryScope,
    onPlannerRefresh,
    conflict?.version ?? null,
    replaced || fetcher.data?.plannerChanged === true,
    conflict?.session,
    workspace.event.revision,
  );
  // The local copy contains the latest edit, not the earlier request and
  // its idempotency key. Keep both until the server outcome is known.
  const keepOnSwitch =
    !!recovery.pendingChoice ||
    recovery.cleanupPending ||
    // A durable copy alone does not tell the operator that the save
    // failed or that an acknowledged commit needs follow-up.
    !!warningNotice ||
    !!serverError ||
    !!conflict ||
    pendingSave ||
    // A restore is an explicit choice. Preserve the restored editor
    // until the user can reselect it and resolve or save the edits.
    recovery.state === "restored" ||
    (dirty && (plannerChanged || recovery.state !== "saved"));
  const pendingEdits = keepOnSwitch || dirty || recovery.unresolved;
  useLayoutEffect(() => {
    onPending(
      session.id,
      pendingEdits
        ? { workspace, session, calendarPreview, keepOnSwitch }
        : null,
    );
    return () => onPending(session.id, null);
  }, [
    pendingEdits,
    keepOnSwitch,
    workspace,
    session,
    calendarPreview,
    onPending,
  ]);
  const idle = !loadingServer && fetcher.state === "idle";
  const canLoadServer = idle && !plannerChanged && !recovery.candidate;
  // A retry already has a key and must reuse it.
  const canSubmit =
    selected &&
    editable &&
    !!version &&
    online &&
    idle &&
    !plannerChanged &&
    !recovery.pendingChoice &&
    !loadDialog &&
    (retryable || !saveIdError);
  const submit = useCallback(
    (
      revisionOverride?:
        | { session: number; schedule: number; event: number }
        | "retry",
    ) => {
      if (!canSubmit) return;
      // Returning to the unresolved edit also retries it. The original
      // request can have committed even if its acknowledgement failed.
      const pending = operationRef.current;
      if (
        revisionOverride !== "retry" &&
        (revisionOverride !== undefined ||
          !pending ||
          fingerprint(pending.payload) !== fingerprint(draftRef.current))
      ) {
        const key = commandId();
        if (!key) return;
        operationRef.current = {
          key,
          scope: recoveryScope,
          restoredAfterSubmit: false,
          payload: draftRef.current,
          sessionRevision: revisionOverride?.session ?? serverRevision,
          scheduleRevision: revisionOverride?.schedule ?? scheduleRevision,
          reviewedEventRevision: revisionOverride?.event,
        };
      }
      const operation = requireValue(
        operationRef.current,
        "The submitted session is unavailable for retry.",
      );
      const { payload } = operation;
      const values = new FormData();
      values.set("intent", "save-session-content");
      values.set("personId", operation.scope.personId);
      values.set("eventId", operation.scope.eventId);
      values.set("scheduleVersionId", version.id);
      values.set("scheduleRevision", String(operation.scheduleRevision));
      values.set("sessionId", session.id);
      values.set("sessionRevision", String(operation.sessionRevision));
      if (operation.reviewedEventRevision !== undefined)
        values.set(
          "reviewedEventRevision",
          String(operation.reviewedEventRevision),
        );
      values.set("idempotencyKey", operation.key);
      values.set("title", payload.title);
      values.set("description", payload.description);
      values.set("format", payload.format);
      values.set("durationMinutes", String(payload.durationMinutes));
      values.set("trackId", payload.trackId ?? "");
      values.set("visibility", payload.visibility);
      for (const resource of payload.requiredResources)
        values.append("requiredResource", resource);
      setSaved(false);
      recovery.beginSubmission(payload);
      void fetcher.submit(values, { method: "post" });
    },
    [
      canSubmit,
      commandId,
      fetcher,
      recovery.beginSubmission,
      recoveryScope,
      scheduleRevision,
      serverRevision,
      session.id,
      version,
    ],
  );
  useScheduleAutosave({
    canSubmit,
    dirty,
    blocked: saveBlocked || (!!conflict && !retryable),
    recoveryState: recovery.state,
    verifySavedCopy: recovery.verifySavedCopy,
    changeToken: currentFingerprint,
    submit,
  });
  useEffect(() => {
    const result = fetcher.data;
    if (fetcher.state !== "idle" || !result || result === handledData) return;
    setHandledData(result);
    const submitted = requireValue(
      operationRef.current,
      "The submitted session is unavailable.",
    );
    const submittedToken = fingerprint(submitted.payload);
    if (
      result.ok &&
      result.intent === "save-session-content" &&
      result.sessionId === session.id
    ) {
      const nextRevision = requireValue(
        result.revision,
        "Required result.revision is unavailable.",
      );
      const nextScheduleRevision = requireValue(
        result.scheduleRevision,
        "Required result.scheduleRevision is unavailable.",
      );
      operationRef.current = null;
      setFailure(null);
      // Delivery is independent of whether this revision can be adopted.
      reportWarning(result.warning);
      // A newer session or schedule still needs an explicit resolution.
      // Keep the original revision guard and the recoverable local edit.
      if (
        submitted.restoredAfterSubmit ||
        (conflict &&
          (conflict.session.revision > nextRevision ||
            conflict.version.revision > nextScheduleRevision)) ||
        session.revision > nextRevision ||
        (version && version.revision > nextScheduleRevision)
      ) {
        void recovery.finishSubmission(null);
        return;
      }
      setRestoredRevision(null);
      setConflict(null);
      setServerRevision(nextRevision);
      setScheduleRevision(nextScheduleRevision);
      if (version?.id) {
        const current = submittedToken === fingerprint(draftRef.current);
        setSavedFingerprint(submittedToken);
        setSaved(current);
        void recovery.finishSubmission(session.id, {
          revision: `${version.id}:${nextRevision}:${nextScheduleRevision}`,
        });
      }
      return;
    }
    // A definitive rejection applies only to the submitted edit. Keep
    // an uncertain operation intact so retry can replay the same request.
    if (result.plannerChanged) {
      operationRef.current = null;
      void recovery.finishSubmission(null);
      setFailure(null);
      return;
    }
    const corrected =
      result.retryable === false && recovery.hasSubmissionEdits();
    if (result.retryable === false || result.conflict) {
      void recovery.finishSubmission(null);
      if (result.retryable === false) operationRef.current = null;
      if (corrected) {
        setFailure(null);
        return;
      }
    }
    if (result.conflict && result.currentSession && result.currentVersion) {
      setConflict({
        session: result.currentSession,
        version: result.currentVersion,
      });
      setFailure(null);
      return;
    }
    setFailure({
      message: result.error ?? "Session content could not be saved.",
      submitted: result.retryable === false ? null : submittedToken,
      replay: false,
    });
  }, [
    conflict,
    fetcher.data,
    fetcher.state,
    handledData,
    recovery.finishSubmission,
    recovery.hasSubmissionEdits,
    reportWarning,
    setFailure,
    session.id,
    session.revision,
    version,
  ]);
  useEffect(() => {
    // Loading the version supplied by a conflict must not roll back to
    // older loader data while waiting for the next revalidation.
    if (session.revision <= serverRevision) return;
    if (fetcher.state !== "idle") return;
    // The result effect above has queued the acknowledged revision.
    // The loader may still describe the earlier conflict in this render.
    if (
      fetcher.data !== handledData &&
      fetcher.data?.ok === true &&
      fetcher.data.intent === "save-session-content" &&
      fetcher.data.sessionId === session.id &&
      typeof fetcher.data.revision === "number" &&
      fetcher.data.revision >= session.revision
    )
      return;
    if (dirty || conflict) {
      if (
        version &&
        (!conflict || session.revision > conflict.session.revision)
      )
        setConflict({ session, version });
      return;
    }
    operationRef.current = null;
    setFailure(null);
    setDraft(initialDraft);
    setSavedFingerprint(fingerprint(initialDraft));
    setServerRevision(session.revision);
    setScheduleRevision(version?.revision ?? 0);
    setSaved(false);
  }, [
    conflict,
    dirty,
    fetcher.data,
    fetcher.state,
    handledData,
    initialDraft,
    serverRevision,
    setFailure,
    session,
    version,
  ]);
  useEffect(() => {
    // A 409 can provide a newer version than the last loader response.
    if (!version || version.revision <= scheduleRevision) return;
    if (fetcher.state !== "idle") return;
    // The result effect above has queued the acknowledged revision.
    // The loader may still describe the earlier conflict in this render.
    if (
      fetcher.data !== handledData &&
      fetcher.data?.ok === true &&
      fetcher.data.intent === "save-session-content" &&
      fetcher.data.sessionId === session.id &&
      typeof fetcher.data.scheduleRevision === "number" &&
      fetcher.data.scheduleRevision >= version.revision
    )
      return;
    if (dirty || conflict) {
      if (!conflict || version.revision > conflict.version.revision)
        setConflict({ session, version });
      return;
    }
    operationRef.current = null;
    setFailure(null);
    setScheduleRevision(version.revision);
  }, [
    conflict,
    dirty,
    fetcher.data,
    fetcher.state,
    handledData,
    scheduleRevision,
    setFailure,
    session,
    version,
  ]);
  const inventory = useMemo(() => {
    const available = new Set(
      workspace.rooms.flatMap((room) => room.resources),
    );
    return [...new Set([...available, ...draft.requiredResources])]
      .sort()
      .map((resource) => ({ resource, available: available.has(resource) }));
  }, [workspace.rooms, draft.requiredResources]);
  const entry = workspace.entries.find((item) => item.sessionId === session.id);
  const room = entry
    ? workspace.rooms.find((candidate) => candidate.id === entry.roomId)
    : null;
  const status = statusFor({
    saveIdUnavailable: !!saveIdError,
    retryable,
    conflict: plannerChanged || Boolean(conflict),
    online,
    serverError,
    submitting: fetcher.state !== "idle",
    dirty,
    saved,
    recoveryState: recovery.state,
  });
  const acceptServer = () => {
    if (!conflict || !canLoadServer) return;
    void loadServer(recovery.clear, (schedule, current, refreshed) => {
      const server = requireValue(
        current,
        "The server session is unavailable.",
      );
      return {
        fields: compareFields(server, refreshed),
        apply() {
          void recovery.finishSubmission(null);
          const next = {
            title: server.title,
            description: server.description,
            format: server.format,
            durationMinutes: server.durationMinutes,
            trackId: server.trackId,
            visibility: server.visibility,
            requiredResources: [...server.requiredResources],
          } satisfies SessionContentDraft;
          setDraft(next);
          setSavedFingerprint(fingerprint(next));
          setServerRevision(server.revision);
          setScheduleRevision(schedule.revision);
          setRestoredRevision(null);
          setConflict(null);
          setFailure(null);
          setSaved(false);
          operationRef.current = null;
        },
      };
    });
  };
  const trackChoices = useMemo(
    () => scheduleTrackChoices(workspace.tracks),
    [workspace.tracks],
  );
  function retryFields() {
    return compareFields(
      requireValue(
        operationRef.current,
        "The submitted session is unavailable for retry.",
      ).payload,
    );
  }
  function compareFields(
    earlier: SessionContentDraft,
    metadata: ScheduleWorkspace = workspace,
  ): EditorField[] {
    const choices =
      metadata.tracks === workspace.tracks
        ? trackChoices
        : scheduleTrackChoices(metadata.tracks);
    const track = (id: string) => scheduleTrackLabel(choices, id, "comparison");
    return [
      ["Title", earlier.title, content.title],
      ["Description", earlier.description, draft.description],
      [
        "Format",
        earlier.format,
        draft.format,
        (value) => editorFormatLabel(metadata.sessionFormats, value),
      ],
      [
        "Duration in minutes",
        String(earlier.durationMinutes),
        String(draft.durationMinutes),
      ],
      ["Track", earlier.trackId ?? "", draft.trackId ?? "", track],
      ["Visibility", earlier.visibility, draft.visibility],
      [
        "Required resources",
        earlier.requiredResources.join("\n"),
        draft.requiredResources.join("\n"),
      ],
    ];
  }
  function overwriteFields(server: ScheduleSession) {
    const fields = compareFields(server);
    // Saving always returns the content to draft, even if all editable
    // values already match. Loading server content leaves approval intact.
    if (server.contentStatus !== "draft")
      fields.push([
        "Content status",
        statusPresentation("content", server.contentStatus).label,
        server.contentStatus === "approved"
          ? "Draft. Saving removes approval. Public sessions need approval before publication."
          : "Draft",
      ]);
    return fields;
  }
  function refreshComparison(show: (revision: string) => void) {
    // Track names and format labels can change without advancing the
    // schedule revision. Refresh them before describing the overwrite.
    void readServer((schedule, latest, refreshed) => {
      if (!latest || schedule.status !== "draft") return;
      show(
        `${schedule.revision}:${latest.revision}:${refreshed.event.revision}`,
      );
    });
  }
  const overwrite = () => {
    if (!conflict) return;
    const revisions = {
      session: conflict.session.revision,
      schedule: conflict.version.revision,
      event: workspace.event.revision,
    };
    submit(revisions);
  };
  return {
    workspace,
    session,
    calendarPreview,
    dirty,
    editable: editable && !loadingServer && !plannerChanged,
    saveIdError: editable && (dirty || conflict) ? saveIdError : null,
    editLock,
    draft,
    setDraft,
    serverError,
    retryable,
    retryFields,
    overwriteFields,
    trackChoices,
    warningNotice,
    conflict,
    setSaved,
    surface,
    setSurface,
    viewport,
    setViewport,
    recovery,
    submit,
    inventory,
    entry,
    room,
    status,
    acceptServer,
    plannerChanged,
    loadError,
    loadDialog,
    loadButton,
    panel,
    idle,
    canLoadServer,
    canSubmit,
    refreshComparison,
    overwrite,
  };
}

const SessionContentEditorContext = createContext<ReturnType<
  typeof useSessionContentEditorState
> | null>(null);

function useSessionContentEditorModel() {
  const model = useContext(SessionContentEditorContext);
  if (!model) throw new Error("Session content editor model is unavailable.");
  return model;
}

function SessionContentFieldsPanel() {
  const titleInput = useRef<HTMLInputElement>(null);
  const {
    workspace,
    session,
    editable,
    saveIdError,
    editLock,
    draft,
    setDraft,
    serverError,
    retryable,
    retryFields,
    overwriteFields,
    trackChoices,
    warningNotice,
    conflict,
    setSaved,
    recovery,
    submit,
    inventory,
    status,
    acceptServer,
    plannerChanged,
    loadError,
    loadDialog,
    loadButton,
    panel,
    idle,
    canLoadServer,
    canSubmit,
    refreshComparison,
    overwrite,
  } = useSessionContentEditorModel();
  return (
    <section
      className="schedule-inspector-panel"
      ref={panel}
      tabIndex={-1}
      aria-labelledby="session-content-title"
      data-testid="session-content-editor"
    >
      <div className="card-title">
        <div>
          <h2 id="session-content-title">Session editor</h2>
          <span className="schedule-editor-metadata">
            <DomainStatusBadge
              domain="content"
              status={session.contentStatus}
            />
            <span className="schedule-editor-revision">
              Revision {session.contentRevision}
            </span>
          </span>
        </div>
        <span className="row-actions right">
          <ButtonLink
            size="small"
            to={`/admin/content/sessions/${encodeURIComponent(session.id)}`}
          >
            Review history
          </ButtonLink>
          {status ? <PersistenceStatus {...status} /> : null}
          <DraftRecoveryStatus state={recovery.state} />
        </span>
      </div>
      {editLock.reason ? <ScheduleReadOnlyMarker /> : null}
      {loadDialog}
      {saveIdError}
      <DraftRecoveryFeedback recovery={recovery} disabled={!idle} />
      {serverError && !plannerChanged ? (
        <ScheduleSaveError
          editorInput={editable ? titleInput : panel}
          message={serverError}
          retryable={retryable}
          canSubmit={canSubmit}
          fields={retryFields}
          retry={() => submit("retry")}
        />
      ) : null}
      {warningNotice}
      {plannerChanged || conflict ? (
        <div className="validation-item error card pad mb" role="alert">
          <strong>Session-content conflict</strong>
          {loadError ? (
            <span>{loadError}</span>
          ) : conflict ? (
            <span>
              The server changed after this editor loaded. Compare the last
              known server title “{conflict.session.title}” with your local
              title “{draft.title}”.{" "}
              {retryable
                ? "Retry the same save to check whether it completed, or load the server version to discard your local edits."
                : "Choose which version to keep."}
            </span>
          ) : null}
          {recovery.candidate && !plannerChanged ? (
            <span>
              Restore or discard the browser copy before resolving this
              conflict.
            </span>
          ) : null}
          <span className="row-actions right">
            <Button
              size="small"
              type="button"
              onClick={() =>
                downloadRecovery(`${session.slug}-session-recovery.json`, draft)
              }
            >
              Export local edits
            </Button>
            {plannerChanged ? (
              <CurrentPlannerLink />
            ) : conflict ? (
              <>
                <Button
                  size="small"
                  type="button"
                  ref={loadButton}
                  disabled={!canLoadServer}
                  onClick={acceptServer}
                >
                  Load server version
                </Button>
                <ScheduleOverwriteButton
                  disabled={!canSubmit || retryable || !!recovery.candidate}
                  revision={`${conflict.version.revision}:${conflict.session.revision}:${workspace.event.revision}`}
                  refreshComparison={refreshComparison}
                  editorInput={editable ? titleInput : panel}
                  fields={overwriteFields(conflict.session)}
                  label="Save my version"
                  overwrite={overwrite}
                />
              </>
            ) : null}
          </span>
        </div>
      ) : null}
      <div className="grid grid-2">
        <label className="label">
          Title
          <input
            className="field"
            ref={titleInput}
            value={draft.title}
            maxLength={240}
            disabled={!editable}
            onChange={(event) => {
              setDraft((current) => ({
                ...current,
                title: event.target.value,
              }));
              setSaved(false);
            }}
            onBlur={() => setDraft(trimTitle)}
          />
        </label>
        <label className="label">
          Format
          <select
            className="select"
            value={draft.format}
            disabled={!editable}
            onChange={(event) => {
              const selected = workspace.sessionFormats.find(
                (format) => format.key === event.target.value,
              );
              setDraft((current) => ({
                ...current,
                format: event.target.value,
                durationMinutes:
                  current.format === event.target.value || !selected
                    ? current.durationMinutes
                    : selected.defaultDurationMinutes,
              }));
              setSaved(false);
            }}
          >
            {!workspace.sessionFormats.some(
              (format) => format.key === draft.format,
            ) ? (
              <option value={draft.format} disabled>
                {editorFormatLabel(workspace.sessionFormats, draft.format)}
              </option>
            ) : null}
            {workspace.sessionFormats.map((format) => (
              <option key={format.key} value={format.key}>
                {format.label}
              </option>
            ))}
          </select>
        </label>
        <label className="label span-2">
          Public description
          <textarea
            className="textarea"
            rows={5}
            maxLength={12_000}
            value={draft.description}
            disabled={!editable}
            onChange={(event) => {
              setDraft((current) => ({
                ...current,
                description: event.target.value,
              }));
              setSaved(false);
            }}
          />
          <CharacterCount value={draft.description} maximum={12_000} />
        </label>
        <label className="label">
          Duration (minutes)
          <input
            className="field"
            type="number"
            min={5}
            max={480}
            value={draft.durationMinutes}
            disabled={!editable}
            onChange={(event) => {
              setDraft((current) => ({
                ...current,
                durationMinutes: Number(event.target.value),
              }));
              setSaved(false);
            }}
          />
        </label>
        <label className="label">
          Track
          <select
            className="select"
            value={draft.trackId ?? ""}
            disabled={!editable}
            onChange={(event) => {
              setDraft((current) => ({
                ...current,
                trackId: event.target.value || null,
              }));
              setSaved(false);
            }}
          >
            <option value="">{UNASSIGNED_TRACK_LABEL}</option>
            {draft.trackId &&
            !trackChoices.some((track) => track.id === draft.trackId) ? (
              <option value={draft.trackId} disabled>
                {scheduleTrackLabel(trackChoices, draft.trackId, "preview")}
              </option>
            ) : null}
            {trackChoices.map((track) => (
              <option key={track.id} value={track.id}>
                {track.label}
              </option>
            ))}
          </select>
        </label>
        <label className="label">
          Visibility
          <select
            className="select"
            value={draft.visibility}
            disabled={!editable}
            onChange={(event) => {
              setDraft((current) => ({
                ...current,
                visibility: event.target
                  .value as SessionContentDraft["visibility"],
              }));
              setSaved(false);
            }}
          >
            <option value="public">Public</option>
            <option value="private">Private</option>
            <option value="hidden">Hidden</option>
          </select>
        </label>
        <fieldset className="stack">
          <legend className="label">Required resources</legend>
          {inventory.length ? (
            inventory.map(({ resource, available }) => (
              <label className="toggle" key={resource}>
                <input
                  type="checkbox"
                  checked={draft.requiredResources.includes(resource)}
                  disabled={!editable}
                  onChange={(event) => {
                    setDraft((current) => ({
                      ...current,
                      requiredResources: event.target.checked
                        ? [...current.requiredResources, resource]
                        : current.requiredResources.filter(
                            (candidate) => candidate !== resource,
                          ),
                    }));
                    setSaved(false);
                  }}
                />{" "}
                {resource}
                {available ? null : " (unavailable, remove before saving)"}
              </label>
            ))
          ) : (
            <span className="help">No room resources are configured.</span>
          )}
        </fieldset>
      </div>
    </section>
  );
}

function SessionContentPreviewPanel() {
  const {
    workspace,
    session,
    calendarPreview,
    trackChoices,
    draft,
    surface,
    setSurface,
    viewport,
    setViewport,
    entry,
    room,
  } = useSessionContentEditorModel();
  return (
    <section
      className="schedule-inspector-panel"
      aria-labelledby="content-preview-title"
      data-testid="session-content-preview"
    >
      <div className="card-title">
        <div>
          <span className="pc-page-eyebrow">Isolated live preview</span>
          <h2 id="content-preview-title">Session card and detail</h2>
        </div>
        <fieldset className="pc-segmented" aria-label="Preview width">
          {(["desktop", "mobile"] as const).map((option) => (
            <button
              type="button"
              aria-pressed={viewport === option}
              key={option}
              onClick={() => setViewport(option)}
            >
              {option[0].toUpperCase() + option.slice(1)}
            </button>
          ))}
        </fieldset>
      </div>
      <fieldset className="pc-segmented mb" aria-label="Preview surface">
        {(["card", "detail", "calendar"] as const).map((option) => (
          <button
            type="button"
            aria-pressed={surface === option}
            key={option}
            onClick={() => setSurface(option)}
          >
            {option === "card"
              ? "Session card"
              : option === "detail"
                ? "Session detail"
                : "Calendar"}
          </button>
        ))}
      </fieldset>
      <ScopedStyle
        as="div"
        className="card pad"
        values={{ borderColor: workspace.event.brandAccent }}
        data-preview-viewport={viewport}
      >
        {surface === "card" ? (
          <article>
            <span className="pill">
              {editorFormatLabel(workspace.sessionFormats, draft.format)}
            </span>
            <h3>{draft.title || "Untitled session"}</h3>
            <p className="help">
              {session.speakerNames.join(", ") || "Speaker to be announced"}
            </p>
            <strong>
              {entry
                ? `${formatDate(entry.startsAt, workspace.event.timezone)} · ${formatTime(entry.startsAt, workspace.event.timezone)}`
                : `${draft.durationMinutes} minutes · not scheduled`}
            </strong>
          </article>
        ) : surface === "detail" ? (
          <article>
            <span className="pill">Session detail</span>
            <h2>{draft.title || "Untitled session"}</h2>
            <p>{draft.description || "No public description yet."}</p>
            <dl>
              <div>
                <dt>Speakers</dt>
                <dd>{session.speakerNames.join(", ") || "To be announced"}</dd>
              </div>
              <div>
                <dt>Track</dt>
                <dd>
                  {scheduleTrackLabel(trackChoices, draft.trackId, "preview")}
                </dd>
              </div>
              <div>
                <dt>Visibility</dt>
                <dd>
                  {draft.visibility === "public"
                    ? "Public"
                    : draft.visibility === "private"
                      ? "Private"
                      : "Hidden"}
                </dd>
              </div>
            </dl>
          </article>
        ) : (
          <article>
            <span className="pill">Generated invitation data</span>
            <h2>{draft.title || "Untitled session"}</h2>
            <p>{draft.description || "No description."}</p>
            <p>
              {entry
                ? `${formatDate(entry.startsAt, workspace.event.timezone)} · ${formatTime(entry.startsAt, workspace.event.timezone)}–${formatTime(entry.endsAt, workspace.event.timezone)}`
                : "Schedule the session to generate invitation data."}
            </p>
            <p>
              {room?.name ?? "Room to be assigned"} · {workspace.event.timezone}
            </p>
            {calendarPreview ? (
              <details>
                <summary>
                  View the exact calendar file speakers will receive
                </summary>
                <pre className="code-block">{calendarPreview.ics}</pre>
                <Button
                  size="small"
                  type="button"
                  onClick={() => {
                    const blob = new Blob([calendarPreview.ics], {
                      type: "text/calendar;charset=utf-8",
                    });
                    const href = URL.createObjectURL(blob);
                    const link = document.createElement("a");
                    link.href = href;
                    link.download = `${session.slug}-preview.ics`;
                    link.click();
                    URL.revokeObjectURL(href);
                  }}
                >
                  Download generated ICS
                </Button>
              </details>
            ) : null}
          </article>
        )}
      </ScopedStyle>
    </section>
  );
}

export function SessionContentEditor(props: SessionContentEditorProps) {
  const model = useSessionContentEditorState(props);
  const pausedExport =
    model.dirty || model.conflict || model.recovery.state === "restored" ? (
      <PausedScheduleExport
        label={`Export session edits for ${model.session.title}`}
        filename={`${model.session.slug}-session-recovery.json`}
        value={model.draft}
      />
    ) : null;
  if (!props.selected) {
    const { session, recovery, dirty, conflict, draft, plannerChanged, idle } =
      model;
    const heading =
      model.warningNotice &&
      !dirty &&
      !conflict &&
      recovery.state !== "restored"
        ? `Save result for ${session.title}`
        : `Recover edits for ${session.title}`;
    return (
      <section className="schedule-inspector-panel" aria-label={heading}>
        <h2>{heading}</h2>
        {pausedExport}
        {model.warningNotice}
        {model.serverError && !model.retryable ? (
          <div className="validation-item error mb" role="alert">
            <strong>Save rejected</strong>
            <span>
              {model.serverError} Select this session again to correct the edit.
            </span>
          </div>
        ) : null}
        {conflict && !plannerChanged && !model.retryable ? (
          <p role="alert">
            Session content has changed. Select this session again to resolve
            the conflict.
          </p>
        ) : null}
        <DraftRecoveryStatus state={recovery.state} />
        <DraftRecoveryFeedback recovery={recovery} disabled={!idle} />
        {model.retryable && !plannerChanged ? (
          <p role="status">
            Save unconfirmed. Select this session again to retry.
          </p>
        ) : null}
        {dirty || conflict || recovery.state === "restored" ? (
          <>
            <p>{draft.title}</p>
            <Button
              size="small"
              type="button"
              onClick={() =>
                downloadRecovery(`${session.slug}-session-recovery.json`, draft)
              }
            >
              Export local edits
            </Button>
          </>
        ) : null}
        {plannerChanged ? <CurrentPlannerLink /> : null}
      </section>
    );
  }
  return (
    <SessionContentEditorContext.Provider value={model}>
      {pausedExport}
      <SessionContentFieldsPanel />
      {!model.plannerChanged ? <SessionContentPreviewPanel /> : null}
    </SessionContentEditorContext.Provider>
  );
}
