import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  useBlocker,
  useFetcher,
  useLocation,
  useNavigate,
  useNavigation,
} from "react-router";
import {
  closeReviewRecovery,
  type DraftRecoveryScope,
  draftRecoveryKey,
  isDraftSignOutPending,
  useDraftRecovery,
} from "~/platform/drafts/draft-recovery";
import { useReviewWorkbenchAi } from "./review-workbench-ai";
import {
  isReviewRecoveryPayload,
  type RetainedReviewEdits,
  type ReviewRecoveryPayload,
  type ReviewWorkbenchAction,
  type ReviewWorkbenchActionData,
  type ReviewWorkbenchLoaderData,
} from "./review-workbench-contract";

type ClosedReview = {
  scope: DraftRecoveryScope;
  submittedRevision: number | null;
};

function awaitingReviewRemoval(
  pending: Set<ClosedReview>,
  owner: { eventId: string; personId: string },
) {
  return [...pending].some(
    ({ scope }) =>
      scope.eventId === owner.eventId && scope.personId === owner.personId,
  );
}

export function reviewSaveCoversCurrentEdits(
  savedEditGeneration: number | null,
  currentEditGeneration: number,
) {
  return (
    savedEditGeneration !== null &&
    savedEditGeneration === currentEditGeneration
  );
}

