import type { SubmitFunction } from "react-router";
import { safeReturnTo } from "~/platform/auth/return-to";
import {
  DRAFT_RECOVERY_CHANNEL_NAME,
  DRAFTS_CLEARED_EVENT,
  type DraftRecoveryScope,
  draftRecoveryKey,
  type RecoveryMessage,
} from "./draft-recovery-core";
import { indexedDbDraftSnapshotStore } from "./draft-recovery-storage";

function cleanupWriterId(fallback: string) {
  return typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : fallback;
}

function broadcast(message: RecoveryMessage) {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(DRAFT_RECOVERY_CHANNEL_NAME);
  channel.postMessage(message);
  channel.close();
}

// This channel only notifies other tabs. The cookie check at the transaction
// boundary protects drafts even if browser privacy controls deny notifications.
export function cleanupChannel() {
  if (typeof BroadcastChannel === "undefined") return null;
  try {
    return new BroadcastChannel(DRAFT_RECOVERY_CHANNEL_NAME);
  } catch (error) {
    if (error instanceof DOMException && error.name === "SecurityError")
      return null;
    throw error;
  }
}

export function broadcastDraftChange(message: RecoveryMessage) {
  const channel = cleanupChannel();
  if (!channel) return;
  try {
    channel.postMessage(message);
  } finally {
    channel.close();
  }
}

const warningCookie = "program_cue_cleanup_pending";

export function pendingCleanupId(verifyMissing = false) {
  let cookies = document.cookie;
  if (verifyMissing && !cookies) {
    // When the last visible cookie disappears, a blocked read looks just
    // like a completed cleanup in another tab. Probe only in that case.
    const probe = "program_cue_cleanup_probe";
    const attributes = `Path=/; SameSite=Lax${location.protocol === "https:" ? "; Secure" : ""}`;
    try {
      // biome-ignore lint/suspicious/noDocumentCookie: Short-lived cookie access check with no user data.
      document.cookie = `${probe}=1; ${attributes}; Max-Age=5`;
      cookies = document.cookie;
      if (!cookies.split(";").some((part) => part.trim() === `${probe}=1`))
        throw new DOMException(
          "Cannot verify cleanup cookie access.",
          "SecurityError",
        );
    } finally {
      // biome-ignore lint/suspicious/noDocumentCookie: Remove the probe immediately.
      document.cookie = `${probe}=; ${attributes}; Max-Age=0`;
    }
  }
  const prefix = `${warningCookie}=`;
  const cookie = cookies
    .split(";")
    .find((part) => part.trim().startsWith(prefix));
  return cookie?.trim().slice(prefix.length) || null;
}

export function recordCleanupWarning(id: string | null) {
  // biome-ignore lint/suspicious/noDocumentCookie: Only an opaque cleanup ID survives the sign-out redirect.
  document.cookie = `${warningCookie}=${id ?? ""}; Path=/; SameSite=Lax${id ? "" : "; Max-Age=0"}${location.protocol === "https:" ? "; Secure" : ""}`;
  // Browsers can silently ignore both creation and deletion.
  return pendingCleanupId(id === null) === id;
}

