import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { requireValue } from "~/lib/required-value";

import { broadcastDraftChange } from "./draft-recovery-cleanup";
import {
  assessDraftSnapshot,
  createDraftRecoveryOperationGuard,
  DRAFT_RECOVERY_CHANNEL_NAME,
  DRAFT_RECOVERY_SCHEMA_VERSION,
  DRAFT_RECOVERY_TTL_MS,
  DRAFTS_CLEARED_EVENT,
  type DraftCommit,
  type DraftRecoveryController,
  type DraftRecoveryOperationGuard,
  type DraftRecoveryState,
  type DraftSnapshot,
  draftRecoveryKey,
  draftSnapshotExpiry,
  type ExpectedDraft,
  type RecoveryMessage,
  type ReviewedDraft,
  sameDraftCopy,
  type UseDraftRecoveryOptions,
} from "./draft-recovery-core";
import {
  DraftCopyChangedError,
  indexedDbDraftSnapshotStore,
  pruneDraftRecovery,
} from "./draft-recovery-storage";

export * from "./draft-recovery-cleanup";
export * from "./draft-recovery-core";
export {
  indexedDbDraftSnapshotStore,
  pruneDraftRecovery,
} from "./draft-recovery-storage";

type DraftCleanup = { target: string; copy: ReviewedDraft; reverted?: boolean };
type DraftSubmission = {
  writer: string | null;
  throughWrite: number;
  key: string;
  fingerprint: string;
  copy: ReviewedDraft | null;
};

function createWriterId() {
  if (typeof crypto === "undefined" || typeof crypto.randomUUID !== "function")
    throw new Error(
      "Secure browser identifiers are unavailable for draft recovery.",
    );
  return crypto.randomUUID();
}

function createChannel() {
  if (typeof BroadcastChannel === "undefined") {
    throw new Error(
      "This browser does not provide cross-tab draft conflict detection.",
    );
  }
  return new BroadcastChannel(DRAFT_RECOVERY_CHANNEL_NAME);
}

