import {
  type BaseSyntheticEvent,
  type Dispatch,
  type RefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  type FieldErrors,
  type Resolver,
  useForm,
  useWatch,
} from "react-hook-form";
import { useNavigation, useNavigationType, useSubmit } from "react-router";
import { conditionalFieldOrderIssue } from "~/modules/submissions/form-builder-fields";
import { synchronizeSubmissionFormEventChoices } from "~/modules/submissions/submission-form-choice-synchronization";
import {
  type FormField,
  formFieldsInDisplayOrder,
  type SaveFormInput,
  saveFormSchema,
} from "~/modules/submissions/submission-schema";
import {
  type DraftRecoveryController,
  useDraftRecovery,
} from "~/platform/drafts/draft-recovery";

type CommittedForm = { id: string; revision: number; draftRevision: number };

export type FormBuilderActionResult = {
  message: string;
  errors?: Record<string, string[]>;
  conflict?: boolean;
} & ({ ok: false } | { ok: true; committed: CommittedForm });

type ControllerInput = {
  input: SaveFormInput;
  routingTracks: Array<{ id: string; name: string }>;
  sessionFormats: Array<{ key: string; label: string }>;
  recoveryScope: { eventId: string; personId: string };
  createdFromLocalDraft: boolean;
};

type RecoveryPayload = Omit<
  SaveFormInput,
  "accessPassword" | "id" | "revision" | "draftRevision"
>;

function formRecoveryPayload(input: SaveFormInput): RecoveryPayload {
  // Record identity and revisions already belong to the recovery scope
  // and snapshot. An acknowledgement alone must never count as an edit.
  const {
    accessPassword: _password,
    id: _id,
    revision: _revision,
    draftRevision: _draftRevision,
    ...recoverable
  } = input;
  return recoverable;
}

function matchesCommit(saved: SaveFormInput, commit: CommittedForm) {
  return (
    saved.id === commit.id &&
    saved.revision === commit.revision &&
    saved.draftRevision === commit.draftRevision
  );
}

export type FormBuilderController = {
  categoryField: FormField | undefined;
  change(next: SaveFormInput): void;
  clientValidationLocation: "canvas" | "structure" | null;
  clientValidationMessage: string | null;
  dirty: boolean;
  saveConflict: boolean;
  formRef: RefObject<HTMLFormElement | null>;
  input: SaveFormInput;
  navigationState: "idle" | "loading" | "submitting";
  patchField(patch: Partial<FormField>): void;
  pendingIntent: FormDataEntryValue | null | undefined;
  publishOpen: boolean;
  recovery: DraftRecoveryController<RecoveryPayload>;
  recoveryPayload: RecoveryPayload;
  reportClientValidation(
    message: string,
    location?: "canvas" | "structure",
  ): void;
  selected: FormField | undefined;
  setPublishOpen: Dispatch<SetStateAction<boolean>>;
  setSelectedId: Dispatch<SetStateAction<string>>;
  submitBuilder(event?: BaseSyntheticEvent): Promise<void>;
};

const formBuilderResolver: Resolver<SaveFormInput> = async (values) => {
  const parsed = saveFormSchema.safeParse(values);
  if (parsed.success) return { values: parsed.data, errors: {} };

  const errors: FieldErrors<SaveFormInput> = {};
  for (const issue of parsed.error.issues) {
    const field = issue.path[0];
    if (typeof field !== "string" || field in errors) continue;
    Object.assign(errors, {
      [field]: { type: "zod", message: issue.message },
    });
  }
  return { values: {}, errors };
};

