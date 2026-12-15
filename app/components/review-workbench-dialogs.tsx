import { useEffect, useRef, useState } from "react";
import { Dialog } from "~/components/dialog";
import {
  DraftRecoveryFeedback,
  LoadServerVersionButton,
} from "~/components/draft-recovery-feedback";
import type { ReviewRecoveryPayload } from "~/components/review-workbench-contract";
import { useReviewWorkbenchModel } from "~/components/review-workbench-model";
import { Button } from "~/components/ui/button";

export function ReviewWorkbenchHeader() {
  const {
    fetcher,
    dirty,
    readOnly,
    committedWarning,
    saveFailed,
    recovery,
    closedElsewhere,
    workspace,
  } = useReviewWorkbenchModel();
  const hasSavedDraft = Boolean(workspace.review);
  return (
    <div className="page-head review-page-head">
      <div>
        <h1>Review workbench</h1>
      </div>
      <div className="page-actions">
        <span className="review-head-status">
          {closedElsewhere
            ? "Review closed"
            : recovery.state === "checking"
              ? "Checking recovery"
              : recovery.state === "restore_available"
                ? "Restore available"
                : recovery.state === "conflict"
                  ? "Draft conflict"
                  : readOnly
                    ? "Submitted"
                    : fetcher.state !== "idle"
                      ? "Saving"
                      : committedWarning
                        ? "Saved · live update delayed"
                        : saveFailed
                          ? "Save failed"
                          : dirty
                            ? "Unsaved"
                            : hasSavedDraft
                              ? "Saved"
                              : "No draft yet"}
        </span>
      </div>
    </div>
  );
}

export function ReviewDraftRecoveryNotice() {
  const {
    recovery,
    retryReviewCleanup,
    editingLocked,
    closedElsewhere,
    dirty,
    assignmentKey,
    recoveryPayload,
    retainedEdits,
  } = useReviewWorkbenchModel();
  const [retrying, setRetrying] = useState(false);
  return (
    <>
      {closedElsewhere ? (
        <div className="validation-item warn mb" role="alert">
          <strong>Review closed in another tab</strong>
          <span>
            This assignment no longer accepts edits. Unsaved notes in this tab
            will not be saved.
          </span>
          {dirty ? (
            <ExportReviewEdits
              assignmentId={assignmentKey}
              payload={recoveryPayload}
            />
          ) : null}
          <a href="/review/workbench">Open the current review queue</a>
        </div>
      ) : null}
      {retainedEdits.map((edit) => (
        <div
          className="validation-item warn mb"
          role="alert"
          key={edit.editorKey}
        >
          <strong>Unsaved review edits for {edit.title}</strong>
          <span>
            These edits are available only in this tab. Export them before
            leaving this page or switching assignments.
          </span>
          <ExportReviewEdits
            assignmentId={edit.assignmentId}
            payload={edit.payload}
          />
        </div>
      ))}
      {retryReviewCleanup ? (
        <div className="validation-item error mb" role="alert">
          <span>
            A private draft for a closed assignment could not be removed from
            this browser.
          </span>
          <Button
            type="button"
            size="small"
            pending={retrying}
            pendingLabel="Removing…"
            onClick={async () => {
              setRetrying(true);
              try {
                await retryReviewCleanup();
              } finally {
                setRetrying(false);
              }
            }}
          >
            Retry review cleanup
          </Button>
        </div>
      ) : null}
      {recovery.choiceFailed && !recovery.pendingChoice && !editingLocked ? (
        <p role="status" className="validation-item warn mb">
          Review autosave is paused. Resolve the recovery copy or choose Save
          draft to keep the current review before switching assignments.
        </p>
      ) : null}
      <DraftRecoveryFeedback recovery={recovery} disabled={editingLocked} />
    </>
  );
}

export function ReviewActionNotice({
  inReturnDialog = false,
}: {
  inReturnDialog?: boolean;
}) {
  const { fetcher, completionNotice, saveFailed, closedElsewhere } =
    useReviewWorkbenchModel();
  // A fetcher retains its last response when a dialog opens. Only focus
  // a rejection of the current attempt, with the entered reason still here.
  const [initialResult] = useState(fetcher.data);
  const error = useRef<HTMLDivElement>(null);
  const rejected =
    inReturnDialog &&
    fetcher.state === "idle" &&
    saveFailed &&
    fetcher.data !== initialResult;
  useEffect(() => {
    if (rejected) error.current?.focus();
  }, [rejected]);
  if (inReturnDialog && !rejected) return null;
  if (
    closedElsewhere &&
    fetcher.data &&
    "conflict" in fetcher.data &&
    fetcher.data.conflict
  )
    return null;
  const result = fetcher.data ?? completionNotice;
  const committedWarning = result?.committed === true;
  return result &&
    !committedWarning &&
    ("error" in result || ("ok" in result && !result.ok)) ? (
    <div
      className="validation-item error mb"
      role="alert"
      ref={error}
      tabIndex={inReturnDialog ? -1 : undefined}
    >
      {"error" in result ? result.error : result.message}
    </div>
  ) : result && "message" in result && result.message ? (
    <div
      className={`validation-item ${committedWarning ? "warn" : "ok"} mb`}
      role="status"
    >
      {result.message}
    </div>
  ) : null;
}

