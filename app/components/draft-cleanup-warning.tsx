import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useSubmit } from "react-router";
import { Button } from "~/components/ui/button";
import { ConfirmDialog } from "~/components/ui/confirm-dialog";
import {
  broadcastDraftChange,
  type CleanupResult,
  cleanupChannel,
  clearAllDraftRecovery,
  indexedDbDraftSnapshotStore,
  installDraftRecoverySignOutCleanup,
  pendingCleanupId,
  type RecoveryMessage,
  recordCleanupWarning,
} from "~/platform/drafts/draft-recovery";

type Warning = { id: string } | "manual" | null;

// A route error remounts even the root layout. Remember that a warning
// was shown for this document, without retaining its retry credential.
const warnings = new WeakMap<Document, "pending" | "manual">();

function newCleanupId() {
  // Without a secure ID we cannot safely offer or rotate a cleanup retry.
  try {
    return crypto.randomUUID();
  } catch {
    return null;
  }
}

function isAccessDenied(error: unknown) {
  return error instanceof DOMException && error.name === "SecurityError";
}

export function DraftCleanupWarning() {
  const submit = useSubmit();
  const embedded = useLocation().pathname.startsWith("/embed/");
  const [warning, setVisibleWarning] = useState<Warning>(null);
  const setWarning = useCallback((next: Warning) => {
    if (next) warnings.set(document, next === "manual" ? "manual" : "pending");
    else warnings.delete(document);
    setVisibleWarning(next);
  }, []);
  const [confirming, setConfirming] = useState<{
    id: string;
    generation: string;
  } | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [failedRetry, setFailedRetry] = useState(false);
  const retryId = warning && warning !== "manual" ? warning.id : null;
  const retryButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef(false);

  useEffect(() => {
    if (confirming && confirming.id !== retryId) {
      // A completed cleanup in another tab can remove both dialog and opener.
      returnFocus.current = true;
      setConfirming(null);
      return;
    }
    if (retrying || confirming || !returnFocus.current) return;
    returnFocus.current = false;
    // Leave focus alone if the user moved on during the database timeout.
    if (document.activeElement === document.body) {
      const target = retryButton.current ?? document.getElementById("main");
      target?.focus({ preventScroll: true });
    }
  }, [retrying, confirming, retryId]);

  const finishCleanup = useCallback(
    (result: CleanupResult) => {
      setFailedRetry(false);
      let next: Warning = "manual";
      try {
        if (result.failed) {
          const id = newCleanupId();
          if (id && recordCleanupWarning(id)) next = { id };
        } else {
          // Another tab can record a new failure after this clear committed.
          // Remove only the warning rotated by this transaction.
          const pending = pendingCleanupId(warnings.has(document));
          if (pending !== result.id) next = pending ? { id: pending } : null;
          else if (recordCleanupWarning(null)) {
            next = null;
            // Another tab can receive the generation change before this
            // cookie write. Prompt it to reread the cookie after retirement.
            broadcastDraftChange({ type: "cleanup_warning_retired" });
          }
        }
      } catch (error) {
        if (!isAccessDenied(error)) throw error;
      }
      setWarning(next);
    },
    [setWarning],
  );

  const syncWarning = useCallback(() => {
    const prior = warnings.get(document);
    if (prior === "manual") {
      setWarning("manual");
      return null;
    }
    try {
      const id = pendingCleanupId(prior === "pending");
      setWarning(id ? { id } : null);
      return id;
    } catch (error) {
      if (!isAccessDenied(error)) throw error;
      if (prior) setWarning("manual");
      return null;
    }
  }, [setWarning]);

  useEffect(() => {
    const refresh = () => syncWarning();
    refresh();
    const uninstall = installDraftRecoverySignOutCleanup(finishCleanup, submit);
    window.addEventListener("pageshow", refresh);
    return () => {
      uninstall();
      window.removeEventListener("pageshow", refresh);
    };
  }, [finishCleanup, submit, syncWarning]);

  const watchingCleanup = !!retryId;
  useEffect(() => {
    if (!watchingCleanup) return;
    const channel = cleanupChannel();
    if (!channel) return;
    channel.addEventListener(
      "message",
      (event: MessageEvent<RecoveryMessage>) => {
        if (
          event.data?.type === "clear_all" ||
          event.data?.type === "cleanup_warning_retired"
        )
          syncWarning();
      },
    );
    return () => channel.close();
  }, [watchingCleanup, syncWarning]);

  async function requestConfirmation(id: string) {
    returnFocus.current = true;
    if (syncWarning() !== id) return;
    setRetrying(true);
    setFailedRetry(false);
    try {
      // Sign-out can clear IndexedDB even when cookies are unreadable.
      const generation = await indexedDbDraftSnapshotStore.generation();
      if (syncWarning() === id) setConfirming({ id, generation });
    } catch {
      if (syncWarning() === id) setFailedRetry(true);
    } finally {
      setRetrying(false);
    }
  }

  async function retry(id: string, expectedGeneration: string) {
    returnFocus.current = true;
    setConfirming(null);
    if (syncWarning() !== id) return;
    setFailedRetry(false);
    const nextId = newCleanupId();
    if (!nextId) {
      setWarning("manual");
      return;
    }
    setRetrying(true);
    try {
      const completedId = await clearAllDraftRecovery({
        retryId: id,
        nextId,
        expectedGeneration,
      });
      finishCleanup({ failed: false, id: completedId });
    } catch {
      // The database can fail either before or after rotating the ID.
      const pending = syncWarning();
      if (pending === id || pending === nextId) setFailedRetry(true);
    } finally {
      setRetrying(false);
    }
  }

  if (!warning || embedded) return null;
  return (
    <section
      className="validation-item error draft-cleanup-warning"
      role="alert"
    >
      <strong>Local draft copies may remain on this browser.</strong>
      <p>
        {retryId ? "Retry cleanup or clear" : "Clear"} site data for Program Cue
        in your browser settings before leaving a shared device. Saved records
        are unaffected.
      </p>
      {retryId ? (
        <Button
          type="button"
          ref={retryButton}
          pending={retrying}
          onClick={() => void requestConfirmation(retryId)}
        >
          Clear all local draft copies
        </Button>
      ) : null}
      {retryId && confirming?.id === retryId ? (
        <ConfirmDialog
          title="Clear all local draft copies?"
          description="This permanently deletes unsaved recovery copies for every account and editor in this browser, including drafts created since sign-out. Saved records are unaffected."
          confirmLabel="Delete all local copies"
          returnFocus={retryButton}
          onConfirm={() => void retry(retryId, confirming.generation)}
          onCancel={() => setConfirming(null)}
        />
      ) : null}
      {failedRetry ? (
        <p>
          Cleanup failed again. Clear this site's data in your browser settings.
        </p>
      ) : null}
    </section>
  );
}
