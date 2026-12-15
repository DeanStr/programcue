import { AlertTriangle, Lock, Send } from "lucide-react";

import { useReviewWorkbenchModel } from "~/components/review-workbench-model";
import { Button } from "~/components/ui/button";
import { EmptyState } from "~/components/ui/states";
import {
  ReviewQueuePanel,
  ReviewSubmissionPanel,
} from "./review-workbench-submission-panels";

/* A scale is a choice among a handful of fixed positions. A row of segments
   states the chosen one at rest, so four criteria read as a profile; a dropdown
   costs a popup per criterion and shows nothing afterwards. Only a genuinely
   open list stays a <select>. */
function scaleOptions(inputType: string) {
  if (inputType === "yes_no")
    return [
      { value: "yes", label: "Yes" },
      { value: "no", label: "No" },
    ];
  if (inputType !== "scale_5" && inputType !== "scale_10") return null;
  return Array.from(
    { length: inputType === "scale_10" ? 10 : 5 },
    (_, index) => ({ value: String(index + 1), label: String(index + 1) }),
  );
}

const REVIEW_NOTE_LIMIT = 8_000;

function ReviewNoteField({
  name,
  label,
  scope,
  scopeLabel,
  help,
  defaultValue,
  length,
  disabled,
}: {
  name: string;
  label: string;
  scope: "shared" | "private";
  scopeLabel: string;
  help: string;
  defaultValue: string;
  length: number;
  disabled: boolean;
}) {
  const fieldId = `review-note-${name}`;
  const helpId = `${fieldId}-help`;
  const countId = `${fieldId}-count`;
  return (
    <div className={`review-note review-note-${scope}`}>
      <label className="label" htmlFor={fieldId}>
        <span className="review-note-head">
          <span>{label}</span>
          <span className={`review-note-scope is-${scope}`}>
            {scope === "private" ? (
              <Lock aria-hidden size={12} />
            ) : (
              <Send aria-hidden size={12} />
            )}
            {scopeLabel}
          </span>
        </span>
      </label>
      <small className="subtle review-note-help" id={helpId}>
        {help}
      </small>
      <textarea
        className="textarea"
        id={fieldId}
        name={name}
        defaultValue={defaultValue}
        maxLength={REVIEW_NOTE_LIMIT}
        aria-describedby={`${helpId} ${countId}`}
        disabled={disabled}
      />
      <small
        className="subtle review-note-count pc-num"
        id={countId}
        aria-live="polite"
      >
        {length.toLocaleString()} / {REVIEW_NOTE_LIMIT.toLocaleString()}
        <span className="sr-only"> characters used</span>
      </small>
    </div>
  );
}

