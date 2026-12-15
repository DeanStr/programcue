export const DRAFT_RECOVERY_SCHEMA_VERSION = 1;
export const DRAFT_RECOVERY_TTL_MS = 24 * 60 * 60 * 1_000;
export const DRAFTS_CLEARED_EVENT = "program-cue-drafts-cleared";
export const DRAFT_RECOVERY_CHANNEL_NAME = "program-cue-draft-recovery-v1";

export type DraftRecoveryScope = {
  eventId: string;
  personId: string;
  recordType: string;
  recordId: string;
  assignedAt?: number;
};

export type DraftSnapshot<T> = DraftRecoveryScope & {
  key: string;
  schemaVersion: number;
  serverRevision: string;
  payload: T;
  savedAt: number;
  expiresAt: number;
  writerId: string;
  // Existing browser copies predate per-writer sequences. Only a read
  // can lack this value. All newly written copies must have one.
  writeSequence?: number;
};

export type DraftRecoveryState =
  | "checking"
  | "idle"
  | "saving"
  | "saved"
  | "offline"
  | "retry_required"
  | "incompatible"
  | "restore_available"
  | "restored"
  | "conflict";

export type DraftSnapshotAssessment =
  | "expired"
  | "incompatible"
  | "restore_available"
  | "conflict";

export type ReviewedDraft = {
  generation: string;
  snapshot: DraftSnapshot<unknown>;
};

export type ExpectedDraft =
  | ReviewedDraft
  | { generation: string; snapshot: null };

// Conditional deletion needs the identity of a draft, never its private text.
type DraftIdentity = Pick<
  DraftSnapshot<unknown>,
  "key" | "writerId" | "writeSequence" | "savedAt"
>;
export type DraftDeleteGuard = {
  generation: string;
  snapshot: DraftIdentity | null;
};

export function sameDraftCopy(
  snapshot: DraftSnapshot<unknown> | null | undefined,
  expected: DraftIdentity,
) {
  return (
    snapshot?.key === expected.key &&
    snapshot.writerId === expected.writerId &&
    snapshot.writeSequence === expected.writeSequence &&
    snapshot.savedAt === expected.savedAt
  );
}

export type ReviewRecoveryRead = {
  scope: DraftRecoveryScope;
  revision: string;
  closedThrough?: number;
};

export type DraftSnapshotStore = {
  generation(): Promise<string>;
  get<T>(
    key: string,
    review?: ReviewRecoveryRead,
  ): Promise<{
    snapshot: DraftSnapshot<T> | null;
    generation: string;
    closed?: boolean;
    newlyClosedThrough?: number;
  }>;
  discardSubmission(key: string): Promise<void>;
  closeReview(
    scope: DraftRecoveryScope,
    submittedRevision: number | null,
  ): Promise<void>;
  put<T>(
    snapshot: DraftSnapshot<T> & { writeSequence: number },
    generation: string,
    expected: DraftSnapshot<unknown> | null,
    canPersist: () => boolean,
  ): Promise<{ generation: string; written: boolean }>;
  delete(key: string, expected?: DraftDeleteGuard): Promise<string>;
  clear(
    generation: string,
    signal: AbortSignal,
    verify: (currentGeneration: string) => void,
  ): Promise<void>;
};

export type RecoveryMessage =
  | { type: "saved"; key: string; writerId: string }
  | { type: "cleared"; key: string; writerId?: string }
  | {
      type: "review_closed";
      key: string;
      submittedRevision: number | null;
      writerId?: never;
    }
  | { type: "clear_all"; writerId: string }
  | { type: "cleanup_warning_retired" };

type DraftRecoveryOperationKind = "load" | "save" | "mutation";
type DraftRecoveryOperationToken = {
  context: Record<DraftRecoveryOperationKind, number>;
  kind: DraftRecoveryOperationKind;
  sequence: number;
};

export type DraftRecoveryOperationGuard = {
  changeContext(): void;
  begin(kind: DraftRecoveryOperationKind): DraftRecoveryOperationToken;
  observe(kind: DraftRecoveryOperationKind): DraftRecoveryOperationToken;
  invalidate(kind: DraftRecoveryOperationKind): void;
  isCurrent(token: DraftRecoveryOperationToken): boolean;
  canPersist(token: DraftRecoveryOperationToken): boolean;
};

/**
 * IndexedDB work cannot be aborted reliably after its transaction starts.
 * Tokens prevent an older record or superseded operation from publishing its
 * completion into the currently rendered editor.
 */