export function ReviewShortcutSheet() {
  const { shortcutsOpen, setShortcutsOpen, readOnly } =
    useReviewWorkbenchModel();
  return shortcutsOpen ? (
    <Dialog
      title="Keyboard shortcuts"
      onClose={() => setShortcutsOpen(false)}
      footer={
        <Button type="button" onClick={() => setShortcutsOpen(false)}>
          Close
        </Button>
      }
    >
      <dl className="shortcut-list review-shortcut-list">
        <div>
          <dt>
            <kbd>J</kbd> / <kbd>K</kbd>
          </dt>
          <dd>Open the next or previous assignment</dd>
        </div>
        {!readOnly ? (
          <>
            <div>
              <dt>
                <kbd>1</kbd> – <kbd>9</kbd>
              </dt>
              <dd>
                Score the criterion you are on, then move to the next unscored
                one
              </dd>
            </div>
            <div>
              <dt>
                <kbd>←</kbd> / <kbd>→</kbd>
              </dt>
              <dd>Move within one criterion&rsquo;s scale</dd>
            </div>
            <div>
              <dt>
                <kbd>⌘/Ctrl</kbd> + <kbd>S</kbd>
              </dt>
              <dd>Save the draft now</dd>
            </div>
            <div>
              <dt>
                <kbd>⌘/Ctrl</kbd> + <kbd>Enter</kbd>
              </dt>
              <dd>Submit this review and open the next</dd>
            </div>
          </>
        ) : null}
        <div>
          <dt>
            <kbd>?</kbd>
          </dt>
          <dd>Open this shortcut reference</dd>
        </div>
      </dl>
    </Dialog>
  ) : null;
}

export function ReviewSubmitDialog() {
  const {
    workspace,
    actionsLocked,
    submitMode,
    setSubmitMode,
    readOnly,
    submitReviewTriggerRef,
    submitNextTriggerRef,
  } = useReviewWorkbenchModel();
  return submitMode && workspace.selected && !readOnly ? (
    <Dialog
      title={
        submitMode === "next"
          ? "Submit and open the next review?"
          : "Submit this review?"
      }
      onClose={() => setSubmitMode(null)}
      returnFocus={
        submitMode === "next" ? submitNextTriggerRef : submitReviewTriggerRef
      }
      footer={null}
    >
      <div className="stack">
        <div className="validation-item warn">
          <strong>The submitted revision will be locked</strong>
          <span>
            Your scores, recommendation and notes become an immutable submitted
            snapshot. Only an authorised evaluation manager can explicitly
            reopen the review, and that creates a new revision.
          </span>
        </div>
        <p>
          Submitting will permanently discard any browser recovery copy for this
          review. To include unsaved notes from that copy, choose Continue
          editing and restore them first.
        </p>
        <p>
          {submitMode === "next"
            ? "After the server confirms submission, the next unfinished assignment will open automatically."
            : "You will remain on this submitted review after the server confirms it."}
        </p>
        <div className="page-actions">
          <Button type="button" onClick={() => setSubmitMode(null)}>
            Continue editing
          </Button>
          <Button
            form="review-score-form"
            type="submit"
            name="intent"
            value="submit"
            variant="primary"
            disabled={actionsLocked}
          >
            {submitMode === "next" ? "Submit and open next" : "Submit review"}
          </Button>
        </div>
      </div>
    </Dialog>
  ) : null;
}

function ExportReviewEdits({
  assignmentId,
  payload,
}: {
  assignmentId: string;
  payload: ReviewRecoveryPayload;
}) {
  return (
    <Button
      size="small"
      type="button"
      onClick={() => {
        const blob = new Blob([JSON.stringify(payload, null, 2)], {
          type: "application/json",
        });
        const href = URL.createObjectURL(blob);
        const link = document.createElement("a");
        link.href = href;
        link.download = `${assignmentId}-review-recovery.json`;
        link.click();
        URL.revokeObjectURL(href);
      }}
    >
      Export local edits
    </Button>
  );
}

