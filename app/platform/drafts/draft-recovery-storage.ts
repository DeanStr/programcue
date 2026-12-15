import { requireValue } from "~/lib/required-value";
import { bytesToHex } from "~/platform/security/bytes";
import {
  DRAFT_RECOVERY_SCHEMA_VERSION,
  type DraftDeleteGuard,
  type DraftRecoveryScope,
  type DraftSnapshot,
  type DraftSnapshotStore,
  draftRecoveryKey,
  isDraftSnapshot,
  type ReviewRecoveryRead,
  sameDraftCopy,
  shouldPruneDraftSnapshot,
} from "./draft-recovery-core";

const DATABASE_NAME = "program-cue-draft-recovery";
const DATABASE_VERSION = 3;
const METADATA = "metadata";
const GENERATION = "generation";
const OBJECT_STORE = "snapshots";
const EXPIRY_INDEX = "expiresAt";
const SCHEMA_INDEX = "schemaVersion";
const PRUNE_LIMIT = 250;
const STORAGE_TIMEOUT_MS = 4000;

function openDatabase() {
  if (typeof indexedDB === "undefined") {
    return Promise.reject(
      new Error("This browser does not provide IndexedDB draft recovery."),
    );
  }
  return new Promise<IDBDatabase>((resolve, reject) => {
    let settled = false;
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    const timeout = window.setTimeout(() => {
      settled = true;
      reject(
        new Error("Opening browser draft storage timed out. Retry recovery."),
      );
    }, STORAGE_TIMEOUT_MS);
    request.addEventListener("upgradeneeded", (event) => {
      const database = request.result;
      // Reading older copies must work independently of writer UUID support.
      let generation: string;
      try {
        generation = bytesToHex(crypto.getRandomValues(new Uint8Array(16)));
      } catch {
        request.transaction?.abort();
        window.clearTimeout(timeout);
        settled = true;
        reject(
          new Error(
            "Secure random values are required to initialise browser draft storage. Retry recovery.",
          ),
        );
        return;
      }
      database.createObjectStore(METADATA).add(generation, GENERATION);
      const store = database.objectStoreNames.contains(OBJECT_STORE)
        ? requireValue(
            request.transaction,
            "Required request.transaction is unavailable.",
          ).objectStore(OBJECT_STORE)
        : database.createObjectStore(OBJECT_STORE, { keyPath: "key" });
      if (!store.indexNames.contains(EXPIRY_INDEX))
        store.createIndex(EXPIRY_INDEX, "expiresAt");
      if (!store.indexNames.contains(SCHEMA_INDEX))
        store.createIndex(SCHEMA_INDEX, "schemaVersion");
      if (event.oldVersion > 0) {
        // Earlier resource copies stored "pageRevision:versionId". Each
        // guarded page change advances the revision, including publication.
        const copies = store.openCursor();
        copies.onsuccess = () => {
          const cursor = copies.result;
          if (!cursor) return;
          const copy: unknown = cursor.value;
          if (isDraftSnapshot(copy) && copy.recordType === "resource_page") {
            const match = /^(\d+):.+$/.exec(copy.serverRevision);
            if (match) cursor.update({ ...copy, serverRevision: match[1] });
          }
          cursor.continue();
        };
      }
    });
    request.addEventListener("success", () => {
      window.clearTimeout(timeout);
      if (settled) request.result.close();
      else {
        settled = true;
        resolve(request.result);
      }
    });
    request.addEventListener("error", () => {
      window.clearTimeout(timeout);
      if (settled) return;
      settled = true;
      reject(
        request.error ?? new Error("Draft recovery database failed to open."),
      );
    });
    request.addEventListener("blocked", () => {
      window.clearTimeout(timeout);
      if (settled) return;
      settled = true;
      reject(new Error("Draft recovery database upgrade is blocked."));
    });
  });
}

// A read or write can queue behind a transaction in another tab. Abort the
// transaction itself on timeout so a delayed write cannot commit afterwards.
function beginTransaction(database: IDBDatabase, mode: IDBTransactionMode) {
  const current = database.transaction([OBJECT_STORE, METADATA], mode);
  const timeout = window.setTimeout(() => current.abort(), STORAGE_TIMEOUT_MS);
  const finish = () => window.clearTimeout(timeout);
  current.addEventListener("complete", finish);
  current.addEventListener("abort", finish);
  return current;
}