export function useFormBuilderController(
  loaderData: ControllerInput,
  actionData: FormBuilderActionResult | undefined,
): FormBuilderController {
  const formRef = useRef<HTMLFormElement>(null);
  const navigation = useNavigation();
  const navigationType = useNavigationType();
  const submit = useSubmit();
  const {
    control,
    getValues,
    handleSubmit,
    reset,
    setValue,
    formState: { isDirty: dirty, dirtyFields },
  } = useForm<SaveFormInput>({
    defaultValues: loaderData.input,
    resolver: formBuilderResolver,
    mode: "onChange",
  });
  const input = useWatch({
    control,
    defaultValue: loaderData.input,
  }) as SaveFormInput;
  const initialDisplayFields = formFieldsInDisplayOrder(
    loaderData.input.schema,
  );
  const [selectedId, setSelectedId] = useState(
    initialDisplayFields[0]?.id ?? "",
  );
  const [publishOpen, setPublishOpen] = useState(false);
  const [clientValidationMessage, setClientValidationMessage] = useState<
    string | null
  >(null);
  const [clientValidationLocation, setClientValidationLocation] = useState<
    "canvas" | "structure" | null
  >(null);
  const recoveryPayload = useMemo(() => formRecoveryPayload(input), [input]);
  const [versionConflict, setSaveConflict] = useState(false);
  const saveConflict = versionConflict || actionData?.conflict === true;
  const restoreDraft = useCallback(
    (recoverable: typeof recoveryPayload, snapshotRevision: string) => {
      // The recovered form is a whole document. Adopting newer revisions
      // would let an older name or schema overwrite a different editor.
      const saved = loaderData.input;
      const [revision, draftRevision] = snapshotRevision.split(":").map(Number);
      setSaveConflict(
        snapshotRevision !==
          `${saved.revision ?? 0}:${saved.draftRevision ?? 0}`,
      );
      const restored = synchronizeSubmissionFormEventChoices(
        {
          ...recoverable,
          id: saved.id,
          revision: saved.id ? revision : undefined,
          draftRevision: saved.id ? draftRevision : undefined,
          accessPassword: "",
        },
        loaderData.routingTracks,
        loaderData.sessionFormats,
      );
      reset(restored, { keepDefaultValues: true });
      setSelectedId(formFieldsInDisplayOrder(restored.schema)[0]?.id ?? "");
    },
    [
      reset,
      loaderData.input,
      loaderData.routingTracks,
      loaderData.sessionFormats,
    ],
  );
  // Only the form holds the secret. Track whether it changed after the
  // request started without copying it into the recovery payload.
  const submitting = useRef<{
    passwordChanged: boolean;
    recoverableChanges: boolean;
  } | null>(null);
  const recoverableChanges =
    dirty &&
    !(dirtyFields.accessPassword && Object.keys(dirtyFields).length === 1);
  // A return to the previous defaults can be a new correction once the
  // submitted values commit. Keep recovery active until the response arrives.
  const savingChanges =
    navigation.state !== "idle" &&
    submitting.current?.recoverableChanges === true;
  const recovery = useDraftRecovery({
    scope: {
      ...loaderData.recoveryScope,
      recordType: "submission_form",
      recordId: input.id ?? "new",
    },
    serverRevision: `${input.revision ?? 0}:${input.draftRevision ?? 0}`,
    payload: recoveryPayload,
    clearOnRevert: true,
    dirty: recoverableChanges || savingChanges,
    onRestore: restoreDraft,
  });
  const selected =
    input.schema.fields.find((field) => field.id === selectedId) ??
    input.schema.fields[0];
  const categoryField = input.schema.fields.find(
    (field) => field.id === "category",
  );

  const created =
    !actionData && navigationType !== "POP" && loaderData.createdFromLocalDraft;
  const committed = useMemo(() => {
    if (actionData?.ok) return actionData.committed;
    if (created && loaderData.input.id)
      return { id: loaderData.input.id, revision: 1, draftRevision: 1 };
    return null;
  }, [actionData, created, loaderData.input.id]);
  const lastLoaded = useRef(loaderData);
  useEffect(() => {
    const saved = loaderData.input;
    const previous = lastLoaded.current;
    if (previous === loaderData) return;
    lastLoaded.current = loaderData;
    const passwordChanged = submitting.current?.passwordChanged;
    const current = submitting.current ? getValues() : null;
    const edited = passwordChanged || recovery.hasSubmissionEdits();
    // The loader may already include a concurrent save. Never attach a
    // different editor's revisions to edits made while this POST was pending.
    const sameScope =
      previous.recoveryScope.eventId === loaderData.recoveryScope.eventId &&
      previous.recoveryScope.personId === loaderData.recoveryScope.personId;
    const submitted =
      sameScope &&
      current &&
      committed &&
      committed.id === saved.id &&
      (committed.id === current.id || (created && !current.id));
    // A loader refresh is not a revert. Preserve the active edit and its
    // snapshot within this record, including across command-palette visits.
    if (
      !submitted &&
      (dirty || saveConflict) &&
      sameScope &&
      previous.input.id === saved.id
    ) {
      if (
        previous.input.revision !== saved.revision ||
        previous.input.draftRevision !== saved.draftRevision
      )
        setSaveConflict(true);
      // Protected options belong to Event Setup, which can change without
      // advancing either form revision. Preserve the edited fields and guards.
      if (
        JSON.stringify(previous.routingTracks) !==
          JSON.stringify(loaderData.routingTracks) ||
        JSON.stringify(previous.sessionFormats) !==
          JSON.stringify(loaderData.sessionFormats)
      ) {
        const synchronized = synchronizeSubmissionFormEventChoices(
          getValues(),
          loaderData.routingTracks,
          loaderData.sessionFormats,
        );
        recovery.preserveCleanup(() => formRecoveryPayload(synchronized));
        reset(saved);
        reset(synchronized, { keepDefaultValues: true });
      }
      return;
    }
    const conflict = !!submitted && !matchesCommit(saved, committed);
    setSaveConflict(conflict);
    reset(saved);
    if (submitted && (conflict || edited)) {
      const synchronized = synchronizeSubmissionFormEventChoices(
        {
          ...current,
          ...committed,
          accessPassword: passwordChanged ? current.accessPassword : "",
        },
        loaderData.routingTracks,
        loaderData.sessionFormats,
      );
      recovery.preserveCleanup(() => formRecoveryPayload(synchronized));
      reset(synchronized, { keepDefaultValues: !!edited });
    }
    setSelectedId(formFieldsInDisplayOrder(saved.schema)[0]?.id ?? "");
    setClientValidationMessage(null);
    setClientValidationLocation(null);
  }, [
    committed,
    created,
    dirty,
    getValues,
    loaderData,
    recovery.hasSubmissionEdits,
    recovery.preserveCleanup,
    reset,
    saveConflict,
  ]);

  useEffect(() => {
    if (navigation.state !== "idle" || !submitting.current) return;
    submitting.current = null;
    // A rejection needs the form's inline error and conflict controls.
    setPublishOpen(false);
    if (committed) {
      setClientValidationMessage(null);
      setClientValidationLocation(null);
    }
    void recovery.finishSubmission(
      created ? "new" : (committed?.id ?? null),
      committed
        ? {
            revision: `${committed.revision}:${committed.draftRevision}`,
            createdRecordId: created ? committed.id : undefined,
            payload: matchesCommit(loaderData.input, committed)
              ? formRecoveryPayload(loaderData.input)
              : undefined,
          }
        : undefined,
    );
  }, [
    committed,
    created,
    loaderData.input,
    navigation.state,
    recovery.finishSubmission,
  ]);

  const pendingIntent = navigation.formData?.get("_intent");
  function change(next: SaveFormInput) {
    const options = { shouldDirty: true, shouldValidate: false } as const;
    if (next.id !== input.id) setValue("id", next.id, options);
    if (next.revision !== input.revision)
      setValue("revision", next.revision, options);
    if (next.draftRevision !== input.draftRevision)
      setValue("draftRevision", next.draftRevision, options);
    if (next.name !== input.name) setValue("name", next.name, options);
    if (next.kind !== input.kind) setValue("kind", next.kind, options);
    if (next.publicSlug !== input.publicSlug)
      setValue("publicSlug", next.publicSlug, options);
    if (next.openDate !== input.openDate)
      setValue("openDate", next.openDate, options);
    if (next.closeDate !== input.closeDate)
      setValue("closeDate", next.closeDate, options);
    if (next.submissionLimit !== input.submissionLimit)
      setValue("submissionLimit", next.submissionLimit, options);
    if (next.perPersonSubmissionLimit !== input.perPersonSubmissionLimit)
      setValue(
        "perPersonSubmissionLimit",
        next.perPersonSubmissionLimit,
        options,
      );
    if (next.minSpeakers !== input.minSpeakers)
      setValue("minSpeakers", next.minSpeakers, options);
    if (next.maxSpeakers !== input.maxSpeakers)
      setValue("maxSpeakers", next.maxSpeakers, options);
    if (next.accessMode !== input.accessMode)
      setValue("accessMode", next.accessMode, options);
    if (next.accessPassword !== input.accessPassword) {
      if (submitting.current) submitting.current.passwordChanged = true;
      setValue("accessPassword", next.accessPassword, options);
    }
    if (next.schema !== input.schema) setValue("schema", next.schema, options);
    if (next.routing !== input.routing)
      setValue("routing", next.routing, options);
    setClientValidationMessage(null);
    setClientValidationLocation(null);
  }

  function reportClientValidation(
    message: string,
    location: "canvas" | "structure" | null = null,
  ) {
    setClientValidationMessage(message);
    setClientValidationLocation(location);
  }

  const submitBuilder = handleSubmit(
    (_values, event) => {
      const form = formRef.current;
      if (!form) {
        reportClientValidation("The form submission target is unavailable.");
        return;
      }
      const formData = new FormData(form);
      const submitter = (event?.nativeEvent as SubmitEvent | undefined)
        ?.submitter;
      if (
        submitter instanceof HTMLButtonElement &&
        submitter.name &&
        submitter.value
      ) {
        formData.set(submitter.name, submitter.value);
      }
      if (saveConflict || recovery.pendingChoice) return;
      submitting.current = { passwordChanged: false, recoverableChanges };
      recovery.beginSubmission();
      // Revalidate this form even if another form becomes the event default.
      submit(formData, {
        method: "post",
        action: input.id ? `?form=${encodeURIComponent(input.id)}` : undefined,
      });
    },
    () => {
      const parsed = saveFormSchema.safeParse(input);
      reportClientValidation(
        parsed.success
          ? "Review the form settings before continuing."
          : (parsed.error.issues[0]?.message ??
              "Review the form settings before continuing."),
      );
    },
  );

  function patchField(patch: Partial<FormField>) {
    if (!selected) return;
    const schema = {
      ...input.schema,
      fields: input.schema.fields.map((field) =>
        field.id === selected.id ? { ...field, ...patch } : field,
      ),
    };
    if (patch.sectionId !== undefined) {
      const issue = conditionalFieldOrderIssue(
        formFieldsInDisplayOrder(schema),
      );
      if (issue) {
        reportClientValidation(issue, "structure");
        return;
      }
    }
    change({
      ...input,
      schema,
    });
  }

  return {
    categoryField,
    change,
    clientValidationLocation,
    clientValidationMessage,
    dirty: dirty || savingChanges,
    saveConflict,
    formRef,
    input,
    navigationState: navigation.state,
    patchField,
    pendingIntent,
    publishOpen,
    recovery,
    recoveryPayload,
    reportClientValidation,
    selected,
    setPublishOpen,
    setSelectedId,
    submitBuilder,
  };
}
