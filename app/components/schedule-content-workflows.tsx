import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useFetcher } from "react-router";
import {
  DraftRecoveryFeedback,
  DraftRecoveryStatus,
} from "~/components/draft-recovery-feedback";
import { Button } from "~/components/ui/button";
import { CharacterCount } from "~/components/ui/character-count";
import { requireValue } from "~/lib/required-value";
import {
  type ScheduleEditLock,
  scheduleEditLock,
} from "~/modules/schedule/schedule-edit-lock";
import type {
  ScheduleSession,
  ScheduleWorkspace,
} from "~/modules/schedule/schedule-service.server";
import { useDraftRecovery } from "~/platform/drafts/draft-recovery";
import {
  CurrentPlannerLink,
  downloadRecovery,
  type EditorActionData,
  type OnPlannerRefresh,
  PausedScheduleExport,
  PersistenceStatus,
  type RecoveryScope,
  type ScheduleCalendarPreview,
  ScheduleOverwriteButton,
  ScheduleReadOnlyMarker,
  ScheduleSaveError,
  statusFor,
  useScheduleAutosave,
  useScheduleSaveFailure,
  useScheduleSaveWarnings,
  useScheduleServerCopy,
} from "./schedule-content-editor-shared";
import {
  type PendingSessionEditor,
  SessionContentEditor,
  type SessionEditorRecord,
} from "./schedule-session-content-editor";

export type { ScheduleCalendarPreview } from "./schedule-content-editor-shared";