/** Removes one bounded batch of expired, incompatible, or malformed drafts. */
export async function pruneDraftRecovery(
  now = Date.now(),
  limit = PRUNE_LIMIT,
) {
  if (!Number.isSafeInteger(limit) || limit < 1)
    throw new RangeError(
      "Draft recovery prune limit must be a positive integer.",
    );
  const database = await openDatabase();
  try {
    const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
      const current = beginTransaction(database, "readonly");
      const store = current.objectStore(OBJECT_STORE);
      const malformedKeys: IDBValidKey[] = [];
      let inspected = 0;
      const cursor = store.openCursor();
      cursor.addEventListener("success", () => {
        const item = cursor.result;
        if (!item || inspected >= limit) return;
        inspected += 1;
        if (shouldPruneDraftSnapshot(item.value, now))
          malformedKeys.push(item.primaryKey);
        item.continue();
      });
      const requests = [
        store
          .index(EXPIRY_INDEX)
          .getAllKeys(IDBKeyRange.upperBound(now), limit),
        store
          .index(SCHEMA_INDEX)
          .getAllKeys(
            IDBKeyRange.upperBound(DRAFT_RECOVERY_SCHEMA_VERSION - 1),
            limit,
          ),
        store
          .index(SCHEMA_INDEX)
          .getAllKeys(
            IDBKeyRange.lowerBound(DRAFT_RECOVERY_SCHEMA_VERSION + 1),
            limit,
          ),
      ];
      // IndexedDB aborts on request errors. A timeout also sends errors
      // to outstanding requests after the transaction has already aborted.
      current.addEventListener("complete", () =>
        resolve(
          [
            ...new Set([
              ...malformedKeys,
              ...requests.flatMap((request) => request.result),
            ]),
          ].slice(0, limit),
        ),
      );
      current.addEventListener("abort", () =>
        reject(
          current.error ??
            new Error("Expired browser drafts could not be inspected."),
        ),
      );
    });
    if (!keys.length) return 0;
    let removed = 0;
    await new Promise<void>((resolve, reject) => {
      const current = beginTransaction(database, "readwrite");
      const store = current.objectStore(OBJECT_STORE);
      // Another tab can replace an expired copy after the read-only scan.
      for (const key of keys) {
        const request = store.get(key);
        request.addEventListener("success", () => {
          if (
            request.result !== undefined &&
            shouldPruneDraftSnapshot(request.result, now)
          ) {
            store.delete(key);
            removed += 1;
          }
        });
      }
      current.addEventListener("complete", () => resolve());
      current.addEventListener("abort", () =>
        reject(
          current.error ??
            new Error("Expired browser drafts could not be pruned."),
        ),
      );
    });
    return removed;
  } finally {
    database.close();
  }
}

async function transaction<T>(
  mode: IDBTransactionMode,
  operation: (store: IDBObjectStore) => IDBRequest<T>,
  signal?: AbortSignal,
) {
  const database = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      // A late open after the sign-out deadline must never clear a later user's drafts.
      signal?.throwIfAborted();
      const current = beginTransaction(database, mode);
      const abort = () => current.abort();
      signal?.addEventListener("abort", abort, { once: true });
      const detach = () => signal?.removeEventListener("abort", abort);
      current.addEventListener("complete", detach);
      current.addEventListener("abort", detach);
      let request: IDBRequest<T>;
      try {
        request = operation(current.objectStore(OBJECT_STORE));
      } catch (error) {
        current.abort();
        reject(error);
        return;
      }
      let result: T;
      request.addEventListener("success", () => {
        result = request.result;
      });
      request.addEventListener("error", () =>
        reject(request.error ?? new Error("Draft recovery operation failed.")),
      );
      current.addEventListener("complete", () => resolve(result));
      current.addEventListener("abort", () =>
        reject(
          current.error ?? new Error("Draft recovery transaction aborted."),
        ),
      );
    });
  } finally {
    database.close();
  }
}