function payloadsMatch(left: unknown, right: unknown) {
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

function payloadFingerprint(value: unknown) {
  try {
    return JSON.stringify(value) ?? "__program_cue_undefined_draft__";
  } catch {
    return "__program_cue_unserializable_draft__";
  }
}

function copyIsCurrent(
  current: ExpectedDraft,
  expected: ReviewedDraft,
  fingerprint: string,
) {
  return (
    current.generation === expected.generation &&
    current.snapshot !== null &&
    sameDraftCopy(current.snapshot, expected.snapshot) &&
    current.snapshot.serverRevision === expected.snapshot.serverRevision &&
    draftSnapshotExpiry(current.snapshot) > Date.now() &&
    payloadFingerprint(current.snapshot.payload) === fingerprint
  );
}

export function useDraftRecovery<T>({
  scope,
  serverRevision,
  payload,
  dirty,
  clearOnRevert,
  pauseOnDiscard,
  onRestore,
  onRecordClosed,
  reviewClosedThrough,
  isPayloadCompatible,
  enabled = true,
  debounceMs = 500,
}: UseDraftRecoveryOptions<T>): DraftRecoveryController<T> {
  const key = useMemo(
    () => (scope && enabled ? draftRecoveryKey(scope) : null),
    [enabled, scope],
  );
  const revision = String(serverRevision);
  const operationGuardRef = useRef<DraftRecoveryOperationGuard | null>(null);
  if (!operationGuardRef.current)
    operationGuardRef.current = createDraftRecoveryOperationGuard();
  const operationGuard = operationGuardRef.current;
  const operationContext = JSON.stringify([key, revision]);
  const operationContextRef = useRef<string | null>(null);
  if (operationContextRef.current !== operationContext) {
    operationContextRef.current = operationContext;
    operationGuard.changeContext();
  }
  const writerId = useRef<string | null>(null);
  const payloadRef = useRef(payload);
  const scopeRef = useRef(scope);
  const dirtyRef = useRef(dirty);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const [writerError, setWriterError] = useState<string | null>(null);
  const [state, setState] = useState<DraftRecoveryState>(
    key ? "checking" : "idle",
  );
  const [generation, setGeneration] = useState<string | null>(null);
  // The generation belongs to the whole database. An editor can change
  // scopes (for example, when an applicant verifies their email) without
  // losing the ability to check whether a clear intervened.
  const authorisedGeneration = useRef<string | null>(null);
  const pendingGeneration = useRef<string | null>(null);
  useEffect(() => {
    if (generation) {
      authorisedGeneration.current = generation;
      pendingGeneration.current = null;
    }
  }, [generation]);
  const [candidate, setCandidate] = useState<DraftSnapshot<T> | null>(null);
  type Choice = DraftRecoveryController<T>["pendingChoice"];
  const [pendingChoice, setPendingChoice] = useState<Choice>(null);
  // A failed choice remains unresolved even if a subsequent read succeeds.
  // Only another choice or a deliberate submission adopts the editor text.
  const [failedChoiceKey, setFailedChoiceKey] = useState<string | null>(null);
  // Block overlapping choices even before the disabled controls render.
  const choice = useRef<Choice>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [online, setOnline] = useState(true);
  const restoredPayloadFingerprintRef = useRef<string | null>(null);
  const localCopy = useRef<ReviewedDraft | null>(null);
  const continuedSave = useRef<{ key: string; revision: string } | null>(null);
  const editedContext = useRef<string | null>(null);
  const creationCopy = useRef<DraftCleanup | null>(null);
  const [unremoved, setUnremoved] = useState<DraftCleanup[]>([]);
  const retainCleanup = useCallback((cleanup: DraftCleanup) => {
    // At most one copy can exist at each source key. Creation can leave
    // both a temporary and an assigned key for the same destination.
    setUnremoved((pending) => [
      ...pending.filter(
        (entry) => entry.copy.snapshot.key !== cleanup.copy.snapshot.key,
      ),
      cleanup,
    ]);
  }, []);
  const localWrite = useRef<Promise<undefined | ReviewedDraft> | null>(null);
  const writingKey = useRef<string | null>(null);
  const writeSequence = useRef(0);
  const submission = useRef<DraftSubmission | null>(null);
  // A later submission can start before earlier acknowledged writes settle.
  const acknowledged = useRef(new Map<DraftSubmission, Promise<void>>());
  const [pendingCleanups, setPendingCleanups] = useState(0);
  // The same editor can change identity without a new edit (email verification).
  const clearedPayload = useRef<string | null>(null);
  const stateRef = useRef(state);
  const currentPayloadFingerprint = useMemo(
    () => payloadFingerprint(payload),
    [payload],
  );

  payloadRef.current = payload;
  scopeRef.current = scope;
  dirtyRef.current = dirty;
  stateRef.current = state;

  // Freeze the submitted text and queued predecessors before invoking the
  // router. Another edit can arrive before the first navigation render.
  // An explicit retry can submit an earlier edit while the editor holds new text.
  const beginSubmission = useCallback(
    (submittedPayload: T = payloadRef.current) => {
      setFailedChoiceKey(null);
      const copy = localCopy.current;
      // A failed write blocks new writes, but it does not invalidate the last
      // verified copy. Deletion checks that copy’s own generation atomically.
      submission.current = key
        ? {
            key,
            fingerprint: payloadFingerprint(submittedPayload),
            writer: writerId.current,
            throughWrite: writeSequence.current,
            copy: copy?.snapshot.key === key ? copy : null,
          }
        : null;
    },
    [key],
  );

  const hasSubmissionEdits = useCallback(() => {
    const pending = submission.current;
    const scope = scopeRef.current;
    return (
      !!pending &&
      !!scope &&
      pending.key === draftRecoveryKey(scope) &&
      pending.fingerprint !== payloadFingerprint(payloadRef.current)
    );
  }, []);

  // Server normalization is not a new edit. Carry an existing cleanup
  // decision across it only if the user has not edited since the clear.
  const preserveCleanup = useCallback((normalize: (current: T) => T) => {
    if (
      clearedPayload.current !== null &&
      clearedPayload.current === payloadFingerprint(payloadRef.current)
    )
      clearedPayload.current = payloadFingerprint(
        normalize(payloadRef.current),
      );
  }, []);

  const broadcast = useCallback((message: RecoveryMessage) => {
    // Send through this hook’s active channel so a new revision never
    // mistakes its own cleanup for a remote removal. The message carries
    // the issuing writer and key, even if the hook has since unmounted.
    if (channelRef.current) channelRef.current.postMessage(message);
    else broadcastDraftChange(message);
  }, []);

  const requireRecovery = useCallback((observed: string, message: string) => {
    pendingGeneration.current = observed;
    setGeneration(null);
    setCandidate(null);
    setState("retry_required");
    setMessage(message);
  }, []);

  const handleCleanup = useCallback(
    (
      nextGeneration: string,
      clearedText = payloadFingerprint(payloadRef.current),
    ) => {
      if (!key || authorisedGeneration.current === nextGeneration) return;
      // The same clear may arrive both synchronously and over the channel.
      localCopy.current = null;
      // Cleanup revokes deletion authority. Keep the submitted payload so
      // the server can still acknowledge it while fresh edits are in progress.
      if (submission.current) submission.current.copy = null;
      for (const saved of acknowledged.current.keys()) saved.copy = null;
      continuedSave.current = null;
      creationCopy.current = null;
      setUnremoved([]);
      authorisedGeneration.current = nextGeneration;
      pendingGeneration.current = null;
      setGeneration(nextGeneration);
      operationGuard.changeContext();
      // An edit made while checking the notification is new work.
      clearedPayload.current = clearedText;
      restoredPayloadFingerprintRef.current = null;
      setCandidate(null);
      setMessage(null);
      setState("idle");
    },
    [key, operationGuard],
  );

  const load = useCallback(
    async (reason: "initial" | "notification" | "retry" | "cleanup") => {
      const crossTab = reason === "notification";
      if (!key) return;
      const expectedGeneration =
        reason === "retry" && pendingGeneration.current
          ? pendingGeneration.current
          : authorisedGeneration.current;
      const operation = operationGuard.begin("load");
      const isCurrent = () => operationGuard.isCurrent(operation);
      try {
        // A new server revision can mount while its predecessor's deletion
        // is opening IndexedDB. Do not offer the pending copy for restore.
        for (const [saved, done] of acknowledged.current) {
          if (saved.key !== key) continue;
          await done;
          if (!isCurrent()) return;
        }
        // A quick return to the same record must see its issued put even
        // if opening the database for that write is still pending.
        if (
          reason === "initial" &&
          writingKey.current === key &&
          localWrite.current
        ) {
          await localWrite.current;
          if (!isCurrent()) return;
        }
        await pruneDraftRecovery();
        if (!isCurrent()) return;
        const { snapshot, generation, closed, newlyClosedThrough } =
          await indexedDbDraftSnapshotStore.get<T>(
            key,
            onRecordClosed && scopeRef.current?.recordType === "review"
              ? {
                  scope: requireValue(
                    scopeRef.current,
                    "Review recovery requires an assignment.",
                  ),
                  revision,
                  closedThrough: reviewClosedThrough,
                }
              : undefined,
          );
        if (newlyClosedThrough !== undefined)
          broadcast({
            type: "review_closed",
            key,
            submittedRevision: newlyClosedThrough,
          });
        if (!isCurrent()) return;
        if (closed && onRecordClosed) {
          operationGuard.changeContext();
          localCopy.current = null;
          setGeneration(null);
          setCandidate(null);
          onRecordClosed();
          return;
        }
        // An old cleanup retry or a delayed notification must leave an
        // owned copy intact, even if a newer edit is still in the debounce.
        const owned = localCopy.current;
        if (
          (crossTab || reason === "cleanup") &&
          owned &&
          generation === authorisedGeneration.current &&
          copyIsCurrent(
            { snapshot, generation },
            owned,
            payloadFingerprint(owned.snapshot.payload),
          )
        )
          return;
        restoredPayloadFingerprintRef.current = null;
        // A replacement may already exist when we discover a missed clear.
        // Revoke the old writer's authority before offering the newer copy.
        if (
          snapshot &&
          authorisedGeneration.current &&
          authorisedGeneration.current !== generation
        )
          handleCleanup(generation);
        // A retry can only authorise the generation observed before the
        // click. A later clear requires a new decision, even during a retry.
        if (
          !snapshot &&
          dirtyRef.current &&
          expectedGeneration !== generation
        ) {
          requireRecovery(
            generation,
            expectedGeneration
              ? "Local copies were cleared during recovery. Choose Retry recovery again to save these changes in this browser."
              : "You edited before the recovery check finished. Choose Retry recovery to save these changes in this browser.",
          );
          return;
        }
        setGeneration(generation);
        if (!snapshot) {
          if (localCopy.current?.snapshot.key === key) localCopy.current = null;
          if (crossTab && dirtyRef.current) {
            requireRecovery(
              generation,
              "The local copy was removed while you were editing. Choose Retry recovery to save your edits in this browser.",
            );
            return;
          }
          setState("idle");
          setCandidate(null);
          setMessage(null);
          return;
        }
        const assessment = assessDraftSnapshot(snapshot, revision);
        if (assessment === "expired") {
          await indexedDbDraftSnapshotStore.delete(key, {
            generation,
            snapshot,
          });
          if (!isCurrent()) return;
          if (localCopy.current?.snapshot.key === key) localCopy.current = null;
          setCandidate(null);
          setMessage(null);
          setState("idle");
          return;
        }
        if (
          assessment === "incompatible" ||
          (isPayloadCompatible && !isPayloadCompatible(snapshot.payload))
        ) {
          setCandidate(snapshot);
          setState("incompatible");
          setMessage(
            "This browser draft is incompatible with the current editor. Keep the server version or discard the local snapshot.",
          );
          return;
        }
        if (
          reason === "retry" &&
          // Retrying a failed discard must present the choice again. Even an
          // identical payload needs an explicit restore before autosave.
          clearedPayload.current === null &&
          expectedGeneration === generation &&
          dirtyRef.current
        ) {
          const prior = localCopy.current;
          if (
            assessment === "restore_available" &&
            payloadsMatch(snapshot.payload, payloadRef.current)
          ) {
            localCopy.current = { snapshot, generation };
            restoredPayloadFingerprintRef.current = payloadFingerprint(
              snapshot.payload,
            );
            setCandidate(null);
            setMessage(null);
            setState("saved");
            return;
          }
          // A failed write can leave the prior copy at the revision just
          // acknowledged by this editor. Never cross an external revision.
          const continued = continuedSave.current;
          if (
            (assessment === "restore_available" ||
              (continued?.key === key && continued.revision === revision)) &&
            prior?.generation === generation &&
            sameDraftCopy(snapshot, prior.snapshot)
          ) {
            setCandidate(null);
            setMessage(null);
            setState("idle");
            return;
          }
        }
        // A copy matching our baseline can be another tab's correction to
        // an in-flight save. Only its writer can acknowledge that operation.
        setCandidate(snapshot);
        if (assessment === "conflict" || dirtyRef.current) {
          setState("conflict");
          setMessage(
            assessment === "conflict"
              ? "The server changed after this browser snapshot was saved. Choose which version to keep; nothing has been overwritten."
              : crossTab
                ? "Another tab saved edits for this record. Choose which local version to keep; nothing has been overwritten."
                : "A recovery copy and your current edits are both available. Choose which version to keep.",
          );
        } else {
          setState("restore_available");
          setMessage(
            crossTab
              ? "Another tab saved edits for this record. Restore them only if they are the version you want."
              : "Unfinished edits are available in this browser. They have not changed the server draft.",
          );
        }
      } catch (error) {
        if (!isCurrent()) return;
        setState("retry_required");
        setMessage(
          error instanceof Error
            ? error.message
            : "Browser draft recovery failed. Retry before leaving this page.",
        );
      }
    },
    [
      broadcast,
      handleCleanup,
      onRecordClosed,
      reviewClosedThrough,
      isPayloadCompatible,
      key,
      operationGuard,
      revision,
      requireRecovery,
    ],
  );

  useEffect(() => {
    const onClear = (event: Event) =>
      handleCleanup((event as CustomEvent<string>).detail);
    document.addEventListener(DRAFTS_CLEARED_EVENT, onClear);
    return () => document.removeEventListener(DRAFTS_CLEARED_EVENT, onClear);
  }, [handleCleanup]);

  const startWriter = useCallback(() => {
    if (!key) return;
    try {
      writerId.current ??= createWriterId();
      const channel = createChannel();
      channelRef.current = channel;
      const verifyCleanup = async (announced: string) => {
        // A write may already have observed this clear and asked the user
        // to retry. A delayed notification must preserve that decision.
        const needsCheck = () =>
          channelRef.current === channel &&
          authorisedGeneration.current !== announced &&
          pendingGeneration.current !== announced;
        if (!needsCheck()) return;
        const clearedText = payloadFingerprint(payloadRef.current);
        try {
          const current = await indexedDbDraftSnapshotStore.generation();
          if (current === announced && needsCheck())
            handleCleanup(current, clearedText);
        } catch (error) {
          if (!needsCheck()) return;
          setState("retry_required");
          setMessage(
            error instanceof Error
              ? error.message
              : "Browser draft cleanup could not be verified.",
          );
        }
      };
      channel.addEventListener(
        "message",
        (event: MessageEvent<RecoveryMessage>) => {
          const value = event.data;
          if (
            !value ||
            value.type === "cleanup_warning_retired" ||
            value.writerId === writerId.current
          )
            return;
          if (value.type === "clear_all") {
            void verifyCleanup(value.writerId);
            return;
          }
          // A delayed cleanup for an older submission must not disturb
          // an edit already underway on the reopened assignment.
          if (
            value.type === "review_closed" &&
            value.submittedRevision !== null &&
            Number(revision) > value.submittedRevision
          )
            return;
          // A revert in another tab can remove this editor’s last saved
          // copy. Recheck storage on both changes and scoped clears.
          if (value.key === key) void load("notification");
        },
      );
      setWriterError(null);
    } catch (error) {
      setWriterError(
        error instanceof Error
          ? error.message
          : "Browser draft recovery could not start.",
      );
    }
  }, [key, handleCleanup, load, revision]);

  useEffect(() => {
    // When the server accepts an earlier edit, carry the current local
    // identity forward only to that exact revision. The next write still
    // verifies the generation and prior copy inside its transaction.
    const continued = continuedSave.current;
    // Restoring an older form also restores its original revision guard.
    // Keep ownership of that exact snapshot through this context change.
    const restored =
      stateRef.current === "restored" &&
      localCopy.current?.snapshot.key === key &&
      localCopy.current.snapshot.serverRevision === revision;
    const continuing =
      restored || (continued?.key === key && continued.revision === revision);
    if (!restored) restoredPayloadFingerprintRef.current = null;
    // The acknowledgement and a revert can render together. Carry the
    // earlier edit forward even if the new revision first renders clean.
    if (continuing && editedContext.current)
      editedContext.current = operationContext;
    if (!continuing) {
      // A new editor must review its own snapshot, even when returning to
      // the same key. An outstanding request owns its captured copy separately.
      localCopy.current = null;
      continuedSave.current = null;
      setGeneration(null);
      setCandidate(null);
      setMessage(null);
      setState(key ? "checking" : "idle");
    }
    if (!key) return;
    if (!continuing) writerId.current = null;
    startWriter();
    // Reading the copy and its generation also authorizes conditional
    // discard. This must work even when the editor cannot start a writer.
    if (!continuing || stateRef.current === "checking") void load("initial");
    return () => {
      operationGuard.changeContext();
      channelRef.current?.close();
      channelRef.current = null;
    };
  }, [key, load, operationGuard, startWriter, operationContext, revision]);

  // A tab may have missed a clear or replacement while offline. Check
  // again before a server autosave, including clears during its debounce.
  const verifySavedCopy = useCallback(async () => {
    if (
      !key ||
      (stateRef.current !== "saved" && stateRef.current !== "restored")
    )
      return false;
    // A verification is a read. A clear or a change of editor invalidates
    // it, but a notification re-reading the same copy must not consume
    // the autosave timer. Reconnect and autosave can also verify together.
    const operation = operationGuard.observe("mutation");
    const expected = localCopy.current;
    const payload = payloadFingerprint(payloadRef.current);
    const isCurrent = () =>
      operationGuard.isCurrent(operation) &&
      (stateRef.current === "saved" || stateRef.current === "restored") &&
      payload === payloadFingerprint(payloadRef.current);
    try {
      const current = await indexedDbDraftSnapshotStore.get<T>(key);
      if (!isCurrent()) return false;
      if (!expected || !copyIsCurrent(current, expected, payload)) {
        requireRecovery(
          current.generation,
          "The saved local copy was cleared or changed. Retry recovery to review your edits before saving.",
        );
        return false;
      }
      return true;
    } catch (error) {
      if (isCurrent()) {
        setState("retry_required");
        setMessage(
          error instanceof Error
            ? error.message
            : "The saved local copy could not be verified.",
        );
      }
      return false;
    }
  }, [key, operationGuard, requireRecovery]);

  useEffect(() => {
    const update = () => setOnline(navigator.onLine);
    const reconnect = async () => {
      await verifySavedCopy();
      update();
    };
    update();
    window.addEventListener("online", reconnect);
    window.addEventListener("offline", update);
    return () => {
      window.removeEventListener("online", reconnect);
      window.removeEventListener("offline", update);
    };
  }, [verifySavedCopy]);

  const removePreviousCopy = useCallback(
    async (cleanup: DraftCleanup) => {
      const { copy } = cleanup;
      const previous = copy.snapshot.key;
      const writer = writerId.current;
      try {
        const observed = await indexedDbDraftSnapshotStore.delete(
          previous,
          copy,
        );
        if (observed === copy.generation)
          broadcast({
            type: "cleared",
            key: previous,
            writerId: writer ?? undefined,
          });
      } catch (error) {
        // A replacement means the submitted copy is already gone. Never retry
        // against the replacement or against the editor's new record ID.
        if (!(error instanceof DraftCopyChangedError)) {
          if (copy.generation === authorisedGeneration.current)
            retainCleanup(cleanup);
          return;
        }
      }
      setUnremoved((pending) =>
        pending.includes(cleanup)
          ? pending.filter((entry) => entry !== cleanup)
          : pending,
      );
    },
    [broadcast, retainCleanup],
  );

  // The temporary copy may be the only durable copy of edits made
  // during creation. Retire it only after an assigned save or a clean revert.
  const retireCreationCopy = useCallback(
    (savedKey: string) => {
      const pending = creationCopy.current;
      if (pending?.target !== savedKey) return;
      creationCopy.current = null;
      void removePreviousCopy(pending);
    },
    [removePreviousCopy],
  );

  // An explicit retry can authorise a fresh write even if the payload and
  // generation are unchanged and the old copy is no longer available.
  const retryRequired = state === "retry_required" || writerError !== null;
  useEffect(() => {
    if (clearedPayload.current === currentPayloadFingerprint) return;
    clearedPayload.current = null;
    const restoredPayloadFingerprint = restoredPayloadFingerprintRef.current;
    // Restoring does not create new local work: the exact payload is already
    // durable in IndexedDB. Keep the explicit acknowledgement visible until
    // the user changes that payload again.
    if (
      !key ||
      !generation ||
      !scopeRef.current ||
      !dirty ||
      candidate ||
      retryRequired ||
      ((stateRef.current === "restored" || stateRef.current === "saved") &&
        restoredPayloadFingerprint !== null &&
        restoredPayloadFingerprint === currentPayloadFingerprint)
    )
      return;
    restoredPayloadFingerprintRef.current = null;
    setState("saving");
    const operation = operationGuard.begin("save");
    const timer = window.setTimeout(() => {
      // A newer edit can supersede an issued put, but it must compare
      // against the committed result before attempting its own write.
      if (!operationGuard.isCurrent(operation)) return;
      const sequence = ++writeSequence.current;
      // Freeze the issuing editor's values before waiting for a predecessor.
      // Its refs may already describe another record when the queue drains.
      const writer = writerId.current;
      const connected = !!channelRef.current;
      const issuedScope = scopeRef.current;
      const issuedPayload = payloadRef.current;
      const issuedCopy = localCopy.current;
      const now = Date.now();
      const write = Promise.resolve(localWrite.current)
        .then(async (previous) => {
          if (!operationGuard.canPersist(operation)) return;
          if (!writer || !connected)
            throw new Error(
              "Draft recovery is unavailable. Retry recovery before leaving this page.",
            );
          const snapshot = {
            ...requireValue(
              issuedScope,
              "The saved draft requires its original scope.",
            ),
            key,
            schemaVersion: DRAFT_RECOVERY_SCHEMA_VERSION,
            serverRevision: revision,
            payload: issuedPayload,
            savedAt: now,
            expiresAt: now + DRAFT_RECOVERY_TTL_MS,
            writerId: writer,
            writeSequence: sequence,
          } satisfies DraftSnapshot<T>;
          const prior =
            writerId.current === writer
              ? localCopy.current
              : previous &&
                  previous.snapshot.writerId === writer &&
                  previous.snapshot.key === key
                ? previous
                : issuedCopy;
          const expected =
            prior?.generation === generation && prior.snapshot.key === key
              ? prior.snapshot
              : null;
          const { generation: currentGeneration, written } =
            await indexedDbDraftSnapshotStore.put(
              snapshot,
              generation,
              expected,
              () => operationGuard.canPersist(operation),
            );

          if (written) retireCreationCopy(key);
          // Keep the durable identity separate from the current edit's UI status.
          // A submission also covers a previous edit already being committed.
          if (written && authorisedGeneration.current === generation) {
            const copy = { snapshot, generation };
            if (
              writerId.current === snapshot.writerId &&
              localCopy.current === prior
            )
              localCopy.current = copy;
            // Only already-issued writes can belong to a completed save.
            // A pending creation also transfers edits made after submit.
            for (const pending of [
              submission.current,
              ...acknowledged.current.keys(),
            ]) {
              if (pending?.key !== key || pending.writer !== snapshot.writerId)
                continue;
              if (
                sequence <= pending.throughWrite ||
                (pending === submission.current &&
                  (snapshot.recordId === "new" ||
                    pending.fingerprint ===
                      payloadFingerprint(snapshot.payload)))
              )
                pending.copy = copy;
            }
          }
          if (written)
            broadcast({ type: "saved", key: snapshot.key, writerId: writer });
          if (!operationGuard.isCurrent(operation)) {
            if (written) return { snapshot, generation };
            return;
          }
          if (currentGeneration !== generation) {
            // With a missed notification we cannot tell which side of the
            // clear this edit belongs to. Only a user retry may re-save it.
            requireRecovery(
              currentGeneration,
              "Local copies were cleared while this editor was open. Your changes are not saved locally. Choose Retry recovery to save them in this browser.",
            );
            return;
          }
          if (!written) {
            void load("notification");
            return;
          }
          setState("saved");
          setMessage(null);
        })
        .catch((error: unknown): undefined => {
          if (!operationGuard.isCurrent(operation)) return;
          setGeneration(null);
          setState("retry_required");
          setMessage(
            error instanceof Error
              ? error.message
              : "The browser draft could not be saved.",
          );
        });
      writingKey.current = key;
      localWrite.current = write;
    }, debounceMs);
    return () => {
      window.clearTimeout(timer);
      if (operationGuard.isCurrent(operation))
        operationGuard.invalidate("save");
    };
  }, [
    broadcast,
    candidate,
    debounceMs,
    dirty,
    generation,
    key,
    currentPayloadFingerprint,
    load,
    operationGuard,
    requireRecovery,
    retireCreationCopy,
    retryRequired,
    revision,
  ]);

  const clear = useCallback(
    async (expected: ExpectedDraft, cleanup?: "acknowledged" | "reverted") => {
      if (!key) return false;
      operationGuard.invalidate("load");
      operationGuard.invalidate("save");
      const operation = operationGuard.begin("mutation");
      if (stateRef.current === "retry_required") {
        clearedPayload.current = payloadFingerprint(payloadRef.current);
      }
      const writer = writerId.current;
      try {
        const currentGeneration = await indexedDbDraftSnapshotStore.delete(
          key,
          expected,
        );
        if (expected.snapshot && currentGeneration === expected.generation)
          broadcast({ type: "cleared", key, writerId: writer ?? undefined });
        if (!operationGuard.isCurrent(operation)) return false;
        if (currentGeneration !== expected.generation) {
          requireRecovery(
            currentGeneration,
            "The reviewed copy was cleared. Retry recovery before saving your current edits.",
          );
          return false;
        }
        setGeneration(currentGeneration);
        if (localCopy.current?.snapshot.key === key) localCopy.current = null;
        restoredPayloadFingerprintRef.current = null;
        setCandidate(null);
        setMessage(null);
        setState("idle");
        return true;
      } catch (error) {
        // The editor can switch revision or selection during cleanup.
        // Retry only the specific copy whose removal failed.
        if (
          cleanup &&
          expected.snapshot &&
          !(error instanceof DraftCopyChangedError)
        ) {
          if (expected.generation === authorisedGeneration.current)
            retainCleanup({
              target: key,
              reverted: cleanup === "reverted",
              copy: {
                generation: expected.generation,
                snapshot: expected.snapshot,
              },
            });
          return false;
        }
        if (!operationGuard.isCurrent(operation)) return false;
        setState("retry_required");
        setMessage(
          error instanceof Error
            ? error.message
            : "The browser draft could not be cleared.",
        );
        return false;
      }
    },
    [broadcast, key, operationGuard, requireRecovery, retainCleanup],
  );

  // Only an edit returning to the same server revision is a revert. A load
  // or a server acknowledgement must not clear an unrelated recovery copy.
  const clearRevert = useCallback(() => {
    // Defer a revert during a request until we know whether the saved
    // baseline changed. A rejection leaves the original baseline in place.
    if (!clearOnRevert || dirtyRef.current || submission.current) return;
    // Restoring another writer's copy is not an edit reverting to baseline.
    if (
      stateRef.current === "restored" &&
      restoredPayloadFingerprintRef.current ===
        payloadFingerprint(payloadRef.current)
    )
      return;
    const previous = editedContext.current;
    editedContext.current = null;
    if (previous !== operationContext || !key || candidate) return;
    const operation = operationGuard.begin("mutation");
    const writer = writerId.current;
    const previousCopy = localCopy.current;
    const temporaryCopy = creationCopy.current;
    setPendingCleanups((count) => count + 1);
    localWrite.current = Promise.resolve(localWrite.current)
      .then(async (written): Promise<undefined> => {
        if (!operationGuard.isCurrent(operation)) {
          // A put already issued for the reverted edit can commit after
          // this editor leaves. Delete only that exact copy or the one
          // already owned at revert time, never the next editor's copy.
          if (!operationGuard.canPersist(operation)) return;
          if (temporaryCopy === creationCopy.current) retireCreationCopy(key);
          const copy =
            written?.snapshot.key === key &&
            written.snapshot.writerId === writer
              ? written
              : previousCopy;
          if (copy?.snapshot.key === key)
            await removePreviousCopy({ target: key, copy, reverted: true });
          return;
        }
        if (dirtyRef.current) return;
        // Reverting before the first assigned write cancels that write.
        // The temporary edits are now obsolete as well.
        retireCreationCopy(key);
        // localCopy also tracks a copy explicitly restored from another
        // writer. The transaction verifies its exact identity before removal.
        const copy = localCopy.current;
        if (
          copy?.snapshot.key === key &&
          copy.generation === authorisedGeneration.current
        ) {
          await clear(copy, "reverted");
        } else if (
          stateRef.current === "saving" ||
          stateRef.current === "saved"
        ) {
          setState("idle");
        }
      })
      .finally(() => setPendingCleanups((count) => count - 1));
  }, [
    candidate,
    clear,
    clearOnRevert,
    key,
    operationContext,
    operationGuard,
    removePreviousCopy,
    retireCreationCopy,
  ]);

  useEffect(() => {
    if (dirty) editedContext.current = operationContext;
    else clearRevert();
  }, [clearRevert, dirty, operationContext]);

  const finishSubmission = useCallback(
    async (savedRecordId: string | null, commit?: DraftCommit<T>) => {
      const pending = submission.current;
      if (!pending) return;
      if (
        savedRecordId &&
        savedRecordId === scopeRef.current?.recordId &&
        pending.key === key
      )
        retireCreationCopy(pending.key);
      // Edits can match the server-normalized form even when they differ
      // from the exact submitted text. Such a form has no follow-up write.
      const continued =
        hasSubmissionEdits() &&
        !(
          commit?.payload !== undefined &&
          payloadsMatch(commit.payload, payloadRef.current)
        );
      const createdRecordId =
        savedRecordId === "new" ? commit?.createdRecordId : undefined;
      if (
        commit &&
        key &&
        pending.key === key &&
        savedRecordId === scopeRef.current?.recordId
      ) {
        if (continued && !createdRecordId) {
          continuedSave.current = { key, revision: commit.revision };
          submission.current = null;
          return;
        }
        // The user may have edited and then returned to the submitted value
        // before its acknowledgement. Retire only this writer's intervening
        // copy, never a restored or concurrently replaced copy.
        const latest = localCopy.current;
        if (
          latest?.generation === authorisedGeneration.current &&
          latest.snapshot.key === key &&
          latest.snapshot.writerId === pending.writer &&
          pending.writer === writerId.current
        ) {
          pending.copy = latest;
        }
        pending.throughWrite = writeSequence.current;
      }
      if (!savedRecordId) {
        submission.current = null;
        clearRevert();
        return;
      }

      submission.current = null;
      const retireSubmittedCopy = async () => {
        // A server response can beat IndexedDB's commit event. Let the issued
        // write settle before deciding which exact copy the response covers.
        if (localWrite.current) await localWrite.current;
        const expected = pending.copy;
        const currentScope = scopeRef.current;
        if (
          !expected ||
          (localCopy.current?.snapshot.key === pending.key &&
            expected !== localCopy.current) ||
          !currentScope ||
          expected.snapshot.key !== pending.key ||
          pending.key !==
            draftRecoveryKey({ ...currentScope, recordId: savedRecordId })
        )
          return;
        if (localCopy.current === expected) localCopy.current = null;
        if (continued && createdRecordId) {
          creationCopy.current = {
            target: draftRecoveryKey({
              ...currentScope,
              recordId: createdRecordId,
            }),
            copy: expected,
          };
          return;
        }
        if (
          savedRecordId !== "new" &&
          pending.key === key &&
          currentScope.recordId === savedRecordId &&
          operationContextRef.current === operationContext
        ) {
          await clear(expected, "acknowledged");
        } else {
          // The record or its revision changed during the await. Delete only
          // the acknowledged copy without interrupting the new recovery check.
          await removePreviousCopy({
            target: draftRecoveryKey({
              ...currentScope,
              recordId: createdRecordId ?? currentScope.recordId,
            }),
            copy: expected,
          });
        }
      };
      // The next revision must wait for the pending write as well as the
      // conditional delete. Register both before yielding to the router.
      const done = retireSubmittedCopy();
      acknowledged.current.set(pending, done);
      setPendingCleanups((count) => count + 1);
      try {
        await done;
      } finally {
        acknowledged.current.delete(pending);
        setPendingCleanups((count) => count - 1);
      }
    },
    [
      clear,
      clearRevert,
      hasSubmissionEdits,
      key,
      operationContext,
      removePreviousCopy,
      retireCreationCopy,
    ],
  );

  const restore = useCallback(async () => {
    if (
      !key ||
      !candidate ||
      candidate.key !== key ||
      !generation ||
      choice.current
    )
      return;
    choice.current = "restore";
    setPendingChoice("restore");
    const operation = operationGuard.begin("load");
    const before = payloadFingerprint(payloadRef.current);
    const expected = { snapshot: candidate, generation };
    const fingerprint = payloadFingerprint(candidate.payload);
    let restored = false;
    try {
      // A broadcast may be delayed or unavailable. Never apply private text
      // from an old prompt after the reviewed snapshot has gone away.
      const current = await indexedDbDraftSnapshotStore.get<T>(key);
      if (!operationGuard.isCurrent(operation)) return;
      if (!copyIsCurrent(current, expected, fingerprint)) {
        requireRecovery(
          current.generation,
          "The recovery copy changed, expired or was removed. Retry recovery to check for current edits.",
        );
        return;
      }
      if (before !== payloadFingerprint(payloadRef.current)) {
        setMessage(
          "You edited during the recovery check. Review your edits before choosing again.",
        );
        return;
      }
      clearedPayload.current = null;
      localCopy.current = expected;
      restoredPayloadFingerprintRef.current = fingerprint;
      onRestore(candidate.payload, candidate.serverRevision);
      restored = true;
      setCandidate(null);
      setMessage(
        "Browser edits were restored for review. Save them to make them authoritative.",
      );
      setState("restored");
    } catch (error) {
      if (operationGuard.isCurrent(operation)) {
        requireRecovery(
          generation,
          error instanceof Error
            ? error.message
            : "The recovery copy could not be verified.",
        );
      }
    } finally {
      setFailedChoiceKey(restored ? null : key);
      choice.current = null;
      setPendingChoice(null);
    }
  }, [key, candidate, generation, onRestore, operationGuard, requireRecovery]);

  const failedCleanup = unremoved.find((cleanup) => cleanup.target === key);

  const markServerSaved = useCallback(async () => {
    if (!key) return;
    operationGuard.invalidate("load");
    operationGuard.invalidate("save");
    const operation = operationGuard.begin("mutation");
    try {
      await indexedDbDraftSnapshotStore.delete(key);
      if (!operationGuard.isCurrent(operation)) return;
      broadcast({ type: "cleared", key });
      restoredPayloadFingerprintRef.current = null;
      setCandidate(null);
      setMessage(null);
      setState("saved");
    } catch (error) {
      if (!operationGuard.isCurrent(operation)) return;
      setState("retry_required");
      setMessage(
        error instanceof Error
          ? error.message
          : "The saved server draft could not clear its browser snapshot.",
      );
    }
  }, [broadcast, key, operationGuard]);

  // Confirmation dialogs keep the callback from the render that opened
  // them. Capture the reviewed copy, including its absence, in that closure.
  const snapshot =
    localCopy.current?.snapshot.key === key ? localCopy.current.snapshot : null;
  const writer = writerId.current;
  const clearCurrent = useCallback(async () => {
    // A server reload discards this editor's work only. An unresolved
    // browser copy must be explicitly restored or discarded first.
    if (candidate) return false;
    // The local debounce can commit the very edit shown in the dialog.
    // Wait for an issued put. clear() cancels any unissued debounce.
    if (localWrite.current) await localWrite.current;
    if (!key || operationContextRef.current !== operationContext) return false;
    if (!generation) {
      setState("retry_required");
      setMessage("Check recovery before discarding local edits.");
      return false;
    }
    const settled = localCopy.current;
    if (
      settled?.generation === generation &&
      settled.snapshot.key === key &&
      settled.snapshot.writerId === writer &&
      settled.snapshot.serverRevision === revision &&
      payloadFingerprint(settled.snapshot.payload) === currentPayloadFingerprint
    )
      return clear(settled);
    return clear({ generation, snapshot });
  }, [
    candidate,
    clear,
    currentPayloadFingerprint,
    generation,
    key,
    operationContext,
    revision,
    snapshot,
    writer,
  ]);

  // A continued edit may still have the same text but its new server
  // revision is not durable until the follow-up browser write completes.
  const rebasing =
    state === "saved" && dirty && snapshot?.serverRevision !== revision;
  const matchedRestore =
    clearOnRevert &&
    state === "restored" &&
    !dirty &&
    snapshot?.serverRevision === revision &&
    payloadsMatch(snapshot.payload, payload)
      ? snapshot
      : null;
  const discardable = candidate ?? matchedRestore;

  // Show recovery choices and storage errors before the writer error.
  // Restoring a copy does not make the editor able to persist new edits.
  const recoveryError = failedCleanup
    ? failedCleanup.reverted
      ? "The reverted browser copy could not be removed. Retry recovery to remove only that copy."
      : "The server saved this record, but its previous browser copy could not be removed. Retry recovery to remove only that copy."
    : key && !candidate && state !== "checking" && state !== "retry_required"
      ? writerError
      : null;
  return {
    online,
    pendingChoice,
    choiceFailed: !!key && failedChoiceKey === key,
    canDiscardRestored: !!matchedRestore,
    // A background editor must survive the render that first becomes
    // clean, before the effect above can queue the conditional removal.
    cleanupPending:
      pendingCleanups > 0 ||
      !!failedCleanup ||
      (!!clearOnRevert &&
        !dirty &&
        !!key &&
        !candidate &&
        !matchedRestore &&
        editedContext.current === operationContext),
    // Preserve access to this record until its copy can be checked.
    // Writer availability alone does not determine whether the read succeeded.
    unresolved:
      !!candidate ||
      !!pendingChoice ||
      state === "checking" ||
      state === "retry_required",
    state:
      recoveryError !== null
        ? "retry_required"
        : key &&
            !online &&
            (state === "idle" || state === "saving" || state === "saved")
          ? "offline"
          : rebasing
            ? "saving"
            : state,
    candidate,
    message: recoveryError ?? message,
    restore,
    discard: async () => {
      if (!discardable || !generation || choice.current) return;
      choice.current = "discard";
      setPendingChoice("discard");
      try {
        // Discard only the reviewed copy. Schedule editors must still wait
        // for a fresh edit or explicit restore before resuming autosave.
        // Discarding someone else's copy is not a new edit. Preserve any
        // suppression already in place after browser-wide cleanup.
        if (
          pauseOnDiscard ||
          payloadsMatch(discardable.payload, payloadRef.current)
        )
          clearedPayload.current = payloadFingerprint(payloadRef.current);
        localCopy.current = null;
        const removed = await clear({ snapshot: discardable, generation });
        setFailedChoiceKey(removed ? null : key);
      } finally {
        choice.current = null;
        setPendingChoice(null);
      }
    },
    markServerSaved,
    retry: async () => {
      if (choice.current) return;
      // Reading an existing database cannot establish a writer identity
      // or reconnect the cross-tab notification channel.
      if (!failedCleanup) {
        if (!channelRef.current) {
          setState("retry_required");
          startWriter();
        }
        return load("retry");
      }
      const operation = operationGuard.begin("load");
      await removePreviousCopy(failedCleanup);
      if (
        key === failedCleanup.copy.snapshot.key &&
        operationGuard.isCurrent(operation)
      )
        await load("cleanup");
    },
    verifySavedCopy,
    beginSubmission,
    hasSubmissionEdits,
    preserveCleanup,
    finishSubmission,
    clear: clearCurrent,
  };
}