export function ReviewDraftConflictNotice() {
  const { fetcher, recovery, closedElsewhere, assignmentKey, recoveryPayload } =
    useReviewWorkbenchModel();
  if (closedElsewhere) return null;
  return fetcher.data && "conflict" in fetcher.data && fetcher.data.conflict ? (
    <div className="validation-item error mb" role="alert">
      <strong>Draft conflict</strong>
      <span>
        Your browser recovery copy remains intact. Export it or explicitly load
        the newer server revision; Program Cue will not overwrite it.
      </span>
      <span className="row-actions right">
        <ExportReviewEdits
          assignmentId={assignmentKey}
          payload={recoveryPayload}
        />
        <LoadServerVersionButton
          recovery={recovery}
          title="Load the latest server review?"
          description="The editor contents in this browser are discarded, the recovery copy is cleared and the page reloads with the newest server revision. Export your local edits first if you still need them."
          confirmLabel="Discard and load server version"
        />
      </span>
    </div>
  ) : null;
}

export function ReviewConflictDialog() {
  const {
    workspace,
    fetcher,
    conflictOpen,
    setConflictOpen,
    conflictTriggerRef,
    readOnly,
    actionsLocked,
    cancelAutosave,
  } = useReviewWorkbenchModel();
  return conflictOpen && workspace.selected && !readOnly ? (
    <Dialog
      title="Declare a conflict"
      dismissible={!actionsLocked}
      onClose={() => setConflictOpen(false)}
      returnFocus={conflictTriggerRef}
      footer={null}
    >
      <fetcher.Form
        method="post"
        className="stack"
        onSubmit={(event) => {
          if (actionsLocked) {
            event.preventDefault();
            return;
          }
          cancelAutosave();
        }}
      >
        <ReviewActionNotice inReturnDialog />
        <input type="hidden" name="intent" value="conflict" />
        <input
          type="hidden"
          name="assignmentId"
          value={workspace.selected.id}
        />
        <label className="label">
          Reason
          <textarea
            className="textarea"
            name="reason"
            disabled={actionsLocked}
            minLength={10}
            required
          />
        </label>
        <p className="help">
          The review will be recused and returned to the committee for
          reassignment. This removes its local review draft from this browser.
        </p>
        <Button type="submit" variant="danger" disabled={actionsLocked}>
          {fetcher.state === "submitting" ? "Declaring…" : "Declare and recuse"}
        </Button>
      </fetcher.Form>
    </Dialog>
  ) : null;
}

export function ReviewAbstentionDialog() {
  const {
    workspace,
    fetcher,
    abstentionOpen,
    setAbstentionOpen,
    abstentionTriggerRef,
    readOnly,
    actionsLocked,
    cancelAutosave,
  } = useReviewWorkbenchModel();
  return abstentionOpen && workspace.selected && !readOnly ? (
    <Dialog
      title="Cannot review this assignment"
      description="Return the assignment without submitting a review."
      dismissible={!actionsLocked}
      onClose={() => setAbstentionOpen(false)}
      returnFocus={abstentionTriggerRef}
      footer={null}
    >
      <fetcher.Form
        method="post"
        className="stack"
        onSubmit={(event) => {
          if (actionsLocked) {
            event.preventDefault();
            return;
          }
          cancelAutosave();
        }}
      >
        <ReviewActionNotice inReturnDialog />
        <input type="hidden" name="intent" value="abstain" />
        <input
          type="hidden"
          name="assignmentId"
          value={workspace.selected.id}
        />
        <label className="label">
          Reason
          <select
            className="select"
            name="reason"
            defaultValue=""
            required
            disabled={actionsLocked}
          >
            <option value="" disabled>
              Choose a reason
            </option>
            <option value="insufficient_expertise">
              Insufficient expertise
            </option>
            <option value="unavailable">Unavailable</option>
            <option value="other">Other</option>
          </select>
        </label>
        <label className="label">
          Private note (optional)
          <textarea
            className="textarea"
            name="note"
            maxLength={2000}
            disabled={actionsLocked}
          />
        </label>
        <p className="help">
          This resolves the assignment for your queue but reduces organizer
          coverage. This removes its local review draft from this browser. The
          private note is never shared with the applicant.
        </p>
        <Button type="submit" variant="danger" disabled={actionsLocked}>
          {fetcher.state === "submitting"
            ? "Returning…"
            : "Return without review"}
        </Button>
      </fetcher.Form>
    </Dialog>
  ) : null;
}