function readGeneration(store: IDBObjectStore): IDBRequest<string> {
  const request = store.transaction.objectStore(METADATA).get(GENERATION);
  request.addEventListener("success", () => {
    if (typeof request.result !== "string" || !request.result)
      store.transaction.abort();
  });
  return request;
}

// A submitted assignment can reopen at a strictly higher revision.
// A returned assignment (null) cannot be edited again. Keep only the
// cutoff with the browser generation, never a copy of the review text.
function recoveryClosed(cutoff: number | null | undefined, revision: string) {
  return (
    cutoff !== undefined && (cutoff === null || Number(revision) <= cutoff)
  );
}

// Deployed browsers keyed reviews by assignment ID alone. Read both keys
// inside the same transaction as the close marker so a concurrent submit
// cannot resurrect an old copy during the move.
function readReviewCopies(
  store: IDBObjectStore,
  scope: DraftRecoveryScope,
  key: string,
  submittedRevision: number | null | undefined,
  receive?: (
    snapshot: unknown,
    cutoff: number | null | undefined,
    newlyClosedThrough?: number,
  ) => void,
) {
  if (
    submittedRevision !== undefined &&
    submittedRevision !== null &&
    (!Number.isSafeInteger(submittedRevision) || submittedRevision < 1)
  )
    throw new Error("The submitted review revision is invalid.");
  const { assignedAt, ...previousScope } = scope;
  if (
    scope.recordType !== "review" ||
    assignedAt === undefined ||
    !Number.isSafeInteger(assignedAt) ||
    assignedAt <= 0 ||
    draftRecoveryKey(scope) !== key
  )
    throw new Error(
      "Review recovery requires the current assignment and its creation time.",
    );
  const metadata = store.transaction.objectStore(METADATA);
  const marker = metadata.get(key);
  const previousKey = draftRecoveryKey(previousScope);
  const previous = store.get(previousKey);
  const current = store.get(key);
  current.addEventListener("success", () => {
    // A reopening can be the first evidence of submission in this browser.
    // Advance the marker atomically with retirement of either stored key.
    let closedThrough: number | null | undefined = marker.result;
    if (
      submittedRevision !== undefined &&
      closedThrough !== null &&
      (submittedRevision === null ||
        closedThrough === undefined ||
        submittedRevision > closedThrough)
    ) {
      closedThrough = submittedRevision;
      metadata.put(closedThrough, key);
    }
    const advanced =
      closedThrough !== marker.result && typeof closedThrough === "number"
        ? closedThrough
        : undefined;
    function readCopy(value: unknown, expectedKey: string) {
      if (value === undefined) return;
      if (
        !isDraftSnapshot(value) ||
        draftRecoveryKey(value) !== expectedKey ||
        value.key !== expectedKey ||
        !Number.isSafeInteger(Number(value.serverRevision))
      ) {
        store.transaction.abort();
        return;
      }
      if (recoveryClosed(closedThrough, value.serverRevision)) {
        store.delete(expectedKey);
        return;
      }
      return value;
    }
    const snapshot = readCopy(current.result, key);
    const deployed = readCopy(previous.result, previousKey);
    // A copy already written for this specific assignment takes precedence.
    if (
      snapshot ||
      !deployed ||
      deployed.savedAt < assignedAt * 1000 ||
      shouldPruneDraftSnapshot(deployed)
    ) {
      receive?.(snapshot, closedThrough, advanced);
      return;
    }
    const migrated = { ...deployed, key, assignedAt };
    store.put(migrated);
    store.delete(previousKey);
    receive?.(migrated, closedThrough, advanced);
  });
}

export class DraftCopyChangedError extends Error {}