export function createDraftRecoveryOperationGuard(): DraftRecoveryOperationGuard {
  let sequences = { load: 0, save: 0, mutation: 0 };
  function observe(kind: DraftRecoveryOperationKind) {
    return { context: sequences, kind, sequence: sequences[kind] };
  }
  return {
    observe,
    changeContext() {
      // Detaching the UI does not revoke an issued write or conditional
      // cleanup. Invalidation within the original editor still revokes it.
      sequences = { load: 0, save: 0, mutation: 0 };
    },
    canPersist(token) {
      return (
        token.kind !== "load" && token.sequence === token.context[token.kind]
      );
    },
    begin(kind) {
      sequences[kind] += 1;
      return observe(kind);
    },
    invalidate(kind) {
      sequences[kind] += 1;
    },
    isCurrent(token) {
      return (
        token.context === sequences && token.sequence === sequences[token.kind]
      );
    },
  };
}

export type UseDraftRecoveryOptions<T> = {
  scope: DraftRecoveryScope | null;
  serverRevision: string | number;
  payload: T;
  dirty: boolean;
  /** Only for editors where clean means the payload equals the server value. */
  clearOnRevert?: boolean;
  /** A discarded copy must not release a pending automatic server save. */
  pauseOnDiscard?: boolean;
  onRestore(payload: T, serverRevision: string): void;
  onRecordClosed?(): void;
  reviewClosedThrough?: number;
  isPayloadCompatible?(payload: unknown): payload is T;
  enabled?: boolean;
  debounceMs?: number;
};

export type DraftCommit<T> = {
  revision: string;
  createdRecordId?: string;
  payload?: T;
};

export type DraftRecoveryController<T> = {
  online: boolean;
  pendingChoice: "restore" | "discard" | null;
  choiceFailed: boolean;
  canDiscardRestored: boolean;
  unresolved: boolean;
  cleanupPending: boolean;
  state: DraftRecoveryState;
  candidate: DraftSnapshot<T> | null;
  message: string | null;
  restore(): Promise<void>;
  discard(): Promise<void>;
  retry(): Promise<void>;
  markServerSaved(): Promise<void>;
  verifySavedCopy(): Promise<boolean>;
  beginSubmission(submittedPayload?: T): void;
  hasSubmissionEdits(): boolean;
  preserveCleanup(normalize: (current: T) => T): void;
  // null ends a failed or interrupted submission without clearing its copy.
  finishSubmission(
    savedRecordId: string | null,
    commit?: DraftCommit<T>,
  ): Promise<void>;
  clear(): Promise<boolean>;
};

function nonEmpty(value: string, field: keyof DraftRecoveryScope) {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`Draft recovery ${field} is required.`);
  return trimmed;
}

export function draftRecoveryKey(scope: DraftRecoveryScope) {
  return JSON.stringify([
    DRAFT_RECOVERY_SCHEMA_VERSION,
    nonEmpty(scope.eventId, "eventId"),
    nonEmpty(scope.personId, "personId"),
    nonEmpty(scope.recordType, "recordType"),
    nonEmpty(scope.recordId, "recordId"),
    ...(scope.assignedAt === undefined ? [] : [scope.assignedAt]),
  ]);
}

export function assessDraftSnapshot(
  snapshot: Pick<
    DraftSnapshot<unknown>,
    "schemaVersion" | "serverRevision" | "savedAt" | "expiresAt"
  >,
  currentServerRevision: string | number,
  now = Date.now(),
): DraftSnapshotAssessment {
  if (draftSnapshotExpiry(snapshot) <= now) return "expired";
  if (snapshot.schemaVersion !== DRAFT_RECOVERY_SCHEMA_VERSION)
    return "incompatible";
  return snapshot.serverRevision === String(currentServerRevision)
    ? "restore_available"
    : "conflict";
}

export function draftSnapshotExpiry(
  snapshot: Pick<DraftSnapshot<unknown>, "savedAt" | "expiresAt">,
) {
  return Math.min(snapshot.expiresAt, snapshot.savedAt + DRAFT_RECOVERY_TTL_MS);
}

export function isDraftSnapshot(
  value: unknown,
): value is DraftSnapshot<unknown> {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<DraftSnapshot<unknown>>;
  return (
    typeof candidate.key === "string" &&
    typeof candidate.eventId === "string" &&
    typeof candidate.personId === "string" &&
    typeof candidate.recordType === "string" &&
    typeof candidate.recordId === "string" &&
    typeof candidate.schemaVersion === "number" &&
    typeof candidate.serverRevision === "string" &&
    typeof candidate.savedAt === "number" &&
    Number.isFinite(candidate.savedAt) &&
    typeof candidate.expiresAt === "number" &&
    Number.isFinite(candidate.expiresAt) &&
    typeof candidate.writerId === "string" &&
    (!Object.hasOwn(candidate, "writeSequence") ||
      (typeof candidate.writeSequence === "number" &&
        Number.isSafeInteger(candidate.writeSequence) &&
        candidate.writeSequence > 0)) &&
    Object.hasOwn(candidate, "payload")
  );
}

export function shouldPruneDraftSnapshot(value: unknown, now = Date.now()) {
  return (
    !isDraftSnapshot(value) ||
    draftSnapshotExpiry(value) <= now ||
    value.schemaVersion !== DRAFT_RECOVERY_SCHEMA_VERSION
  );
}