export function ReviewScorePanel() {
  const {
    workspace,
    editorKey,
    fetcher,
    formRef,
    submitReviewTriggerRef,
    submitNextTriggerRef,
    conflictTriggerRef,
    abstentionTriggerRef,
    editGeneration,
    inFlightSaveGeneration,
    recovery,
    setConflictOpen,
    setAbstentionOpen,
    setShortcutsOpen,
    saveDraftTriggerRef,
    dirty,
    closedElsewhere,
    saveFailed,
    submitMode,
    setSubmitMode,
    requiredCriterionCount,
    completedCriterionCount,
    weightedScore,
    conflictChoice,
    recoveryPayload,
    suggestionImport,
    unchangedAiCriterionIds,
    confirmedAiCriterionIds,
    setAiCriterionConfirmed,
    readOnly,
    editingLocked,
    actionsLocked,
    revision,
    markDirty,
    captureRecoveryPayload,
    clearAutosaveTimer,
    clearQueuedNavigation,
  } = useReviewWorkbenchModel();
  const selected = workspace.selected;
  const submission = workspace.submission;
  if (!selected || !submission) return null;
  // Weights without a weighted total is an arithmetic homework assignment; a
  // rubric with no scaled criterion has no total to show in the first place.
  const weighted = workspace.criteria.some(
    (criterion) =>
      criterion.inputType === "scale_5" || criterion.inputType === "scale_10",
  );
  const scoringLocked = editingLocked || conflictChoice === "conflict";
  const unconfirmedAiCriterionIds = unchangedAiCriterionIds.filter(
    (criterionId) => !confirmedAiCriterionIds.has(criterionId),
  );
  const rubricComplete =
    completedCriterionCount >= requiredCriterionCount &&
    recoveryPayload.recommendation.trim() !== "" &&
    recoveryPayload.confidence.trim() !== "";
  const submitAllowed =
    conflictChoice === "affirmed" &&
    unconfirmedAiCriterionIds.length === 0 &&
    rubricComplete;
  const submitBlockedReason =
    conflictChoice === "conflict"
      ? "Declare the conflict to return this assignment. A conflicted review cannot be submitted."
      : conflictChoice === "unanswered"
        ? "Answer the conflict of interest question before submitting."
        : unconfirmedAiCriterionIds.length
          ? "Confirm every unchanged AI-derived criterion before submitting."
          : !rubricComplete
            ? `Complete the required criteria, recommendation and confidence before submitting (${completedCriterionCount} of ${requiredCriterionCount} criteria).`
            : undefined;
  const reviewerSuggestion = workspace.reviewerAiSuggestion;
  const suggestionByCriterionId = new Map(
    reviewerSuggestion?.suggestions.map((suggestion) => [
      suggestion.criterionId,
      suggestion,
    ]) ?? [],
  );
  return (
    <section className="card review-score" aria-labelledby="review-score-title">
      <fetcher.Form
        id="review-score-form"
        key={editorKey}
        method="post"
        ref={formRef}
        onChange={(event) => {
          if (!editingLocked) {
            const control = event.target;
            const criterionId =
              control instanceof HTMLInputElement ||
              control instanceof HTMLSelectElement ||
              control instanceof HTMLTextAreaElement
                ? control.name.startsWith("score:")
                  ? control.name.slice("score:".length)
                  : undefined
                : undefined;
            markDirty(criterionId);
            captureRecoveryPayload(event.currentTarget);
          }
        }}
        onSubmit={(event) => {
          if (actionsLocked) {
            event.preventDefault();
            return;
          }
          const submitter = (event.nativeEvent as SubmitEvent).submitter;
          if (
            submitter instanceof HTMLButtonElement &&
            submitter.value === "save"
          ) {
            recovery.beginSubmission();
            inFlightSaveGeneration.current = editGeneration.current;
          } else if (
            submitter instanceof HTMLButtonElement &&
            submitter.value === "submit"
          ) {
            // Confirmation supersedes earlier queue clicks. An explicit
            // selection made while this request runs still takes precedence.
            clearQueuedNavigation();
          }
          clearAutosaveTimer();
          setSubmitMode(null);
        }}
        className="review-score-form"
      >
        <input type="hidden" name="assignmentId" value={selected.id} />
        <input type="hidden" name="revision" value={revision} />
        {suggestionImport.suggestionId ? (
          <input
            type="hidden"
            name="suggestionId"
            value={suggestionImport.suggestionId}
          />
        ) : null}
        {suggestionImport.importedCriterionIds.map((criterionId) => (
          <input
            key={criterionId}
            type="hidden"
            name="importedCriterionId"
            value={criterionId}
          />
        ))}
        {submitMode !== null
          ? unchangedAiCriterionIds
              .filter((criterionId) => confirmedAiCriterionIds.has(criterionId))
              .map((criterionId) => (
                <input
                  key={criterionId}
                  type="hidden"
                  name="confirmedAiCriterionId"
                  value={criterionId}
                />
              ))
          : null}
        <input
          type="hidden"
          name="openNext"
          value={submitMode === "next" ? "true" : "false"}
        />
        {/* Native-disabled controls stay readable but are omitted from FormData.
            Preserve the draft while the reviewer completes recusal. */}
        {conflictChoice === "conflict"
          ? workspace.criteria.map((criterion) => (
              <input
                key={criterion.id}
                type="hidden"
                name={`score:${criterion.id}`}
                value={recoveryPayload.scores[criterion.id] ?? ""}
              />
            ))
          : null}
        <div className="pad review-score-body">
          <div className="card-title review-score-head">
            <h2 id="review-score-title">Score {submission.sourceType}</h2>
            <span className="review-score-progress pc-num">
              <span className="review-score-progress-count">
                {completedCriterionCount}
              </span>
              <span aria-hidden="true">/</span>
              {requiredCriterionCount}
              <span className="sr-only"> required criteria complete</span>
            </span>
            <a className="review-actions-jump" href="#review-actions">
              Review actions
            </a>
            <button
              type="button"
              className="review-shortcut-trigger"
              aria-label="Keyboard shortcuts"
              onClick={() => setShortcutsOpen(true)}
            >
              <kbd>?</kbd>
            </button>
          </div>
          {!readOnly ? (
            <fieldset
              className="review-conflict-gate"
              disabled={editingLocked}
              data-state={conflictChoice}
            >
              <legend className="review-conflict-legend">
                Conflict of interest
                {conflictChoice === "unanswered" ? (
                  <span className="review-conflict-required">Required</span>
                ) : conflictChoice === "affirmed" ? (
                  <span className="review-conflict-cleared">Cleared</span>
                ) : (
                  <span className="review-conflict-declared">Declared</span>
                )}
              </legend>
              <p className="subtle review-conflict-question">
                Personal, professional or financial interest in this{" "}
                {submission.sourceType} or its speakers?
              </p>
              <div className="review-conflict-choices">
                <label
                  className="review-conflict-option"
                  data-choice="affirmed"
                >
                  <input
                    type="radio"
                    name="conflictAffirmed"
                    value="affirmed"
                    defaultChecked={Boolean(
                      workspace.review?.conflictAffirmedAt,
                    )}
                  />
                  <span>
                    <strong>No conflict</strong>
                    <small>I can score this impartially</small>
                  </span>
                </label>
                <label
                  className="review-conflict-option"
                  data-choice="conflict"
                >
                  <input
                    type="radio"
                    name="conflictAffirmed"
                    value="conflict"
                  />
                  <span>
                    <strong>I have a conflict</strong>
                    <small>Return this assignment</small>
                  </span>
                </label>
              </div>
              {conflictChoice === "conflict" ? (
                <div className="review-conflict-action" role="alert">
                  <AlertTriangle aria-hidden size={16} />
                  <p>
                    Scoring is disabled. Declare the conflict to return this
                    assignment — nothing you have already typed will be sent to
                    the applicant.
                  </p>
                  <Button
                    ref={conflictTriggerRef}
                    disabled={actionsLocked}
                    variant="danger"
                    size="small"
                    onClick={() => {
                      clearAutosaveTimer();
                      setConflictOpen(true);
                    }}
                  >
                    Declare conflict and return
                  </Button>
                </div>
              ) : conflictChoice === "unanswered" ? (
                <p className="review-conflict-pending subtle">
                  Answer before submitting. Drafts can be scored first.
                </p>
              ) : null}
            </fieldset>
          ) : null}
          <div
            className="review-rubric"
            data-scoring-locked={scoringLocked ? "" : undefined}
            aria-disabled={conflictChoice === "conflict" || undefined}
          >
            {workspace.criteria.map((criterion) => {
              const inputId = `criterion-${criterion.id}`;
              const labelId = `${inputId}-label`;
              const descriptionId = `${inputId}-description`;
              const weightId = `${inputId}-weight`;
              const currentValue = workspace.review?.scores[criterion.id] ?? "";
              const storedValue =
                typeof currentValue === "boolean"
                  ? currentValue
                    ? "yes"
                    : "no"
                  : String(currentValue);
              const scale = scaleOptions(criterion.inputType);
              const aiSuggestion = suggestionByCriterionId.get(criterion.id);
              const imported = suggestionImport.importedCriterionIds.includes(
                criterion.id,
              );
              const unchanged = unchangedAiCriterionIds.includes(criterion.id);
              return (
                <div className="review-rubric-row" key={criterion.id}>
                  <div className="review-criterion">
                    {scale ? (
                      <span className="review-criterion-name" id={labelId}>
                        {criterion.name}
                        {criterion.required ? (
                          <span className="sr-only"> (required)</span>
                        ) : null}
                      </span>
                    ) : (
                      <label
                        className="review-criterion-name"
                        htmlFor={inputId}
                      >
                        {criterion.name}
                        {criterion.required ? (
                          <span className="sr-only"> (required)</span>
                        ) : null}
                      </label>
                    )}
                    <small className="subtle" id={descriptionId}>
                      {criterion.description}
                    </small>
                    {imported && aiSuggestion ? (
                      <small className="subtle">
                        AI rationale: {aiSuggestion.rationale}
                      </small>
                    ) : null}
                    {!readOnly && unchanged ? (
                      <label className="review-ai-confirmation">
                        <input
                          type="checkbox"
                          disabled={editingLocked}
                          checked={confirmedAiCriterionIds.has(criterion.id)}
                          onChange={(event) =>
                            setAiCriterionConfirmed(
                              criterion.id,
                              event.target.checked,
                            )
                          }
                        />
                        I reviewed and confirm this unchanged AI-derived value
                      </label>
                    ) : null}
                  </div>
                  <span className="review-weight pc-num" id={weightId}>
                    {criterion.weightPercent > 0
                      ? `Weight ${criterion.weightPercent}`
                      : criterion.required
                        ? "Required"
                        : "Optional"}
                    {criterion.weightPercent > 0 ? (
                      <span className="sr-only"> weight</span>
                    ) : null}
                  </span>
                  {scale ? (
                    <div className="review-scale-block">
                      <div
                        className="review-scale"
                        data-review-scale=""
                        data-size={String(scale.length)}
                        role="radiogroup"
                        aria-labelledby={labelId}
                        aria-describedby={`${descriptionId} ${weightId}`}
                      >
                        {/* An optional criterion has to be able to go back to
                            unanswered; a dropdown could, and a row of segments
                            only can if one of them says so. */}
                        {!criterion.required ? (
                          <label
                            className="review-scale-option is-clear"
                            data-value=""
                          >
                            <input
                              className="review-scale-input"
                              type="radio"
                              name={`score:${criterion.id}`}
                              value=""
                              defaultChecked={storedValue === ""}
                              disabled={scoringLocked}
                            />
                            <span>
                              <span aria-hidden="true">—</span>
                              <span className="sr-only">Not scored</span>
                            </span>
                          </label>
                        ) : null}
                        {scale.map((option) => (
                          <label
                            className="review-scale-option"
                            data-value={option.value}
                            key={option.value}
                          >
                            <input
                              className="review-scale-input"
                              type="radio"
                              name={`score:${criterion.id}`}
                              value={option.value}
                              defaultChecked={storedValue === option.value}
                              required={criterion.required}
                              disabled={scoringLocked}
                            />
                            <span className="pc-num">{option.label}</span>
                          </label>
                        ))}
                      </div>
                      {criterion.inputType === "scale_5" ||
                      criterion.inputType === "scale_10" ? (
                        <div className="review-scale-ends" aria-hidden="true">
                          <span>Weak</span>
                          <span>Strong</span>
                        </div>
                      ) : null}
                    </div>
                  ) : criterion.inputType === "free_text" ? (
                    <textarea
                      className="textarea"
                      id={inputId}
                      name={`score:${criterion.id}`}
                      defaultValue={storedValue}
                      aria-describedby={`${descriptionId} ${weightId}`}
                      required={criterion.required}
                      disabled={scoringLocked}
                    />
                  ) : (
                    <select
                      className="select review-score-select"
                      id={inputId}
                      name={`score:${criterion.id}`}
                      defaultValue={storedValue}
                      aria-describedby={`${descriptionId} ${weightId}`}
                      required={criterion.required}
                      disabled={scoringLocked}
                    >
                      <option value="">Choose…</option>
                      {criterion.options.map((option) => (
                        <option value={option} key={option}>
                          {option}
                        </option>
                      ))}
                    </select>
                  )}
                </div>
              );
            })}
          </div>
          {weighted ? (
            <div className="score-summary">
              <div>
                <span className="score-summary-label">Weighted score</span>
                {weightedScore === null ? (
                  <small className="subtle">
                    Appears once every scored criterion has a value.
                  </small>
                ) : null}
              </div>
              <strong
                className={`score-summary-value pc-num${weightedScore === null ? " is-pending" : ""}`}
              >
                {weightedScore === null ? "—" : weightedScore.toFixed(2)}
                <span className="score-summary-unit"> / 5</span>
              </strong>
            </div>
          ) : null}
          <div className="review-overall-fields">
            <div className="review-choice-field">
              <span
                className="review-choice-label"
                id="review-recommendation-label"
              >
                Recommendation
              </span>
              <div
                className="review-choice-scale"
                role="radiogroup"
                aria-labelledby="review-recommendation-label"
              >
                {workspace.recommendationChoices.map((choice) => (
                  <label className="review-choice-option" key={choice.id}>
                    <input
                      className="review-scale-input"
                      type="radio"
                      name="recommendation"
                      value={choice.id}
                      defaultChecked={
                        workspace.review?.recommendation === choice.id
                      }
                      required
                      disabled={editingLocked}
                    />
                    <span>{choice.label}</span>
                  </label>
                ))}
              </div>
            </div>
            <div className="review-choice-field">
              <span
                className="review-choice-label"
                id="review-confidence-label"
              >
                Confidence
              </span>
              <div
                className="review-choice-scale"
                data-size="5"
                role="radiogroup"
                aria-labelledby="review-confidence-label"
              >
                {[1, 2, 3, 4, 5].map((score) => (
                  <label className="review-choice-option" key={score}>
                    <input
                      className="review-scale-input"
                      type="radio"
                      name="confidence"
                      value={score}
                      defaultChecked={
                        String(workspace.review?.confidence ?? "") ===
                        String(score)
                      }
                      required
                      disabled={editingLocked}
                    />
                    <span className="pc-num">{score}</span>
                  </label>
                ))}
              </div>
            </div>
          </div>
          <div className="review-notes">
            <ReviewNoteField
              name="submitterFeedback"
              label="Applicant feedback"
              scope="shared"
              scopeLabel="Shared with the applicant"
              help="Sent to the applicant when administrators publish this decision."
              defaultValue={workspace.review?.submitterFeedback ?? ""}
              length={recoveryPayload.submitterFeedback.length}
              disabled={editingLocked}
            />
            <ReviewNoteField
              name="privateNotes"
              label="Private notes"
              scope="private"
              scopeLabel="Committee only"
              help="Never shown to the applicant. Visible to administrators and the evaluation committee."
              defaultValue={workspace.review?.privateNotes ?? ""}
              length={recoveryPayload.privateNotes.length}
              disabled={editingLocked}
            />
          </div>
        </div>
        <div className="sticky-actions review-actions" id="review-actions">
          {readOnly ? (
            <span className="subtle" role="status">
              This review is submitted and locked.
            </span>
          ) : (
            <>
              <span
                className={`review-save-state${saveFailed ? " is-failed" : dirty ? " is-dirty" : workspace.review ? " is-saved" : ""}`}
                role="status"
              >
                {closedElsewhere
                  ? "Review closed"
                  : fetcher.state !== "idle"
                    ? "Saving…"
                    : saveFailed
                      ? "Save failed"
                      : dirty
                        ? "Unsaved"
                        : workspace.review
                          ? "Saved"
                          : "No draft yet"}
              </span>
              <div className="review-action-group">
                {conflictChoice !== "conflict" ? (
                  <Button
                    ref={abstentionTriggerRef}
                    type="button"
                    variant="danger"
                    onClick={() => {
                      clearAutosaveTimer();
                      setAbstentionOpen(true);
                    }}
                    disabled={actionsLocked}
                  >
                    Cannot review
                  </Button>
                ) : null}
                <Button
                  ref={saveDraftTriggerRef}
                  className="review-save-draft"
                  type="submit"
                  name="intent"
                  value="save"
                  formNoValidate
                  disabled={actionsLocked}
                >
                  Save draft
                </Button>
                <Button
                  ref={submitReviewTriggerRef}
                  className="review-submit-stay"
                  disabled={actionsLocked || !submitAllowed}
                  title={submitBlockedReason}
                  onClick={() => {
                    if (!formRef.current?.reportValidity()) return;
                    clearAutosaveTimer();
                    setSubmitMode("stay");
                  }}
                >
                  Submit review
                </Button>
                <Button
                  ref={submitNextTriggerRef}
                  variant="primary"
                  disabled={actionsLocked || !submitAllowed}
                  title={submitBlockedReason}
                  onClick={() => {
                    if (!formRef.current?.reportValidity()) return;
                    clearAutosaveTimer();
                    setSubmitMode("next");
                  }}
                >
                  Submit and open next
                </Button>
              </div>
              {submitBlockedReason ? (
                <p className="review-submit-block subtle" role="status">
                  {submitBlockedReason}
                </p>
              ) : null}
            </>
          )}
        </div>
      </fetcher.Form>
    </section>
  );
}

export function ReviewWorkspaceState() {
  const { workspace } = useReviewWorkbenchModel();
  return !workspace.selected || !workspace.submission ? (
    <section className="card pad">
      <EmptyState title="No assigned reviews" headingLevel={2} />
    </section>
  ) : (
    <div className="review-layout">
      <ReviewQueuePanel />
      <ReviewSubmissionPanel />
      <ReviewScorePanel />
    </div>
  );
}