export async function clearAllDraftRecovery(
  intent:
    | "sign-out"
    | { retryId: string; nextId: string; expectedGeneration: string },
) {
  // Local storage failures must not keep an authenticated server session open.
  const generation = crypto.randomUUID();
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), 2000);
  try {
    await Promise.race([
      indexedDbDraftSnapshotStore.clear(
        generation,
        controller.signal,
        (currentGeneration) => {
          if (intent === "sign-out") {
            // Sign-out authorizes the clear. Rotating the database generation
            // invalidates open confirmations even if cookies are denied.
            try {
              if (pendingCleanupId()) recordCleanupWarning(generation);
            } catch (error) {
              if (
                !(
                  error instanceof DOMException &&
                  error.name === "SecurityError"
                )
              )
                throw error;
            }
            return;
          }
          if (intent.expectedGeneration !== currentGeneration)
            throw new Error(
              "Local drafts were cleared after this confirmation opened.",
            );
          if (pendingCleanupId() !== intent.retryId)
            throw new Error("This cleanup request is no longer pending.");
          // Retire this confirmation before clearing. A failed transaction
          // leaves a fresh warning, never authority for a delayed retry.
          if (!recordCleanupWarning(intent.nextId))
            throw new Error("The browser blocked the cleanup request update.");
        },
      ),
      new Promise<never>((_, reject) => {
        controller.signal.addEventListener(
          "abort",
          () => reject(controller.signal.reason),
          { once: true },
        );
      }),
    ]);
  } finally {
    window.clearTimeout(timeout);
  }
  document.dispatchEvent(
    new CustomEvent(DRAFTS_CLEARED_EVENT, { detail: generation }),
  );
  broadcastDraftChange({
    type: "clear_all",
    writerId: generation,
  });
  return intent === "sign-out" ? generation : intent.nextId;
}

export async function clearDraftRecoveryScope(scope: DraftRecoveryScope) {
  const key = draftRecoveryKey(scope);
  await indexedDbDraftSnapshotStore.delete(key);
  broadcast({
    type: "cleared",
    key,
    writerId: cleanupWriterId("scope-clear"),
  });
}

export async function discardSubmissionRecovery(scope: DraftRecoveryScope) {
  if (scope.recordType !== "submission")
    throw new Error("Permanent draft discard requires an application scope.");
  const key = draftRecoveryKey(scope);
  await indexedDbDraftSnapshotStore.discardSubmission(key);
  broadcastDraftChange({ type: "cleared", key });
}

export async function closeReviewRecovery(
  scope: DraftRecoveryScope,
  submittedRevision: number | null,
) {
  if (scope.recordType !== "review")
    throw new Error("Closing review recovery requires a review scope.");
  const key = draftRecoveryKey(scope);
  await indexedDbDraftSnapshotStore.closeReview(scope, submittedRevision);
  // Editors with a debounced first edit have no stored copy yet.
  broadcastDraftChange({ type: "review_closed", key, submittedRevision });
}

export type CleanupResult = { failed: true } | { failed: false; id: string };

// The root captures sign-out before the router starts its navigation.
// Keep other document exits from overtaking the pending browser cleanup.
let pendingSignOut = false;
export function isDraftSignOutPending() {
  return pendingSignOut;
}

export function installDraftRecoverySignOutCleanup(
  onCleanup: (result: CleanupResult) => void,
  submit: SubmitFunction,
) {
  const handleSubmit = (event: SubmitEvent) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement) || form.method !== "post") return;
    const action = new URL(form.action, window.location.href);
    if (action.origin !== window.location.origin) return;
    if (action.pathname !== "/sign-out" && !form.elements.namedItem("_intent"))
      return;
    const values = new FormData(form, event.submitter ?? undefined);
    if (action.pathname !== "/sign-out" && values.get("_intent") !== "sign_out")
      return;

    event.preventDefault();
    if (pendingSignOut) return;
    pendingSignOut = true;
    // The account dialog can close while IndexedDB is pending. Submit the
    // captured intent through the root router even if the form has unmounted.
    void clearAllDraftRecovery("sign-out")
      .then(
        (id) => onCleanup({ failed: false, id }),
        () => onCleanup({ failed: true }),
      )
      .finally(() =>
        submit(values, {
          action: action.pathname + action.search,
          method: "post",
          // Keep the destination available even if no response is received.
          state:
            action.pathname === "/sign-out"
              ? { returnTo: safeReturnTo(values.get("returnTo")) }
              : undefined,
        }),
      )
      .finally(() => {
        pendingSignOut = false;
      });
  };
  document.addEventListener("submit", handleSubmit, true);
  return () => document.removeEventListener("submit", handleSubmit, true);
}