function ScheduleNotesEditor({
  active,
  workspace,
  replaced,
  onPending,
  editLock,
  recoveryScope,
  onPlannerRefresh,
}: {
  active: boolean;
  workspace: ScheduleWorkspace;
  replaced: boolean;
  onPending: (workspace: ScheduleWorkspace | null) => void;
  editLock: ScheduleEditLock;
  recoveryScope: RecoveryScope;
  onPlannerRefresh: OnPlannerRefresh;
}) {
  const version = workspace.version;
  const editable = editLock.editable;
  const [notes, setNotes] = useState(version?.notes ?? "");
  const notesRef = useRef(notes);
  const notesInput = useRef<HTMLTextAreaElement>(null);
  const [savedNotes, setSavedNotes] = useState(version?.notes ?? "");
  const [scheduleRevision, setScheduleRevision] = useState(
    version?.revision ?? 0,
  );
  const [conflict, setConflict] = useState<NonNullable<
    ScheduleWorkspace["version"]
  > | null>(null);
  const [saved, setSaved] = useState(false);
  const { reportWarning, warningNotice } = useScheduleSaveWarnings();
  const fetcher = useFetcher<EditorActionData>();
  const [handledData, setHandledData] = useState<EditorActionData>();
  const {
    commandId,
    saveIdError,
    setFailure,
    serverError,
    retryable,
    saveBlocked,
  } = useScheduleSaveFailure(notes, fetcher.state);
  // A pending save may already have committed. Even the prior baseline
  // needs local recovery through the render that processes the response.
  const dirty =
    notes !== savedNotes ||
    retryable ||
    fetcher.state !== "idle" ||
    (!!fetcher.data && fetcher.data !== handledData);
  const operationRef = useRef<{
    key: string;
    scope: RecoveryScope;
    restoredAfterSubmit: boolean;
    notes: string;
    scheduleRevision: number;
  } | null>(null);
  notesRef.current = notes;
  const recoveryRevision = `${version?.id ?? "none"}:${scheduleRevision}`;
  const [restoredRevision, setRestoredRevision] = useState<string | null>(null);
  const recovery = useDraftRecovery({
    clearOnRevert: true,
    pauseOnDiscard: true,
    scope: version
      ? {
          ...recoveryScope,
          recordType: "schedule_notes",
          recordId: version.id,
        }
      : null,
    serverRevision: restoredRevision ?? recoveryRevision,
    payload: { notes },
    dirty: dirty || !!conflict,
    onRestore: (payload, snapshotRevision) => {
      // Restoring browser text does not authorize replacing newer server data.
      // Replaying an older request cannot authorize a later restore.
      const pending = operationRef.current;
      if (pending) pending.restoredAfterSubmit = true;
      const stale = !!pending || snapshotRevision !== recoveryRevision;
      setRestoredRevision(stale ? snapshotRevision : null);
      if (version && (stale || !editable))
        setConflict((current) => current ?? version);
      setNotes(payload.notes);
      setSaved(false);
    },
    // A published schedule can still have local edits to review or export.
    enabled: !!version,
  });
  // Notes are keyed by version. Once the board advances there is no
  // other way to reach an unresolved copy from the previous version.
  const pendingNotes =
    dirty ||
    !!conflict ||
    recovery.unresolved ||
    recovery.cleanupPending ||
    !!warningNotice;
  useLayoutEffect(() => {
    onPending(pendingNotes ? workspace : null);
  }, [pendingNotes, workspace, onPending]);
  const { online } = recovery;
  const {
    loadingServer,
    loadServer,
    plannerChanged,
    loadError,
    loadDialog,
    loadButton,
    panel,
  } = useScheduleServerCopy(
    active,
    recoveryScope,
    onPlannerRefresh,
    conflict,
    replaced || fetcher.data?.plannerChanged === true,
  );
  const idle = !loadingServer && fetcher.state === "idle";
  const canLoadServer = idle && !plannerChanged && !recovery.candidate;
  // A retry already has a key and must reuse it.
  const canSubmit =
    editable &&
    !!version &&
    online &&
    idle &&
    !plannerChanged &&
    !recovery.pendingChoice &&
    !loadDialog &&
    (retryable || !saveIdError);
  const submit = useCallback(
    (revisionOverride?: number | "retry") => {
      if (!canSubmit) return;
      // Returning to the unresolved edit also retries it. The original
      // request can have committed even if its acknowledgement failed.
      const pending = operationRef.current;
      if (
        revisionOverride !== "retry" &&
        (revisionOverride !== undefined ||
          !pending ||
          pending.notes !== notesRef.current)
      ) {
        const key = commandId();
        if (!key) return;
        operationRef.current = {
          key,
          scope: recoveryScope,
          restoredAfterSubmit: false,
          notes: notesRef.current,
          scheduleRevision: revisionOverride ?? scheduleRevision,
        };
      }
      const operation = requireValue(
        operationRef.current,
        "The submitted notes are unavailable for retry.",
      );
      const values = new FormData();
      values.set("intent", "save-schedule-notes");
      values.set("personId", operation.scope.personId);
      values.set("eventId", operation.scope.eventId);
      values.set("scheduleVersionId", version.id);
      values.set("scheduleRevision", String(operation.scheduleRevision));
      values.set("idempotencyKey", operation.key);
      values.set("notes", operation.notes);
      setSaved(false);
      recovery.beginSubmission({ notes: operation.notes });
      void fetcher.submit(values, { method: "post" });
    },
    [
      canSubmit,
      commandId,
      fetcher,
      recovery.beginSubmission,
      recoveryScope,
      scheduleRevision,
      version,
    ],
  );

  useScheduleAutosave({
    canSubmit,
    dirty,
    blocked: saveBlocked || (!!conflict && !retryable),
    recoveryState: recovery.state,
    verifySavedCopy: recovery.verifySavedCopy,
    changeToken: notes,
    submit,
  });

  useEffect(() => {
    const result = fetcher.data;
    if (fetcher.state !== "idle" || !result || result === handledData) return;
    setHandledData(result);
    const submitted = requireValue(
      operationRef.current,
      "The submitted notes are unavailable.",
    );
    const submittedToken = submitted.notes;
    if (
      result.ok &&
      result.intent === "save-schedule-notes" &&
      result.scheduleVersionId === version?.id
    ) {
      const nextRevision = requireValue(
        result.scheduleRevision,
        "Required result.scheduleRevision is unavailable.",
      );
      operationRef.current = null;
      setFailure(null);
      reportWarning(result.warning);
      // A replay confirms the earlier write. If a later revision has already
      // superseded it, keep the local copy until the user resolves the conflict.
      if (
        submitted.restoredAfterSubmit ||
        (conflict && conflict.revision > nextRevision) ||
        (version && version.revision > nextRevision)
      ) {
        void recovery.finishSubmission(null);
        return;
      }
      setRestoredRevision(null);
      setConflict(null);
      setScheduleRevision(nextRevision);
      if (version?.id) {
        const current = submitted.notes === notesRef.current;
        setSavedNotes(submitted.notes);
        setSaved(current);
        void recovery.finishSubmission(version.id, {
          revision: `${version.id}:${nextRevision}`,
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
    if (result.conflict && result.currentVersion) {
      setConflict(result.currentVersion);
      setFailure(null);
      return;
    }
    setFailure({
      message: result.error ?? "Schedule notes could not be saved.",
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
      fetcher.data.intent === "save-schedule-notes" &&
      fetcher.data.scheduleVersionId === version.id &&
      typeof fetcher.data.scheduleRevision === "number" &&
      fetcher.data.scheduleRevision >= version.revision
    )
      return;
    if (dirty || conflict) {
      if (!conflict || version.revision > conflict.revision)
        setConflict(version);
      return;
    }
    operationRef.current = null;
    setFailure(null);
    setNotes(version.notes);
    setSavedNotes(version.notes);
    setScheduleRevision(version.revision);
    setSaved(false);
  }, [
    conflict,
    dirty,
    fetcher.data,
    fetcher.state,
    handledData,
    scheduleRevision,
    setFailure,
    version,
  ]);

  // An acknowledged save may have only a cleanup or delivery notice left.
  // Show its version without describing the saved text as a conflict.
  const showConflict =
    !!conflict || (plannerChanged && (dirty || recovery.unresolved));
  const status = statusFor({
    saveIdUnavailable: !!saveIdError,
    retryable,
    conflict: showConflict,
    online,
    serverError,
    submitting: fetcher.state !== "idle",
    dirty,
    saved,
    recoveryState: recovery.state,
  });
  return (
    <section
      className="schedule-inspector-panel"
      ref={panel}
      tabIndex={-1}
      aria-labelledby="schedule-notes-title"
      data-testid="schedule-notes-editor"
    >
      <div className="card-title">
        <div>
          <span className="pc-page-eyebrow">Draft-only operations context</span>
          <h2 id="schedule-notes-title">
            Schedule notes
            {replaced && version ? ` · Version ${version.versionNumber}` : null}
          </h2>
        </div>
        <span className="row-actions right">
          {status ? <PersistenceStatus {...status} /> : null}
          <DraftRecoveryStatus state={recovery.state} />
        </span>
      </div>
      {editLock.reason ? <ScheduleReadOnlyMarker /> : null}
      {loadDialog}
      {editable && (dirty || conflict) ? saveIdError : null}
      <DraftRecoveryFeedback recovery={recovery} disabled={!idle} />
      {dirty || conflict ? (
        <PausedScheduleExport
          label="Export schedule notes"
          filename="schedule-notes-recovery.json"
          value={{ notes }}
        />
      ) : null}
      {warningNotice}
      {serverError && !plannerChanged ? (
        <ScheduleSaveError
          editorInput={editable ? notesInput : panel}
          message={serverError}
          retryable={retryable}
          canSubmit={canSubmit}
          fields={() => [
            [
              "Schedule notes",
              requireValue(
                operationRef.current,
                "The submitted notes are unavailable for retry.",
              ).notes,
              notes,
            ],
          ]}
          retry={() => submit("retry")}
        />
      ) : null}
      {showConflict ? (
        <div className="validation-item error card pad mb" role="alert">
          <strong>Schedule-notes conflict</strong>
          {loadError ? (
            <span>{loadError}</span>
          ) : conflict ? (
            <span>
              The draft changed after these notes loaded.{" "}
              {retryable
                ? "Retry the same save to check whether it completed, or load the server notes to discard your local edits."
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
            {plannerChanged && !dirty && !conflict ? (
              recovery.candidate ? (
                <span>Restore the browser copy to export its notes.</span>
              ) : null
            ) : (
              <Button
                size="small"
                type="button"
                onClick={() =>
                  downloadRecovery("schedule-notes-recovery.json", { notes })
                }
              >
                Export local notes
              </Button>
            )}
            {plannerChanged ? (
              <CurrentPlannerLink />
            ) : conflict ? (
              <>
                <Button
                  size="small"
                  type="button"
                  ref={loadButton}
                  disabled={!canLoadServer}
                  onClick={() =>
                    void loadServer(recovery.clear, (server) => ({
                      fields: [["Schedule notes", server.notes, notes]],
                      apply() {
                        void recovery.finishSubmission(null);
                        setNotes(server.notes);
                        setSavedNotes(server.notes);
                        setScheduleRevision(server.revision);
                        setRestoredRevision(null);
                        setConflict(null);
                        setFailure(null);
                        operationRef.current = null;
                      },
                    }))
                  }
                >
                  Load server notes
                </Button>
                <ScheduleOverwriteButton
                  disabled={!canSubmit || retryable || !!recovery.candidate}
                  revision={String(conflict.revision)}
                  editorInput={editable ? notesInput : panel}
                  fields={[["Schedule notes", conflict.notes, notes]]}
                  label="Save my notes"
                  overwrite={() => submit(conflict.revision)}
                />
              </>
            ) : null}
          </span>
        </div>
      ) : null}
      <textarea
        className="textarea"
        rows={6}
        maxLength={12_000}
        aria-label={
          editLock.reason
            ? `Schedule notes. Read-only. ${editLock.reason.remedy}.`
            : "Schedule notes"
        }
        ref={notesInput}
        value={notes}
        disabled={!editable || loadingServer || plannerChanged}
        onChange={(event) => {
          setNotes(event.target.value);
          setSaved(false);
        }}
      />
      <CharacterCount value={notes} maximum={12_000} />
      {!editLock.reason ? (
        <p className="help schedule-editor-footnote">
          Saved with this schedule version.
        </p>
      ) : null}
    </section>
  );
}

export function ScheduleContentWorkflows({
  inspectorOpen,
  refreshFailed,
  workspace,
  session,
  recoveryScope,
  onPlannerRefresh,
  calendarPreview,
}: {
  inspectorOpen: boolean;
  refreshFailed: boolean;
  workspace: ScheduleWorkspace;
  session: ScheduleSession | null;
  recoveryScope: RecoveryScope;
  onPlannerRefresh: OnPlannerRefresh;
  calendarPreview: ScheduleCalendarPreview | null;
}) {
  // The board can advance while a save is in flight. Keep an outstanding
  // editor mounted with its original version and recovery key for export.
  // Editors with no local work can switch to the new version immediately.
  const [pendingNotes, setPendingNotes] = useState<ScheduleWorkspace | null>(
    null,
  );
  const [pendingSessions, setPendingSessions] = useState<
    PendingSessionEditor[]
  >([]);
  const onPending = useCallback(
    (id: string, editor: PendingSessionEditor | null) => {
      setPendingSessions((current) => {
        const remaining = current.filter((entry) => entry.session.id !== id);
        if (editor) return [...remaining, editor];
        return remaining.length === current.length ? current : remaining;
      });
    },
    [],
  );
  // Inert controls stop user interaction. Also stop the server autosave
  // timers while allowing the pending local recovery writes to finish.
  function editorLock(version: ScheduleWorkspace["version"]) {
    const lock = scheduleEditLock(version);
    return refreshFailed ? { ...lock, editable: false } : lock;
  }
  const oldNotes =
    !!pendingNotes && pendingNotes.version?.id !== workspace.version?.id;
  const notesWorkspace = oldNotes ? pendingNotes : workspace;
  // Render the live selection and outstanding editors as keyed siblings.
  // Never show an archived session's fields or preview under another title.
  const editors: (SessionEditorRecord & { replaced: boolean })[] = [];
  for (const pending of pendingSessions) {
    const current =
      pending.workspace.version?.id === workspace.version?.id
        ? workspace.sessions.find((item) => item.id === pending.session.id)
        : undefined;
    if (!current) {
      editors.push({ ...pending, replaced: true });
    } else if (pending.keepOnSwitch && current.id !== session?.id) {
      // A background acknowledgement must see the same server revisions
      // as the active editor. Only the selection renders a calendar preview.
      editors.push({
        workspace,
        session: current,
        calendarPreview: null,
        replaced: false,
      });
    }
  }
  if (session && !editors.some((item) => item.session.id === session.id))
    editors.unshift({ workspace, session, calendarPreview, replaced: false });
  return (
    <>
      <ScheduleNotesEditor
        key={`notes:${notesWorkspace.version?.id ?? "none"}`}
        active={inspectorOpen}
        workspace={notesWorkspace}
        replaced={oldNotes}
        onPending={setPendingNotes}
        editLock={editorLock(notesWorkspace.version)}
        recoveryScope={recoveryScope}
        onPlannerRefresh={onPlannerRefresh}
      />
      {editors.map((editor) => (
        <SessionContentEditor
          key={`session:${editor.workspace.version?.id ?? "none"}:${editor.session.id}`}
          workspace={editor.workspace}
          session={editor.session}
          inspectorOpen={inspectorOpen}
          selected={editor.session.id === session?.id}
          replaced={editor.replaced}
          onPending={onPending}
          editLock={editorLock(editor.workspace.version)}
          recoveryScope={recoveryScope}
          onPlannerRefresh={onPlannerRefresh}
          calendarPreview={editor.calendarPreview}
        />
      ))}
    </>
  );
}