export const indexedDbDraftSnapshotStore: DraftSnapshotStore = {
  generation: () => transaction("readonly", readGeneration),
  async discardSubmission(key) {
    // Like a returned assignment, a permanently discarded application
    // cannot reopen. Record that fact atomically with removing its text.
    await transaction("readwrite", (store) => {
      store.transaction.objectStore(METADATA).put(null, key);
      store.delete(key);
      return readGeneration(store);
    });
  },
  async closeReview(scope, submittedRevision) {
    if (submittedRevision === undefined)
      throw new Error(
        "Closing review recovery requires a submitted revision or an explicit return.",
      );
    const key = draftRecoveryKey(scope);
    await transaction("readwrite", (store) => {
      readReviewCopies(store, scope, key, submittedRevision);
      return readGeneration(store);
    });
  },
  async get<T>(key: string, review?: ReviewRecoveryRead) {
    let value: unknown;
    let closed = false;
    let newlyClosedThrough: number | undefined;
    const generation = await transaction(
      review ? "readwrite" : "readonly",
      (store) => {
        if (review) {
          readReviewCopies(
            store,
            review.scope,
            key,
            review.closedThrough,
            (snapshot, cutoff, advanced) => {
              closed = recoveryClosed(cutoff, review.revision);
              newlyClosedThrough = advanced;
              value = snapshot;
            },
          );
        } else {
          const marker = store.transaction.objectStore(METADATA).get(key);
          const request = store.get(key);
          request.addEventListener("success", () => {
            closed = marker.result === null;
            value = request.result;
          });
        }
        return readGeneration(store);
      },
    );
    if (closed || value === undefined)
      return { snapshot: null, generation, closed, newlyClosedThrough };
    if (!isDraftSnapshot(value)) {
      throw new Error(
        "The saved browser draft is invalid and was not restored.",
      );
    }
    return {
      snapshot: value as DraftSnapshot<T>,
      generation,
      newlyClosedThrough,
    };
  },
  async put<T>(
    snapshot: DraftSnapshot<T>,
    generation: string,
    expected: DraftSnapshot<unknown> | null,
    canPersist: () => boolean,
  ) {
    let written = false;
    const observed = await transaction("readwrite", (store) => {
      // The generation detects a browser-wide clear. Within a generation,
      // replace only the copy this editor observed, including its absence.
      const current = readGeneration(store);
      const cutoff =
        snapshot.recordType === "review" || snapshot.recordType === "submission"
          ? store.transaction.objectStore(METADATA).get(snapshot.key)
          : null;
      const prior = store.get(snapshot.key);
      prior.addEventListener("success", () => {
        if (current.result !== generation || !canPersist()) return;
        if (cutoff && recoveryClosed(cutoff.result, snapshot.serverRevision))
          return;
        const matches = expected
          ? sameDraftCopy(prior.result, expected)
          : prior.result === undefined;
        if (!matches) return;
        store.put(snapshot);
        written = true;
      });
      return current;
    });
    return { generation: observed, written };
  },
  async delete(key: string, expected?: DraftDeleteGuard) {
    // Clearing a saved revision can supersede the editor's initial load.
    // Return the generation that subsequent edits must use in that case.
    let replaced = false;
    const generation = await transaction("readwrite", (store) => {
      const current = readGeneration(store);
      if (!expected) store.delete(key);
      else {
        const request = store.get(key);
        request.addEventListener("success", () => {
          // Requests run in order inside this write transaction. A clear
          // can remove the reviewed copy entirely or replace its generation.
          if (current.result !== expected.generation) return;
          if (!expected.snapshot) {
            replaced = request.result !== undefined;
            return;
          }
          if (!sameDraftCopy(request.result, expected.snapshot)) {
            replaced = true;
            return;
          }
          store.delete(key);
        });
      }
      return current;
    });
    if (replaced)
      throw new DraftCopyChangedError(
        "The browser copy changed. Retry recovery to review it before discarding.",
      );
    return generation;
  },
  async clear(generation, signal, verify) {
    await transaction(
      "readwrite",
      (store) => {
        // Another tab can complete cleanup during the confirmation or
        // database open. Verify both authorities in this write transaction.
        const current = readGeneration(store);
        current.addEventListener("success", () => {
          try {
            verify(current.result);
            const metadata = store.transaction.objectStore(METADATA);
            metadata.clear();
            metadata.put(generation, GENERATION);
            store.clear();
          } catch {
            store.transaction.abort();
          }
        });
        return current;
      },
      signal,
    );
  },
};