export function reviewCanAdoptServerPayload(
  currentEditGeneration: number,
  serverSyncedEditGeneration: number,
) {
  return currentEditGeneration === serverSyncedEditGeneration;
}
export function useReviewWorkbenchDraft({
  viewer,
  workspace: loaded,
}: ReviewWorkbenchLoaderData) {
  // An independent discussion post can revalidate the submitted revision
  // or select a different default assignment before the POST returns.
  // Keep the closing request, queue and cleanup on their original record.
  const { pathname, search, key: locationKey } = useLocation();
  const [pendingClose, setPendingClose] = useState<{
    locationKey: string;
    eventId: string;
    personId: string;
    workspace: ReviewWorkbenchLoaderData["workspace"];
  }>();
  const pinned =
    pendingClose?.locationKey === locationKey &&
    pendingClose.eventId === viewer.eventId &&
    pendingClose.personId === viewer.personId;
  const workspace = pinned ? pendingClose.workspace : loaded;
  // An assignment ID can be reused after a demo reset. Drafts and closure
  // markers belong to one assignment, including its later review revisions.
  const selectedAssignmentId = workspace.selected?.id ?? null;
  const assignedAt = workspace.selected?.assignedAt;
  const reopenedRevision = workspace.review?.reopenedRevision;
  const reviewScope = useMemo(
    () =>
      selectedAssignmentId
        ? {
            eventId: viewer.eventId,
            personId: viewer.personId,
            recordType: "review",
            recordId: selectedAssignmentId,
            assignedAt,
          }
        : null,
    [viewer.eventId, viewer.personId, selectedAssignmentId, assignedAt],
  );
  // Submission and reopening both start a fresh form. The last reopen
  // stays stable as subsequent autosaves advance the editable revision.
  const assignmentKey = JSON.stringify([
    viewer.eventId,
    viewer.personId,
    selectedAssignmentId,
    assignedAt,
    workspace.selected?.status === "submitted"
      ? workspace.review?.revision
      : reopenedRevision,
  ]);
  const fetcher = useFetcher<ReviewWorkbenchAction>({
    key: `review-workbench:${assignmentKey}`,
  });
  const navigate = useNavigate();
  const formRef = useRef<HTMLFormElement>(null);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const editGeneration = useRef(0);
  const serverSyncedEditGeneration = useRef(0);
  const inFlightSaveGeneration = useRef<number | null>(null);
  const visit = JSON.stringify([viewer.eventId, viewer.personId, locationKey]);
  const previousEditor = useRef({
    visit,
    assignmentKey,
    selected: workspace.selected,
  });
  const [retainedEdits, setRetainedEdits] = useState<RetainedReviewEdits[]>([]);
  const [conflictOpen, setConflictOpen] = useState(false);
  const [abstentionOpen, setAbstentionOpen] = useState(false);
  const [submitMode, setSubmitMode] = useState<"stay" | "next" | null>(null);
  const [dirty, setDirty] = useState(false);
  const [editVersion, setEditVersion] = useState(0);
  /* The revision sent with the next save is the last revision the server
     acknowledged for this assignment. It must not be read directly from
     fetcher.data: React Router can retain a previous response while another
     edit is being queued, and a retained response is not a new CAS token. */
  const [acknowledgedRevision, setAcknowledgedRevision] = useState(
    workspace.review?.revision ?? 0,
  );
  const acknowledgedRevisionRef = useRef(acknowledgedRevision);
  const [queuedNavigation, setQueuedNavigation] = useState<{
    assignmentKey: string;
    href: string;
  } | null>(null);
  // A history change or an ordinary queue link can supersede a blocked
  // selection. Ignore it before effects can submit the newly mounted form.
  const pendingNavigation =
    queuedNavigation?.assignmentKey === assignmentKey
      ? queuedNavigation.href
      : null;
  const returned =
    !!selectedAssignmentId &&
    fetcher.state === "idle" &&
    fetcher.data?.clearedAssignmentId === selectedAssignmentId;
  // The result belongs to this assignment until its explicit destination
  // loads. A reopened review has a higher revision than this submission.
  const submission =
    selectedAssignmentId &&
    fetcher.state === "idle" &&
    fetcher.data?.submittedAssignmentId === selectedAssignmentId &&
    typeof fetcher.data.revision === "number" &&
    fetcher.data.revision >= (workspace.review?.revision ?? 0)
      ? fetcher.data
      : null;
  const readOnly = workspace.selected?.status === "submitted" || !!submission;
  // A final request must freeze the submitted values without claiming
  // success or stopping local recovery before it is acknowledged.
  const intent = fetcher.formData?.get("intent");
  const [closedReview, setClosedReview] = useState<{
    assignmentKey: string;
    revision: number;
  } | null>(null);
  const closedElsewhere =
    !readOnly &&
    !returned &&
    closedReview?.assignmentKey === assignmentKey &&
    closedReview.revision === acknowledgedRevision;
  const onReviewClosed = useCallback(() => {
    setClosedReview({ assignmentKey, revision: acknowledgedRevision });
    setConflictOpen(false);
    setAbstentionOpen(false);
    setSubmitMode(null);
    setQueuedNavigation(null);
  }, [assignmentKey, acknowledgedRevision]);
  const closing =
    intent === "submit" || intent === "conflict" || intent === "abstain";
  useEffect(() => {
    if (closing && !pinned) {
      setPendingClose({
        locationKey,
        eventId: viewer.eventId,
        personId: viewer.personId,
        workspace,
      });
    } else if (
      pendingClose &&
      (!pinned || (!closing && !submission && !returned))
    ) {
      setPendingClose(undefined);
    }
  }, [
    closing,
    locationKey,
    pendingClose,
    pinned,
    returned,
    submission,
    viewer.eventId,
    viewer.personId,
    workspace,
  ]);
  // Keep the keyed fetcher mounted until it acknowledges the closure.
  // The event switcher and demo role switch perform full document loads,
  // so they must also wait for IndexedDB to commit before leaving.
  // Sign-out performs its own global cleanup and must never wait for
  // an unrelated request or be replaced by its queue navigation.
  const signingOut = useNavigation().location?.pathname === "/sign-out";
  const pendingRemovals = useRef(new Set<ClosedReview>());
  const documentExit = useRef<{
    leave: () => void;
    awaitingResponse: boolean;
    eventId: string;
    personId: string;
  } | null>(null);
  const blockedNavigation = useBlocker(({ nextLocation }) => {
    // All subsequent router navigation supersedes a deferred document
    // exit, even while the new destination or cleanup is pending.
    documentExit.current = null;
    if (nextLocation.pathname === "/sign-out") return false;
    return closing || signingOut || isDraftSignOutPending();
  });
  function deferDocumentExit(leave: () => void) {
    if (isDraftSignOutPending() || signingOut) return true;
    if (!closing && !awaitingReviewRemoval(pendingRemovals.current, viewer))
      return false;
    if (blockedNavigation.state === "blocked") blockedNavigation.reset();
    setQueuedNavigation(null);
    documentExit.current = {
      leave,
      awaitingResponse: closing,
      eventId: viewer.eventId,
      personId: viewer.personId,
    };
    return true;
  }
  const editingLocked = closedElsewhere || readOnly || returned || closing;
  const submittedRevision =
    submission?.revision ??
    (workspace.selected?.status === "submitted"
      ? workspace.review?.revision
      : null);
  const revision = acknowledgedRevision;
  const committedWarning = Boolean(
    fetcher.data &&
      "committed" in fetcher.data &&
      fetcher.data.committed === true,
  );
  // A retry retains the previous action data until it settles. A queue
  // selection during that request belongs to the new attempt.
  const saveFailed = Boolean(
    fetcher.state === "idle" &&
      fetcher.data &&
      !committedWarning &&
      ("error" in fetcher.data || ("ok" in fetcher.data && !fetcher.data.ok)),
  );
  const handledClosure = useRef<typeof fetcher.data>(undefined);
  // The destination has a fresh form and fetcher. Carry only the completed
  // submission or return notice across this navigation, never its editing state.
  const [carriedNotice, setCarriedNotice] = useState<{
    eventId: string;
    personId: string;
    destination: string;
    result: ReviewWorkbenchActionData;
  }>();
  const completionNotice =
    carriedNotice?.destination === pathname + search &&
    carriedNotice.eventId === viewer.eventId &&
    carriedNotice.personId === viewer.personId &&
    fetcher.state === "idle" &&
    !fetcher.data
      ? carriedNotice.result
      : undefined;
  useEffect(() => {
    if (carriedNotice && !submission && !returned && !completionNotice)
      setCarriedNotice(undefined);
  }, [carriedNotice, submission, returned, completionNotice]);
  const serverRecoveryPayload = useMemo<ReviewRecoveryPayload>(
    () => ({
      scores: Object.fromEntries(
        workspace.criteria.map((criterion) => {
          const value = workspace.review?.scores[criterion.id];
          return [
            criterion.id,
            typeof value === "boolean"
              ? value
                ? "yes"
                : "no"
              : String(value ?? ""),
          ];
        }),
      ),
      recommendation: workspace.review?.recommendation ?? "",
      confidence: String(workspace.review?.confidence ?? ""),
      submitterFeedback: workspace.review?.submitterFeedback ?? "",
      privateNotes: workspace.review?.privateNotes ?? "",
      aiSuggestionId: workspace.review?.aiSuggestionId ?? null,
      aiImportedCriterionIds: workspace.review?.importedCriterionIds ?? [],
      conflictAffirmed: workspace.review?.conflictAffirmedAt ? "affirmed" : "",
    }),
    [workspace.criteria, workspace.review],
  );
  const [recoveryPayload, setRecoveryPayload] = useState(serverRecoveryPayload);
  const {
    suggestionImport,
    setSuggestionImport,
    confirmedAiCriterionIds,
    setConfirmedAiCriterionIds,
    unchangedAiCriterionIds,
    applyReviewerAiSuggestion,
    setAiCriterionConfirmed,
  } = useReviewWorkbenchAi(workspace, recoveryPayload, editingLocked);
  const restoreReview = useCallback(
    (payload: ReviewRecoveryPayload) => {
      const form = formRef.current;
      if (!form) return;
      const setValue = (name: string, value: string) => {
        const control = form.elements.namedItem(name);
        if (
          control instanceof HTMLInputElement ||
          control instanceof HTMLSelectElement ||
          control instanceof HTMLTextAreaElement
        ) {
          control.value = value;
          return;
        }
        // A scale is a radio group, and its value setter only ever checks a
        // matching sibling. An unanswered criterion has no sibling to match, so
        // it has to be cleared explicitly or the recovered draft keeps whatever
        // the server copy had checked.
        if (
          typeof RadioNodeList !== "undefined" &&
          control instanceof RadioNodeList
        ) {
          if (value === "") {
            for (const option of Array.from(control))
              if (option instanceof HTMLInputElement) option.checked = false;
            return;
          }
          control.value = value;
        }
      };
      for (const [criterionId, value] of Object.entries(payload.scores))
        setValue(`score:${criterionId}`, value);
      setValue("recommendation", payload.recommendation);
      setValue("confidence", payload.confidence);
      setValue("submitterFeedback", payload.submitterFeedback);
      setValue("privateNotes", payload.privateNotes);
      setValue("conflictAffirmed", payload.conflictAffirmed);
      setSuggestionImport({
        suggestionId: payload.aiSuggestionId,
        importedCriterionIds: payload.aiImportedCriterionIds,
      });
      setConfirmedAiCriterionIds(new Set());
      setRecoveryPayload(payload);
      setDirty(true);
      editGeneration.current += 1;
      setEditVersion((current) => current + 1);
    },
    [setSuggestionImport, setConfirmedAiCriterionIds],
  );
  const recovery = useDraftRecovery({
    scope: reviewScope,
    serverRevision: revision,
    payload: recoveryPayload,
    dirty,
    onRestore: restoreReview,
    onRecordClosed: onReviewClosed,
    // Reopening increments the submitted revision. A different browser
    // may never have seen the review while it was locked.
    reviewClosedThrough:
      reopenedRevision == null ? undefined : reopenedRevision - 1,
    isPayloadCompatible: isReviewRecoveryPayload,
    enabled: Boolean(
      workspace.selected && !readOnly && !returned && !closedElsewhere,
    ),
  });
  const clearAutosaveTimer = useCallback(() => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    saveTimer.current = null;
  }, []);
  const cancelAutosave = useCallback(() => {
    clearAutosaveTimer();
    setDirty(false);
  }, [clearAutosaveTimer]);
  const actionsLocked =
    editingLocked ||
    recovery.pendingChoice !== null ||
    fetcher.state !== "idle";
  // A failed restore or discard must not send the text the reviewer was
  // trying to replace. An explicit Save draft remains available.
  const autosavePaused = actionsLocked || recovery.choiceFailed;
  const flushAutosave = useCallback(() => {
    // Fetcher idleness can arrive before the acknowledgement effect advances
    // the revision. Keep ownership of that save until it is processed, so a
    // queued navigation cannot submit newer edits with the previous revision.
    if (
      autosavePaused ||
      !dirty ||
      saveFailed ||
      inFlightSaveGeneration.current !== null ||
      !formRef.current
    )
      return false;
    const values = new FormData(formRef.current);
    values.set("intent", "save");
    values.set("revision", String(revision));
    inFlightSaveGeneration.current = editGeneration.current;
    // Keep recovery eligible until the server acknowledges this edit.
    clearAutosaveTimer();
    recovery.beginSubmission();
    void fetcher.submit(values, { method: "post" });
    return true;
  }, [
    clearAutosaveTimer,
    dirty,
    autosavePaused,
    fetcher.submit,
    recovery.beginSubmission,
    revision,
    saveFailed,
  ]);
  // A submitted or returned assignment is closed. Remove its private
  // snapshot even when the editor never adopted that recovery copy.
  const [unremoved, setUnremoved] = useState<ClosedReview[]>([]);
  const removeClosedReview = useCallback(async (closed: ClosedReview) => {
    const { scope, submittedRevision } = closed;
    const key = draftRecoveryKey(scope);
    const matches = (item: ClosedReview) =>
      draftRecoveryKey(item.scope) === key &&
      item.submittedRevision === submittedRevision;
    pendingRemovals.current.add(closed);
    try {
      await closeReviewRecovery(scope, submittedRevision);
      setUnremoved((previous) => previous.filter((item) => !matches(item)));
    } catch {
      setUnremoved((previous) => [
        ...previous.filter((item) => !matches(item)),
        closed,
      ]);
      return;
    }
    for (const entry of pendingRemovals.current) {
      if (matches(entry)) pendingRemovals.current.delete(entry);
    }
    const exit = documentExit.current;
    if (
      exit &&
      !exit.awaitingResponse &&
      !awaitingReviewRemoval(pendingRemovals.current, exit)
    ) {
      documentExit.current = null;
      if (!isDraftSignOutPending()) exit.leave();
    }
  }, []);
  const failedCleanup = unremoved.find(
    ({ scope }) =>
      scope.eventId === viewer.eventId && scope.personId === viewer.personId,
  );
  useEffect(() => {
    // Loading an already submitted review also retires any unresolved
    // copy. The submitting fetcher handles its own acknowledgement below.
    if (!readOnly || submission || !reviewScope) return;
    if (submittedRevision === undefined)
      throw new Error("The submitted review revision is missing.");
    void removeClosedReview({ scope: reviewScope, submittedRevision });
  }, [
    readOnly,
    submission,
    submittedRevision,
    removeClosedReview,
    reviewScope,
  ]);
  const handledSavedRevision = useRef<number | null>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Each edit generation deliberately restarts the autosave timer even though the generation value is not submitted.
  useEffect(() => {
    if (
      autosavePaused ||
      conflictOpen ||
      abstentionOpen ||
      submitMode !== null ||
      saveFailed ||
      !dirty
    )
      return;
    if (!formRef.current) return;
    saveTimer.current = setTimeout(flushAutosave, 1_000);
    return clearAutosaveTimer;
  }, [
    abstentionOpen,
    clearAutosaveTimer,
    conflictOpen,
    dirty,
    editVersion,
    flushAutosave,
    autosavePaused,
    saveFailed,
    submitMode,
  ]);
  useEffect(() => {
    if (saveFailed && !readOnly) setDirty(true);
  }, [readOnly, saveFailed]);
  useEffect(() => {
    const leavingSession = signingOut || isDraftSignOutPending();
    if (leavingSession) {
      documentExit.current = null;
      setQueuedNavigation(null);
      if (blockedNavigation.state === "blocked") blockedNavigation.reset();
      // A closure still owns cleanup. Ordinary saves have no destination
      // once sign-out starts, regardless of when they are acknowledged.
      if (!returned && !submission) return;
    }
    // A confirmed submission or return has already settled this draft.
    // Honour a later queue selection without sending a second form POST.
    if (returned || submission) {
      if (handledClosure.current === fetcher.data) return;
      handledClosure.current = fetcher.data;
      setConflictOpen(false);
      setAbstentionOpen(false);
      setDirty(false);
      setQueuedNavigation(null);
      if (!reviewScope || submittedRevision === undefined)
        throw new Error(
          "The closed review is missing its assignment or revision.",
        );
      if (blockedNavigation.state === "blocked") documentExit.current = null;
      const closed = { scope: reviewScope, submittedRevision };
      if (documentExit.current) documentExit.current.awaitingResponse = false;
      void removeClosedReview(closed);
      if (documentExit.current || leavingSession) return;
      const destination = submission?.nextAssignmentId ?? selectedAssignmentId;
      const href =
        submission && destination
          ? `/review/workbench?assignment=${encodeURIComponent(destination)}`
          : "/review/workbench";
      const historyTarget =
        blockedNavigation.state === "blocked"
          ? blockedNavigation.location
          : null;
      const target = historyTarget
        ? historyTarget.pathname + historyTarget.search
        : (pendingNavigation ?? href);
      if (fetcher.data?.message) {
        // The loader redirects a recused selection to the default queue.
        // Match only the assignment this action actually returned.
        const requested = new URL(target, window.location.origin);
        const recused =
          returned &&
          requested.pathname === "/review/workbench" &&
          requested.searchParams.get("assignment") === selectedAssignmentId;
        setCarriedNotice({
          eventId: viewer.eventId,
          personId: viewer.personId,
          destination: recused ? "/review/workbench" : target,
          result: fetcher.data,
        });
      }
      if (blockedNavigation.state === "blocked") {
        blockedNavigation.proceed();
        return;
      }
      void navigate(target, {
        replace: !pendingNavigation && !submission?.nextAssignmentId,
      });
      return;
    }
    if (fetcher.state === "idle") {
      if (documentExit.current?.awaitingResponse) documentExit.current = null;
      if (blockedNavigation.state === "blocked") blockedNavigation.reset();
    }
    // A queued selection must wait for the recovery decision as well as a
    // pending save. Flush only the resulting editor contents.
    if (!pendingNavigation || autosavePaused) return;
    if (saveFailed) {
      setQueuedNavigation(null);
      return;
    }
    if (dirty) {
      flushAutosave();
      return;
    }
    setQueuedNavigation(null);
    void navigate(pendingNavigation);
  }, [
    dirty,
    autosavePaused,
    fetcher.data,
    fetcher.state,
    blockedNavigation,
    signingOut,
    removeClosedReview,
    reviewScope,
    submittedRevision,
    flushAutosave,
    navigate,
    pendingNavigation,
    returned,
    saveFailed,
    selectedAssignmentId,
    submission,
    viewer.eventId,
    viewer.personId,
  ]);
  const retainEdits = useEffectEvent(
    (previous: typeof previousEditor.current) => {
      // A discussion refresh can lock the review or advance the default
      // selection. Its browser copy is gone after submission. Keep unsaved
      // edits only for export during this visit, separate from the new form.
      const prior = previous.selected;
      if (previous.visit === visit && prior && dirty) {
        setRetainedEdits((edits) => [
          ...edits,
          {
            editorKey: previous.assignmentKey,
            assignmentId: prior.id,
            title: prior.title,
            payload: recoveryPayload,
          },
        ]);
      }
    },
  );
  useEffect(() => {
    const previous = previousEditor.current;
    previousEditor.current = {
      visit,
      assignmentKey,
      selected: workspace.selected,
    };
    if (previous.visit !== visit) setRetainedEdits([]);
    if (previous.assignmentKey !== assignmentKey) {
      retainEdits(previous);
      const exit = documentExit.current;
      if (
        exit &&
        (exit.personId !== viewer.personId || exit.eventId !== viewer.eventId)
      )
        documentExit.current = null;
      setSubmitMode(null);
      setConflictOpen(false);
      setAbstentionOpen(false);
      setQueuedNavigation(null);
      editGeneration.current = 0;
      serverSyncedEditGeneration.current = 0;
      inFlightSaveGeneration.current = null;
      handledSavedRevision.current = null;
      acknowledgedRevisionRef.current = workspace.review?.revision ?? 0;
      setAcknowledgedRevision(workspace.review?.revision ?? 0);
      setDirty(false);
      setRecoveryPayload(serverRecoveryPayload);
      setSuggestionImport({
        suggestionId: workspace.review?.aiSuggestionId ?? null,
        importedCriterionIds: workspace.review?.importedCriterionIds ?? [],
      });
      setConfirmedAiCriterionIds(
        new Set(workspace.review?.confirmedAiCriterionIds ?? []),
      );
      return;
    }
    if (
      reviewCanAdoptServerPayload(
        editGeneration.current,
        serverSyncedEditGeneration.current,
      )
    ) {
      setRecoveryPayload(serverRecoveryPayload);
      setSuggestionImport({
        suggestionId: workspace.review?.aiSuggestionId ?? null,
        importedCriterionIds: workspace.review?.importedCriterionIds ?? [],
      });
    }
  }, [
    assignmentKey,
    visit,
    workspace.selected,
    viewer.eventId,
    viewer.personId,
    serverRecoveryPayload,
    workspace.review?.aiSuggestionId,
    workspace.review?.confirmedAiCriterionIds,
    workspace.review?.importedCriterionIds,
    workspace.review?.revision,
    setSuggestionImport,
    setConfirmedAiCriterionIds,
  ]);
  useEffect(() => {
    if (fetcher.state !== "idle" || !fetcher.data || returned || submission)
      return;
    if (
      "revision" in fetcher.data &&
      typeof fetcher.data.revision === "number" &&
      !saveFailed &&
      handledSavedRevision.current !== fetcher.data.revision
    ) {
      handledSavedRevision.current = fetcher.data.revision;
      const savedEditGeneration = inFlightSaveGeneration.current;
      inFlightSaveGeneration.current = null;
      /* A response is only an acknowledgement for the request currently
         owned by this assignment. Older retained responses cannot advance
         the revision token or clear a newer draft. */
      if (
        savedEditGeneration === null ||
        fetcher.data.revision <= acknowledgedRevisionRef.current
      ) {
        return;
      }
      acknowledgedRevisionRef.current = fetcher.data.revision;
      setAcknowledgedRevision(fetcher.data.revision);
      // Recovery follows the acknowledged revision even when the editor
      // already contains a later generation of feedback or scores.
      void recovery.finishSubmission(selectedAssignmentId, {
        revision: String(fetcher.data.revision),
      });
      if (
        reviewSaveCoversCurrentEdits(
          savedEditGeneration,
          editGeneration.current,
        )
      ) {
        serverSyncedEditGeneration.current = editGeneration.current;
        setDirty(false);
      }
    } else if (saveFailed) {
      inFlightSaveGeneration.current = null;
      void recovery.finishSubmission(null);
    }
  }, [
    fetcher.data,
    fetcher.state,
    returned,
    submission,
    recovery.finishSubmission,
    saveFailed,
    selectedAssignmentId,
  ]);
  useEffect(() => {
    const serverRevision = workspace.review?.revision ?? 0;
    if (
      fetcher.state === "idle" &&
      !dirty &&
      inFlightSaveGeneration.current === null &&
      serverRevision > acknowledgedRevisionRef.current
    ) {
      acknowledgedRevisionRef.current = serverRevision;
      setAcknowledgedRevision(serverRevision);
    }
  }, [dirty, fetcher.state, workspace.review?.revision]);
  function markDirty(criterionId?: string) {
    if (saveFailed) fetcher.reset();
    if (criterionId) {
      setConfirmedAiCriterionIds((current) => {
        if (!current.has(criterionId)) return current;
        const next = new Set(current);
        next.delete(criterionId);
        return next;
      });
    }
    editGeneration.current += 1;
    setDirty(true);
    setEditVersion((current) => current + 1);
  }
  function captureRecoveryPayload(form: HTMLFormElement) {
    const values = new FormData(form);
    setRecoveryPayload({
      scores: Object.fromEntries(
        workspace.criteria.map((criterion) => [
          criterion.id,
          String(values.get(`score:${criterion.id}`) ?? ""),
        ]),
      ),
      recommendation: String(values.get("recommendation") ?? ""),
      confidence: String(values.get("confidence") ?? ""),
      submitterFeedback: String(values.get("submitterFeedback") ?? ""),
      privateNotes: String(values.get("privateNotes") ?? ""),
      aiSuggestionId: suggestionImport.suggestionId,
      aiImportedCriterionIds: suggestionImport.importedCriterionIds,
      conflictAffirmed: String(values.get("conflictAffirmed") ?? ""),
    });
  }
  function requestAssignmentNavigation(href: string) {
    if (signingOut || isDraftSignOutPending()) {
      setQueuedNavigation(null);
      return;
    }
    // An explicit choice made after Back or a full-page exit supersedes it.
    if (blockedNavigation.state === "blocked") blockedNavigation.reset();
    documentExit.current = null;
    if (closedElsewhere) {
      void navigate(href);
      return;
    }
    if (saveFailed) return;
    if (dirty || fetcher.state !== "idle" || recovery.pendingChoice) {
      setQueuedNavigation({ assignmentKey, href });
      return;
    }
    setQueuedNavigation(null);
    void navigate(href);
  }
  return {
    // Discussion has its own fetcher. Refresh its thread only for the
    // same selection while waiting for review acknowledgement.
    workspace:
      pinned &&
      loaded.selected?.id === workspace.selected?.id &&
      loaded.selected?.assignedAt === workspace.selected?.assignedAt
        ? { ...workspace, discussion: loaded.discussion }
        : workspace,
    editorKey: assignmentKey,
    deferDocumentExit,
    fetcher,
    formRef,
    editGeneration,
    inFlightSaveGeneration,
    conflictOpen,
    setConflictOpen,
    abstentionOpen,
    setAbstentionOpen,
    submitMode,
    setSubmitMode,
    dirty,
    readOnly,
    closedElsewhere,
    retainedEdits: previousEditor.current.visit === visit ? retainedEdits : [],
    editingLocked,
    actionsLocked,
    revision,
    completionNotice,
    committedWarning,
    saveFailed,
    recoveryPayload,
    recovery,
    retryReviewCleanup: failedCleanup
      ? () => removeClosedReview(failedCleanup)
      : null,
    suggestionImport,
    unchangedAiCriterionIds,
    confirmedAiCriterionIds,
    applyReviewerAiSuggestion: () => applyReviewerAiSuggestion(restoreReview),
    setAiCriterionConfirmed,
    clearAutosaveTimer,
    clearQueuedNavigation: () => setQueuedNavigation(null),
    cancelAutosave,
    markDirty,
    captureRecoveryPayload,
    requestAssignmentNavigation,
  };
}
