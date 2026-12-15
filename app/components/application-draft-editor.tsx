import {
  type FormEvent,
  type KeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Form, useNavigation, useSubmit } from "react-router";

import {
  ApplicantFormStepNav,
  ApplicantFormStepStatus,
} from "~/components/applicant-form-step-chrome";
import type { ApplicantVideoUploadRecord } from "~/components/applicant-video-upload";
import { DraftRecoveryFeedback } from "~/components/draft-recovery-feedback";
import { useConfirm } from "~/components/ui/confirm-dialog";
import { DomainStatusBadge } from "~/components/ui/domain-status-badge";
import { ErrorSummary } from "~/components/ui/error-summary";
import type { ParticipantApplicantDraft } from "~/modules/submissions/submission-repository.server";
import {
  APPLICANT_SPEAKERS_STEP_ID,
  applicantFormStepIdForHref,
  deriveInitialApplicantFormStepId,
  formApplicantSteps,
  formLayout,
  formSectionsForDisplay,
  incompleteRequiredVisibleFields,
  MAX_SUBMISSION_SPEAKERS,
  resolveApplicantFormStepId,
  revisionAnswers,
  type StoredSubmissionFormSchema,
  validateFinalAnswers,
  visibleFields,
} from "~/modules/submissions/submission-schema";
import { useDraftRecovery } from "~/platform/drafts/draft-recovery";

import {
  ApplicationAnswers,
  ApplicationLifecycleActions,
  ApplicationSpeakers,
  ExportApplicationEdits,
} from "./application-draft-editor-panels";

type EditableSpeaker = Pick<
  ParticipantApplicantDraft["speakers"][number],
  "personId" | "name" | "email" | "biography" | "invitationStatus"
>;

function editorSpeaker({
  personId,
  name,
  email,
  biography,
  invitationStatus,
}: EditableSpeaker): EditableSpeaker {
  return { personId, name, email, biography, invitationStatus };
}

function speakerEmail(speaker: EditableSpeaker) {
  return speaker.email.trim().toLowerCase();
}

type SpeakerFieldAccess = {
  name: "hidden" | "read_only" | "editable";
  biography: "hidden" | "read_only" | "editable";
} | null;

