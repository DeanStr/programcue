import { useRef, useState } from "react";
import { Button } from "~/components/ui/button";
import { ConfirmDialog } from "~/components/ui/confirm-dialog";
import type {
  DraftRecoveryController,
  DraftRecoveryState,
} from "~/platform/drafts/draft-recovery";

// Keep the editor behind the modal until the conditional deletion settles.
// The callback belongs to the reviewed copy, even if another tab writes.
export function LoadServerVersionButton({
  recovery,
  title,
  description,
  confirmLabel,
  records,
}: {
  recovery: Pick<DraftRecoveryController<unknown>, "clear" | "candidate">;
  title: string;
  description: string;
  confirmLabel: string;
  records?: string[];
}) {
  const recoveryNotice = useRef<HTMLSpanElement>(null);
  const [review, setReview] = useState<{
    clear: () => Promise<boolean>;
    busy: boolean;
  } | null>(null);
  return (
    <>
      <Button
        size="small"
        type="button"
        disabled={!!recovery.candidate}
        onClick={() => setReview({ clear: recovery.clear, busy: false })}
      >
        Load server version
      </Button>
      {recovery.candidate ? (
        <span className="help" tabIndex={-1} ref={recoveryNotice}>
          Resolve the browser recovery copy before loading the server version.
        </span>
      ) : null}
      {review ? (
        <ConfirmDialog
          returnFocus={recoveryNotice}
          title={title}
          description={description}
          records={records}
          confirmLabel={confirmLabel}
          busy={review.busy}
          onCancel={() => setReview(null)}
          onConfirm={async () => {
            setReview({ ...review, busy: true });
            if (await review.clear()) window.location.reload();
            else setReview(null);
          }}
        />
      ) : null}
    </>
  );
}

const labels: Record<DraftRecoveryState, string> = {
  checking: "Checking recovery…",
  idle: "",
  saving: "Saving recovery…",
  saved: "Saved locally",
  offline: "Offline",
  retry_required: "Retry required",
  incompatible: "Incompatible draft",
  restore_available: "Restore available",
  restored: "Restored draft",
  conflict: "Draft conflict",
};

function statusClass(state: DraftRecoveryState) {
  if (
    state === "retry_required" ||
    state === "incompatible" ||
    state === "conflict"
  )
    return "danger";
  if (state === "offline" || state === "restore_available") return "warning";
  if (state === "saving" || state === "checking") return "info";
  return "success";
}

export function DraftRecoveryStatus({ state }: { state: DraftRecoveryState }) {
  if (state === "idle") return null;
  return (
    <span className={`status ${statusClass(state)}`} role="status">
      {labels[state]}
    </span>
  );
}

export function DraftRecoveryFeedback<T>({
  recovery,
  className = "mb",
  disabled = false,
}: {
  recovery: DraftRecoveryController<T>;
  className?: string;
  disabled?: boolean;
}) {
  const needsChoice =
    recovery.state === "restore_available" || recovery.state === "conflict";
  const incompatible = recovery.state === "incompatible";
  if (recovery.canDiscardRestored && recovery.state === "restored")
    return (
      <div className={`validation-item ok ${className}`.trim()} role="status">
        <span>The restored copy matches the saved version.</span>
        <Button
          size="small"
          type="button"
          disabled={disabled}
          pending={recovery.pendingChoice === "discard"}
          pendingLabel="Discarding…"
          onClick={() => void recovery.discard()}
        >
          Discard recovery copy
        </Button>
      </div>
    );
  if (!needsChoice && !incompatible && recovery.state !== "retry_required")
    return null;
  return (
    <div
      className={`validation-item ${recovery.state === "restore_available" ? "warn" : "error"} ${className}`.trim()}
      role={
        recovery.state === "retry_required" || incompatible ? "alert" : "status"
      }
    >
      <strong>{labels[recovery.state]}</strong>
      <span>
        {recovery.message ??
          "Browser recovery needs attention before you leave this editor."}
      </span>
      <span className="row-actions right">
        {needsChoice ? (
          <>
            <Button
              size="small"
              type="button"
              disabled={disabled || recovery.pendingChoice === "discard"}
              pending={recovery.pendingChoice === "restore"}
              pendingLabel="Restoring…"
              onClick={() => void recovery.restore()}
            >
              Restore local edits
            </Button>
            <Button
              size="small"
              type="button"
              disabled={disabled || recovery.pendingChoice === "restore"}
              pending={recovery.pendingChoice === "discard"}
              pendingLabel="Discarding…"
              onClick={() => void recovery.discard()}
            >
              Discard recovery copy
            </Button>
          </>
        ) : incompatible ? (
          <Button
            size="small"
            type="button"
            disabled={disabled}
            pending={recovery.pendingChoice === "discard"}
            pendingLabel="Discarding…"
            onClick={() => void recovery.discard()}
          >
            Discard incompatible copy
          </Button>
        ) : (
          <Button
            size="small"
            type="button"
            disabled={disabled || recovery.pendingChoice !== null}
            onClick={() => void recovery.retry()}
          >
            Retry recovery
          </Button>
        )}
      </span>
    </div>
  );
}