export function DraftEditor({
  draft,
  schema,
  applicant,
  speakerFieldAccess,
  publicSlug,
  currentUpload,
  uploadTurnstileSiteKey,
  maximumVideoBytes,
  recoveryPersonId,
  recoveryEventId,
  revisionIntentId,
  committedRevision,
  conflict,
  maxSpeakers,
  errors,
  canSubmit = true,
  canRevise = false,
  forceReadOnly = false,
  readOnlyNotice,
  acceptedParticipantsHref,
  action,
  timezone,
}: {
  draft: ParticipantApplicantDraft;
  schema: StoredSubmissionFormSchema;
  applicant: { name?: string; email: string; verified: boolean };
  speakerFieldAccess: SpeakerFieldAccess;
  publicSlug: string;
  currentUpload: ApplicantVideoUploadRecord | null;
  uploadTurnstileSiteKey: string | null;
  maximumVideoBytes: number;
  recoveryPersonId: string;
  recoveryEventId: string;
  revisionIntentId: string;
  committedRevision: number | null;
  conflict: boolean;
  maxSpeakers: number | null;
  errors?: Record<string, string[]>;
  canSubmit?: boolean;
  canRevise?: boolean;
  forceReadOnly?: boolean;
  readOnlyNotice?: string;
  acceptedParticipantsHref?: string | null;
  action?: string;
  timezone: string;
}) {
  const navigation = useNavigation();
  const submit = useSubmit();
  const formRef = useRef<HTMLFormElement>(null);
  const sectionHeadingRef = useRef<HTMLHeadingElement>(null);
  const speakersHeadingRef = useRef<HTMLLegendElement>(null);
  const focusStepHeading = useRef(false);
  const advancingStep = useRef(false);
  const ignoreNextImplicitContinue = useRef(false);
  const { confirm, dialog } = useConfirm();
  const effectiveMaximumSpeakers = Math.min(
    maxSpeakers ?? MAX_SUBMISSION_SPEAKERS,
    MAX_SUBMISSION_SPEAKERS,
  );
  const [localAnswers, setAnswers] = useState(draft.answers);
  const [clientValidationMessage, setClientValidationMessage] = useState<
    string | null
  >(null);
  const [clientSectionErrors, setClientSectionErrors] = useState<
    Record<string, string[]>
  >({});
  const [pendingFocusHref, setPendingFocusHref] = useState<string | null>(null);
  const [videoTransferBlocked, setVideoTransferBlocked] = useState(false);
  const [reviewSpeakers, setReviewSpeakers] = useState(false);
  const [localSpeakers, setSpeakers] = useState<EditableSpeaker[]>(
    draft.speakers.length
      ? draft.speakers.map(editorSpeaker)
      : [
          {
            personId: null,
            name: applicant.name ?? "Primary speaker",
            email: applicant.email,
            biography: "",
            invitationStatus: "pending",
          },
        ],
  );
  const [localUploads, setUploads] = useState<
    Record<string, { assetId: string; versionId: string }>
  >(
    currentUpload
      ? {
          [currentUpload.fieldId]: {
            assetId: currentUpload.assetId,
            versionId: currentUpload.versionId,
          },
        }
      : draft.uploads,
  );
  const [dirty, setDirty] = useState(false);
  const revisionMode = canRevise && draft.status === "submitted";
  const readOnly = forceReadOnly || (draft.status !== "draft" && !revisionMode);
  const stepped = formLayout(schema) === "steps" && !readOnly;
  const originalSpeakerCount = draft.speakers.length;
  // Locked fields always show the server snapshot. Keep unsent answers
  // separate so they can be recovered or exported without changing it.
  const answers = readOnly ? draft.answers : localAnswers;
  const speakers = readOnly ? draft.speakers.map(editorSpeaker) : localSpeakers;
  const uploads = readOnly ? draft.uploads : localUploads;
  const recoveryPayload = useMemo(
    () => ({
      answers: localAnswers,
      speakers: localSpeakers,
      uploads: localUploads,
    }),
    [localAnswers, localSpeakers, localUploads],
  );
  const restoreDraft = useCallback(
    (payload: typeof recoveryPayload) => {
      if (readOnly) {
        setAnswers(payload.answers);
        setSpeakers(payload.speakers);
        setUploads(payload.uploads);
        setSaveConflict(true);
        setDirty(true);
        return;
      }
      setAnswers(
        revisionMode
          ? revisionAnswers(payload.answers, draft)
          : payload.answers,
      );
      if (revisionMode) {
        // A later submission can occupy the same slot as a local addition.
        // Submitted relationships are locked. Match by email, not position.
        const committed = draft.speakers.map(editorSpeaker);
        const committedEmails = new Set(committed.map(speakerEmail));
        const localEmails = new Set(payload.speakers.map(speakerEmail));
        const additions = payload.speakers
          .slice(1)
          .filter((speaker) => !committedEmails.has(speakerEmail(speaker)))
          .map((speaker) => ({
            ...speaker,
            personId: null,
            invitationStatus: "pending" as const,
          }));
        setSpeakers([...committed, ...additions]);
        setReviewSpeakers(
          additions.length > 0 &&
            committed
              .slice(1)
              .some((speaker) => !localEmails.has(speakerEmail(speaker))),
        );
      } else {
        setSpeakers(
          payload.speakers.map((speaker, index) => {
            const authoritative = draft.speakers[index];
            const restored = {
              ...speaker,
              personId: authoritative?.personId ?? null,
              ...(applicant.verified && index === 0
                ? { email: applicant.email }
                : {}),
            };
            if (authoritative && authoritative.name === undefined)
              delete restored.name;
            if (authoritative && authoritative.biography === undefined) {
              delete restored.biography;
            }
            return restored;
          }),
        );
      }
      setUploads(revisionMode ? draft.uploads : payload.uploads);
      setDirty(true);
    },
    [applicant.email, applicant.verified, draft, revisionMode, readOnly],
  );
  const recoveryScope = useMemo(
    () => ({
      eventId: recoveryEventId,
      personId: recoveryPersonId,
      recordType: "submission",
      recordId: draft.id,
    }),
    [draft.id, recoveryEventId, recoveryPersonId],
  );
  // Reconcile the pending edit before advancing recovery to the loader's
  // revision. A signed notice by itself can also be present on a reload.
  const [editorRevision, setEditorRevision] = useState(draft.revision);
  const [saveConflict, setSaveConflict] = useState(false);
  const revisionConflict = conflict || saveConflict;
  const previousRevision = useRef(draft.revision);
  const submittedRevision = useRef<number | null>(null);
  const [submittingSpeakers, setSubmittingSpeakers] = useState(false);
  const [discarded, setDiscarded] = useState(false);
  const onDiscarded = useCallback(() => setDiscarded(true), []);
  const recovery = useDraftRecovery({
    scope: recoveryScope,
    enabled: !discarded,
    onRecordClosed: onDiscarded,
    serverRevision: editorRevision,
    payload: recoveryPayload,
    dirty,
    onRestore: restoreDraft,
  });
  const requestInFlight =
    navigation.state !== "idle" || !!recovery.pendingChoice;
  const initialStepId = deriveInitialApplicantFormStepId({
    schema,
    answers: draft.answers,
    errors,
  });
  const [currentStepId, setCurrentStepId] = useState(initialStepId);
  useEffect(() => {
    if (navigation.state !== "idle") return;
    setSubmittingSpeakers(false);
    const changed = previousRevision.current !== draft.revision;
    previousRevision.current = draft.revision;
    const submitted = submittedRevision.current;
    submittedRevision.current = null;
    if (submitted !== null) {
      const continued = recovery.hasSubmissionEdits();
      if (
        committedRevision !== null &&
        committedRevision > submitted &&
        changed &&
        !conflict
      ) {
        setReviewSpeakers(false);
        // Final submission can commit more than one revision. A later
        // loader revision cannot become the baseline for ongoing edits.
        void recovery.finishSubmission(draft.id, {
          revision: String(committedRevision),
        });
        if (continued) {
          // A later revision can add speakers, but cannot change the uploads
          // retained at submission. Hidden fields and HTTPS links omit files.
          if (revisionMode) {
            const committedSpeakers =
              draft.revision === committedRevision
                ? draft.speakers.map(editorSpeaker)
                : null;
            recovery.preserveCleanup((payload) => ({
              ...payload,
              answers: revisionAnswers(payload.answers, draft),
              speakers: committedSpeakers ?? payload.speakers,
              uploads: draft.uploads,
            }));
            if (committedSpeakers) setSpeakers(committedSpeakers);
            setAnswers((current) => revisionAnswers(current, draft));
            setUploads(draft.uploads);
          }
          setEditorRevision(committedRevision);
          setSaveConflict(readOnly || draft.revision !== committedRevision);
          setDirty(true);
          return;
        }
      } else {
        void recovery.finishSubmission(null);
        // A second browser may have submitted the draft between the save
        // and its redirect, making the receipt inapplicable to this status.
        if (continued && (changed || readOnly)) {
          setSaveConflict(true);
          setDirty(true);
          return;
        }
      }
    }
    // Another form can replace actionData without resolving this draft.
    // Only the explicit server reload resets a rejected editor.
    if (conflict || (readOnly && dirty && submitted === null)) {
      setSaveConflict(true);
      return;
    }
    if (!changed || revisionConflict) return;
    setEditorRevision(draft.revision);
    setReviewSpeakers(false);
    setAnswers(draft.answers);
    setSpeakers(
      draft.speakers.length
        ? draft.speakers.map(editorSpeaker)
        : [
            {
              personId: null,
              name: applicant.name ?? "Primary speaker",
              email: applicant.email,
              biography: "",
              invitationStatus: "pending",
            },
          ],
    );
    setUploads(
      currentUpload
        ? {
            [currentUpload.fieldId]: {
              assetId: currentUpload.assetId,
              versionId: currentUpload.versionId,
            },
          }
        : draft.uploads,
    );
    setDirty(false);
  }, [
    applicant.email,
    applicant.name,
    conflict,
    revisionConflict,
    dirty,
    currentUpload,
    draft,
    navigation.state,
    readOnly,
    recovery.finishSubmission,
    recovery.hasSubmissionEdits,
    recovery.preserveCleanup,
    revisionMode,
    committedRevision,
  ]);
  useEffect(() => {
    if (stepped) return;
    const firstInvalidField = Object.keys(errors ?? {}).find(
      (fieldId) => fieldId !== "speakers",
    );
    if (!firstInvalidField) return;
    const frame = window.requestAnimationFrame(() => {
      document.getElementById(`answer-${firstInvalidField}`)?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [errors, stepped]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: Each new action error object returns to the first invalid step, including a repeated failure with the same messages.
  useEffect(() => {
    if (!stepped || !errors || Object.keys(errors).length === 0) return;
    setCurrentStepId(
      deriveInitialApplicantFormStepId({
        schema,
        answers,
        errors,
      }),
    );
  }, [errors, stepped]);
  const fields = visibleFields(schema, answers);
  const sections = formSectionsForDisplay(schema, fields);
  const steps = formApplicantSteps(schema, answers);
  const resolvedStepId = stepped
    ? resolveApplicantFormStepId(schema, answers, currentStepId)
    : currentStepId;
  useEffect(() => {
    if (!stepped) return;
    if (resolvedStepId !== currentStepId) setCurrentStepId(resolvedStepId);
  }, [currentStepId, resolvedStepId, stepped]);
  useEffect(() => {
    advancingStep.current = false;
    if (!focusStepHeading.current) return;
    focusStepHeading.current = false;
    if (currentStepId === APPLICANT_SPEAKERS_STEP_ID) {
      speakersHeadingRef.current?.focus();
      return;
    }
    sectionHeadingRef.current?.focus();
  }, [currentStepId]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: currentStepId is listed so focus runs after the revealed step has mounted.
  useEffect(() => {
    if (!pendingFocusHref) return;
    const href = pendingFocusHref;
    const focusTarget = () => {
      const target = document.getElementById(href.slice(1));
      if (!target) return false;
      target.focus();
      target.scrollIntoView({ block: "center" });
      return true;
    };
    if (focusTarget()) {
      setPendingFocusHref(null);
      return;
    }
    const frame = window.requestAnimationFrame(() => {
      focusTarget();
      setPendingFocusHref(null);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [currentStepId, pendingFocusHref]);
  const currentStep = steps.find((step) => step.id === resolvedStepId);
  const visibleSections = stepped
    ? sections.filter((section) => section.id === resolvedStepId)
    : sections;
  const showSpeakers =
    !stepped || resolvedStepId === APPLICANT_SPEAKERS_STEP_ID;
  const incompleteRequiredFields = incompleteRequiredVisibleFields(
    schema,
    answers,
    uploads,
  );
  const displayedErrors = { ...clientSectionErrors, ...errors };
  const duplicateSpeakerEmails = speakers
    .map(speakerEmail)
    .filter((email, index, all) => email && all.indexOf(email) !== index);
  const speakersForValidation = speakers.map((speaker) => ({
    ...speaker,
    name: speaker.name ?? "Participant",
    biography: speaker.biography ?? "",
  }));
  const speakerPayload = speakers.map(({ name, email, biography }) => ({
    name,
    email,
    biography,
  }));
  const serverSummaryErrors = Object.entries(errors ?? {}).flatMap(
    ([field, messages]) =>
      messages.map((message) => ({
        message,
        href:
          field === "speakers" ? "#application-speakers" : `#answer-${field}`,
      })),
  );
  const clientSummaryErrors = clientValidationMessage
    ? [
        clientValidationMessage,
        ...Object.entries(clientSectionErrors).flatMap(([field, messages]) =>
          messages.map((message) => ({
            message,
            href: `#answer-${field}`,
          })),
        ),
        ...incompleteRequiredFields
          .filter((field) => {
            if (!stepped) return true;
            if (currentStep?.kind !== "section") return false;
            return "sectionId" in field && field.sectionId === currentStep.id;
          })
          .filter((field) => !clientSectionErrors[field.id])
          .map((field) => ({
            message: `${field.label} is required.`,
            href: `#answer-${field.id}`,
          })),
      ]
    : [];

  function revealHref(href: string) {
    if (!stepped || requestInFlight || videoTransferBlocked) return;
    const stepId = applicantFormStepIdForHref(schema, href);
    if (stepId) setCurrentStepId(stepId);
    setPendingFocusHref(href);
  }

  function goToStep(stepId: string) {
    advancingStep.current = true;
    focusStepHeading.current = true;
    setClientValidationMessage(null);
    setClientSectionErrors({});
    setCurrentStepId(stepId);
  }

  function continueStep() {
    if (videoTransferBlocked || requestInFlight || advancingStep.current)
      return;
    const form = formRef.current;
    if (form && !form.checkValidity()) {
      form.reportValidity();
      return;
    }
    if (currentStep?.kind === "section") {
      const fieldIds = new Set(
        sections
          .find((section) => section.id === currentStep.id)
          ?.fields.map((field) => field.id),
      );
      const sectionErrors = Object.fromEntries(
        Object.entries(
          validateFinalAnswers(
            schema,
            answers,
            speakersForValidation,
            1,
            effectiveMaximumSpeakers,
            uploads,
          ),
        ).filter(([fieldId]) => fieldIds.has(fieldId)),
      );
      if (Object.keys(sectionErrors).length) {
        setClientSectionErrors(sectionErrors);
        setClientValidationMessage(
          "Complete the highlighted required field before continuing.",
        );
        return;
      }
    }
    const index = steps.findIndex((step) => step.id === resolvedStepId);
    const next = steps[index + 1];
    if (!next) return;
    goToStep(next.id);
  }

  function backStep() {
    if (videoTransferBlocked || requestInFlight) return;
    const index = steps.findIndex((step) => step.id === resolvedStepId);
    const previous = steps[index - 1];
    if (!previous) return;
    goToStep(previous.id);
  }

  function beginSubmission() {
    submittedRevision.current = editorRevision;
    recovery.beginSubmission();
  }

  function saveDraft() {
    const form = formRef.current;
    if (!form || revisionConflict || videoTransferBlocked || requestInFlight)
      return;
    const data = new FormData(form);
    data.set("_intent", "save_draft");
    beginSubmission();
    submit(data, { method: "post", action });
  }

  function handleFormSubmit(event: FormEvent<HTMLFormElement>) {
    if (revisionConflict || recovery.pendingChoice) {
      event.preventDefault();
      return;
    }
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const intent =
      submitter instanceof HTMLButtonElement ||
      submitter instanceof HTMLInputElement
        ? submitter.name === "_intent"
          ? submitter.value
          : null
        : null;
    if (
      !stepped ||
      resolvedStepId === APPLICANT_SPEAKERS_STEP_ID ||
      intent === "save_draft" ||
      intent === "withdraw" ||
      intent === "discard_draft"
    ) {
      if (
        intent === "save_draft" ||
        intent === "submit" ||
        intent === "revise_submission"
      ) {
        // The submitted speaker list becomes locked on success. Permit
        // changes to revisionable answers while this request is pending.
        setSubmittingSpeakers(intent !== "save_draft");
        beginSubmission();
      }
      return;
    }
    event.preventDefault();
    if (ignoreNextImplicitContinue.current) {
      ignoreNextImplicitContinue.current = false;
      return;
    }
    const active = document.activeElement;
    if (active instanceof HTMLSelectElement) return;
    if (active instanceof HTMLInputElement && active.type === "file") return;
    if (active instanceof Element && active.closest("a")) return;
    continueStep();
  }

  function handleFormKeyDown(event: KeyboardEvent<HTMLFormElement>) {
    if (!stepped || resolvedStepId === APPLICANT_SPEAKERS_STEP_ID) return;
    if (event.key !== "Enter") return;
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) {
      ignoreNextImplicitContinue.current = true;
      queueMicrotask(() => {
        ignoreNextImplicitContinue.current = false;
      });
      return;
    }
    ignoreNextImplicitContinue.current = false;
    const target = event.target;
    if (target instanceof HTMLTextAreaElement) return;
    if (target instanceof HTMLButtonElement) return;
    if (target instanceof HTMLSelectElement) return;
    if (target instanceof HTMLInputElement && target.type === "file") return;
    if (target instanceof Element && target.closest("a")) return;
    event.preventDefault();
    continueStep();
  }

  if (discarded)
    return (
      <div role="alert" className="validation-item warn">
        <strong>Application permanently discarded</strong>
        <span>
          This application was discarded in another tab. It can no longer be
          saved.
        </span>
        {dirty ? (
          <ExportApplicationEdits
            draft={draft}
            recoveryPayload={recoveryPayload}
          />
        ) : null}
      </div>
    );
  return (
    <Form
      id="submitted-application"
      method="post"
      action={action}
      className="stack"
      ref={formRef}
      onSubmit={handleFormSubmit}
      onKeyDown={handleFormKeyDown}
      onChange={() => {
        // Only answer, speaker and upload changes create recoverable work.
        // Confirming submission or withdrawal does not change those values.
        setClientValidationMessage(null);
        setClientSectionErrors({});
      }}
      onInvalid={() => {
        setClientValidationMessage(
          stepped && resolvedStepId !== APPLICANT_SPEAKERS_STEP_ID
            ? "Complete the highlighted required field before continuing."
            : "Complete the highlighted required field before submitting.",
        );
      }}
    >
      {dialog}
      <input type="hidden" name="submissionId" value={draft.id} />
      <input
        type="hidden"
        name="revision"
        value={readOnly ? draft.revision : editorRevision}
      />
      <input type="hidden" name="answers" value={JSON.stringify(answers)} />
      <input
        type="hidden"
        name="speakers"
        value={JSON.stringify(speakerPayload)}
      />
      <input type="hidden" name="uploads" value={JSON.stringify(uploads)} />
      {revisionMode ? (
        <input
          type="hidden"
          name="intentId"
          value={`${revisionIntentId}:${editorRevision}`}
        />
      ) : null}
      <div className="card-title">
        <div>
          <DomainStatusBadge domain="submission" status={draft.status} />
          <h1 className="mt">{draft.title}</h1>
        </div>
        <span className="subtle right">Form version {draft.versionNumber}</span>
      </div>
      <DraftRecoveryFeedback
        recovery={recovery}
        className=""
        disabled={submittingSpeakers}
      />
      {revisionMode && reviewSpeakers ? (
        <div className="validation-item warn" role="alert">
          <strong>Review the restored speakers</strong>
          <span>
            Another submission added speakers. The submitted speakers are
            locked. Check the additional speakers from this browser before
            saving.
          </span>
          {speakers.length > effectiveMaximumSpeakers ? (
            <span>
              Remove extra additions to meet the limit of{" "}
              {effectiveMaximumSpeakers} speakers.
            </span>
          ) : null}
        </div>
      ) : null}
      <ErrorSummary
        title="Review the application"
        errors={[...serverSummaryErrors, ...clientSummaryErrors]}
        onRevealHref={stepped ? revealHref : undefined}
      />
      {!readOnly ? (
        <div
          className={`validation-item ${incompleteRequiredFields.length ? "info" : "ok"}`}
          role="status"
        >
          <strong>
            {incompleteRequiredFields.length
              ? `${incompleteRequiredFields.length} required ${incompleteRequiredFields.length === 1 ? "answer" : "answers"} remaining`
              : "All required answers complete"}
          </strong>
          {incompleteRequiredFields.length ? (
            <span>
              {incompleteRequiredFields.map((field, index) => (
                <span key={field.id}>
                  {index ? ", " : ""}
                  <a
                    href={`#answer-${field.id}`}
                    onClick={(event) => {
                      if (!stepped) return;
                      event.preventDefault();
                      revealHref(`#answer-${field.id}`);
                    }}
                  >
                    {field.label}
                  </a>
                </span>
              ))}
            </span>
          ) : (
            <span>
              You can still review optional answers before submitting.
            </span>
          )}
        </div>
      ) : null}
      {stepped ? (
        <ApplicantFormStepStatus steps={steps} currentStepId={resolvedStepId} />
      ) : null}
      <div data-application-step={stepped ? resolvedStepId : "single_page"}>
        <ApplicationAnswers
          sections={visibleSections}
          errors={displayedErrors}
          answers={answers}
          setAnswers={setAnswers}
          setDirty={setDirty}
          readOnly={readOnly}
          uploadDisabled={revisionConflict || requestInFlight}
          revisionMode={revisionMode}
          uploads={uploads}
          setUploads={setUploads}
          publicSlug={publicSlug}
          draft={draft}
          currentUpload={currentUpload}
          uploadTurnstileSiteKey={uploadTurnstileSiteKey}
          maximumVideoBytes={maximumVideoBytes}
          sectionHeadingRef={
            currentStep?.kind === "section" ? sectionHeadingRef : undefined
          }
          onUploadTransferChange={setVideoTransferBlocked}
          stepped={stepped}
        />
        {showSpeakers ? (
          <ApplicationSpeakers
            speakers={speakers}
            setSpeakers={setSpeakers}
            setDirty={setDirty}
            readOnly={readOnly || submittingSpeakers}
            revisionMode={revisionMode}
            applicant={applicant}
            speakerFieldAccess={speakerFieldAccess}
            publicSlug={publicSlug}
            originalSpeakerCount={originalSpeakerCount}
            effectiveMaximumSpeakers={effectiveMaximumSpeakers}
            errors={displayedErrors}
            duplicateSpeakerEmails={duplicateSpeakerEmails}
            headingRef={
              currentStep?.kind === "speakers" ? speakersHeadingRef : undefined
            }
          />
        ) : null}
      </div>
      {stepped ? (
        <ApplicantFormStepNav
          steps={steps}
          currentStepId={resolvedStepId}
          onBack={backStep}
          onContinue={continueStep}
          backDisabled={videoTransferBlocked || requestInFlight}
          continueDisabled={videoTransferBlocked || requestInFlight}
          showContinue={resolvedStepId !== APPLICANT_SPEAKERS_STEP_ID}
        />
      ) : null}
      <ApplicationLifecycleActions
        readOnly={readOnly}
        revisionMode={revisionMode}
        canSubmit={canSubmit}
        dirty={dirty}
        recovery={recovery}
        navigation={navigation}
        conflict={revisionConflict}
        recoveryPayload={recoveryPayload}
        draft={draft}
        confirm={confirm}
        forceReadOnly={forceReadOnly}
        readOnlyNotice={readOnlyNotice}
        timezone={timezone}
        acceptedParticipantsHref={acceptedParticipantsHref}
        persistenceOnly={
          stepped && resolvedStepId !== APPLICANT_SPEAKERS_STEP_ID
        }
        transferBlocked={videoTransferBlocked}
        saveDraftButtonType={
          stepped && resolvedStepId !== APPLICANT_SPEAKERS_STEP_ID
            ? "button"
            : "submit"
        }
        onSaveDraft={saveDraft}
      />
    </Form>
  );
}
