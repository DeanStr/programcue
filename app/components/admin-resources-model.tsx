import {
  createContext,
  type Dispatch,
  type SetStateAction,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  useActionData,
  useLocation,
  useNavigation,
  useNavigationType,
} from "react-router";
import type { ResourceAuthoringService } from "~/modules/resources/resource-authoring-service.server";
import {
  parseResourceDocument,
  type TiptapNode,
  validateResourceDocumentEmbedStructure,
} from "~/modules/resources/resource-content";
import {
  emptyResourceExternalEmbedDraft,
  isResourceRecoveryPayload,
  parseResourceRecoveryPayload,
  type ResourceExternalEmbedDraft,
  type ResourceRecoveryPayload,
} from "~/modules/resources/resource-recovery";
import {
  type DraftRecoveryController,
  useDraftRecovery,
} from "~/platform/drafts/draft-recovery";

type ResourceAdminWorkspaceData = Awaited<
  ReturnType<ResourceAuthoringService["getAdminWorkspace"]>
>;

export type AdminResourcesData = ResourceAdminWorkspaceData & {
  recoveryScope: { eventId: string; personId: string };
  createdFromLocalDraft: boolean;
  liveUpdateDelayed: boolean;
};

type ResourceIntent = "save" | "publish";

type AdminResourcesActionData = {
  ok: boolean;
  message: string;
  intent?: string;
  committed?: boolean;
  conflict?: boolean;
};

type ResourceAudienceScope = NonNullable<
  AdminResourcesData["selected"]
>["audienceScope"];

type ResourceAdminModel = {
  loaderData: AdminResourcesData;
  actionData: AdminResourcesActionData | undefined;
  navigation: ReturnType<typeof useNavigation>;
  pendingIntent: FormDataEntryValue | null | undefined;
  selected: AdminResourcesData["selected"];
  document: TiptapNode;
  setDocument: Dispatch<SetStateAction<TiptapNode>>;
  externalEmbedDraft: ResourceExternalEmbedDraft;
  setExternalEmbedDraft: Dispatch<SetStateAction<ResourceExternalEmbedDraft>>;
  creating: boolean;
  setCreating: Dispatch<SetStateAction<boolean>>;
  audienceScope: ResourceAudienceScope;
  setAudienceScope: Dispatch<SetStateAction<ResourceAudienceScope>>;
  title: string;
  setTitle: Dispatch<SetStateAction<string>>;
  slug: string;
  setSlug: Dispatch<SetStateAction<string>>;
  category: string;
  setCategory: Dispatch<SetStateAction<string>>;
  audiencePersonIds: string[];
  setAudiencePersonIds: Dispatch<SetStateAction<string[]>>;
  acknowledgementRequired: boolean;
  setAcknowledgementRequired: Dispatch<SetStateAction<boolean>>;
  dirty: boolean;
  setDirty: Dispatch<SetStateAction<boolean>>;
  publishConfirmationOpen: boolean;
  setPublishConfirmationOpen: Dispatch<SetStateAction<boolean>>;
  previewViewport: "mobile" | "desktop";
  setPreviewViewport: Dispatch<SetStateAction<"mobile" | "desktop">>;
  recoveryPayload: ResourceRecoveryPayload;
  resourcePreview: { error: string | null };
  editorRevision: string;
  editing: AdminResourcesData["selected"];
  editorKey: string;
  beginSave(intent: ResourceIntent): void;
  saveConflict: boolean;
  recovery: DraftRecoveryController<ResourceRecoveryPayload>;
};

export const emptyResourceDocument: TiptapNode = {
  type: "doc",
  content: [{ type: "paragraph" }],
};

export function useResourceAdminState(
  loaderData: AdminResourcesData,
): ResourceAdminModel {
  const actionData = useActionData<AdminResourcesActionData>();
  const navigation = useNavigation();
  const location = useLocation();
  const navigationType = useNavigationType();
  const pendingIntent = navigation.formData?.get("intent");
  const selected = loaderData.selected;
  const [document, setDocument] = useState<TiptapNode>(
    selected?.document ?? emptyResourceDocument,
  );
  const [externalEmbedDraft, setExternalEmbedDraft] = useState(
    emptyResourceExternalEmbedDraft,
  );
  const [creating, setCreating] = useState(!selected);
  const [audienceScope, setAudienceScope] = useState(
    selected?.audienceScope ?? "all_speakers",
  );
  const [title, setTitle] = useState(selected?.title ?? "");
  const [slug, setSlug] = useState(selected?.slug ?? "");
  const [category, setCategory] = useState(selected?.category ?? "");
  const [audiencePersonIds, setAudiencePersonIds] = useState<string[]>(
    selected?.audiencePersonIds ?? [],
  );
  const [acknowledgementRequired, setAcknowledgementRequired] = useState(
    selected?.acknowledgementRequired ?? false,
  );
  const [dirty, setDirty] = useState(false);
  const [publishConfirmationOpen, setPublishConfirmationOpen] = useState(false);
  const [previewViewport, setPreviewViewport] = useState<"mobile" | "desktop">(
    "desktop",
  );
  const recoveryPayload: ResourceRecoveryPayload = useMemo(
    () => ({
      title,
      slug,
      category,
      audienceScope,
      audiencePersonIds,
      acknowledgementRequired,
      document,
      externalEmbedDraft,
    }),
    [
      acknowledgementRequired,
      audiencePersonIds,
      audienceScope,
      category,
      document,
      externalEmbedDraft,
      slug,
      title,
    ],
  );
  const resourcePreview = useMemo(() => {
    try {
      const parsedDocument = parseResourceDocument(document);
      validateResourceDocumentEmbedStructure(parsedDocument);
      return { error: null };
    } catch (error) {
      return {
        error:
          error instanceof Error
            ? error.message
            : "The resource preview could not be rendered.",
      };
    }
  }, [document]);
  // Advance the recovery scope together with the editor fields, after the
  // pending submission has been reconciled against the previous version.
  const [loaded, setLoaded] = useState(selected);
  // A conflict keeps the editor on its original revision. Track which
  // loader result we handled separately so New resource stays a user choice.
  const lastSelection = useRef({ selected, locationKey: location.key });
  const submitted = useRef<{
    intent: ResourceIntent;
    id: string;
    revision: number;
  } | null>(null);
  const [conflictingSave, setConflictingSave] = useState<{
    id: string;
    revision: string;
  } | null>(null);
  const editing = creating ? null : loaded;
  const staleCopy = !!conflictingSave && conflictingSave.id === editing?.id;
  const saveConflict =
    staleCopy || (!!editing && actionData?.conflict === true);
  const editorKey = editing?.versionId ?? "new";
  const editorRevision = staleCopy
    ? conflictingSave.revision
    : String(editing?.revision ?? 0);
  const restoreDraft = useCallback(
    (rawPayload: ResourceRecoveryPayload, revision: string) => {
      const payload = parseResourceRecoveryPayload(rawPayload);
      // Reselecting a dirty resource preserves its old editor baseline.
      // Compare the restored copy with the latest read of that resource.
      if (
        editing &&
        selected?.id === editing.id &&
        revision === String(selected.revision)
      ) {
        setLoaded(selected);
        setConflictingSave(null);
      } else {
        setConflictingSave(editing ? { id: editing.id, revision } : null);
      }
      setTitle(payload.title);
      setSlug(payload.slug);
      setCategory(payload.category);
      setAudienceScope(payload.audienceScope);
      setAudiencePersonIds(payload.audiencePersonIds);
      setAcknowledgementRequired(payload.acknowledgementRequired);
      setDocument(payload.document);
      setExternalEmbedDraft(payload.externalEmbedDraft);
      setDirty(true);
    },
    [editing, selected],
  );
  const recovery = useDraftRecovery({
    scope: {
      ...loaderData.recoveryScope,
      recordType: "resource_page",
      recordId: editing?.id ?? "new",
    },
    // The guarded page revision advances on every draft save and publish.
    // The loader may already have the next author's immutable version.
    serverRevision: editorRevision,
    payload: recoveryPayload,
    dirty,
    onRestore: restoreDraft,
    isPayloadCompatible: isResourceRecoveryPayload,
  });
  function beginSave(intent: ResourceIntent) {
    submitted.current = {
      intent,
      id: editing?.id ?? "new",
      revision: editing?.revision ?? 0,
    };
    recovery.beginSubmission();
  }

  useEffect(() => {
    if (navigation.state !== "idle") return;
    const pending = submitted.current;
    submitted.current = null;
    const created =
      pending?.intent === "save" &&
      pending.id === "new" &&
      !actionData &&
      navigationType !== "POP" &&
      loaderData.createdFromLocalDraft;
    const saved =
      pending &&
      selected &&
      (created ||
        (pending.id === selected.id &&
          (actionData?.ok || actionData?.committed) &&
          actionData.intent === pending.intent));
    const conflict = !!saved && selected.revision !== pending.revision + 1;
    const continuing = saved && recovery.hasSubmissionEdits();
    if (pending) {
      void recovery.finishSubmission(
        saved ? pending.id : null,
        saved
          ? {
              createdRecordId: created ? selected.id : undefined,
              revision: String(pending.revision + 1),
            }
          : undefined,
      );
    }
    const previous = lastSelection.current;
    if (previous.selected === selected) return;
    lastSelection.current = { selected, locationKey: location.key };
    // The loader selects a default library item even when the administrator
    // just revisits the page. Only a deliberate selection or a successful
    // creation should replace the in-progress new resource.
    const choseResource =
      selected &&
      location.key !== previous.locationKey &&
      new URLSearchParams(location.search).get("resource") === selected.id;
    if (creating && !saved && !choseResource) return;
    // Reselecting a resource is not permission to discard a rejected edit.
    // Keep the original revision and editor key until explicitly resolved.
    if (
      !saved &&
      editing &&
      selected?.id === editing.id &&
      (dirty || saveConflict) &&
      (saveConflict ||
        selected.revision !== editing.revision ||
        selected.versionId !== editing.versionId)
    ) {
      if (!staleCopy)
        setConflictingSave({ id: editing.id, revision: editorRevision });
      return;
    }
    setLoaded(selected);
    if (
      !saved &&
      !creating &&
      selected?.id === loaded?.id &&
      selected?.versionId === loaded?.versionId
    )
      return;
    setConflictingSave(
      conflict
        ? { id: selected.id, revision: String(pending.revision + 1) }
        : null,
    );
    setCreating(!selected);
    setPublishConfirmationOpen(false);
    if (continuing || conflict) {
      setDirty(true);
      return;
    }
    setDocument(selected?.document ?? emptyResourceDocument);
    setAudienceScope(selected?.audienceScope ?? "all_speakers");
    setTitle(selected?.title ?? "");
    setSlug(selected?.slug ?? "");
    setCategory(selected?.category ?? "");
    setAudiencePersonIds(selected?.audiencePersonIds ?? []);
    setAcknowledgementRequired(selected?.acknowledgementRequired ?? false);
    setExternalEmbedDraft(emptyResourceExternalEmbedDraft);
    setDirty(false);
  }, [
    actionData,
    creating,
    dirty,
    editing,
    editorRevision,
    saveConflict,
    staleCopy,
    loaderData.createdFromLocalDraft,
    loaded,
    location.key,
    location.search,
    navigation.state,
    navigationType,
    recovery.finishSubmission,
    recovery.hasSubmissionEdits,
    selected,
  ]);
  return {
    loaderData,
    actionData,
    beginSave,
    saveConflict,
    navigation,
    pendingIntent,
    selected,
    document,
    setDocument,
    externalEmbedDraft,
    setExternalEmbedDraft,
    creating,
    setCreating,
    audienceScope,
    setAudienceScope,
    title,
    setTitle,
    slug,
    setSlug,
    category,
    setCategory,
    audiencePersonIds,
    setAudiencePersonIds,
    acknowledgementRequired,
    setAcknowledgementRequired,
    dirty,
    setDirty,
    publishConfirmationOpen,
    setPublishConfirmationOpen,
    previewViewport,
    setPreviewViewport,
    recoveryPayload,
    resourcePreview,
    editorRevision,
    editing,
    editorKey,
    recovery,
  };
}

export const ResourceAdminModelContext =
  createContext<ResourceAdminModel | null>(null);

export function useResourceAdminModel(): ResourceAdminModel {
  const model = useContext(ResourceAdminModelContext);
  if (!model) throw new Error("Resource administration model is unavailable.");
  return model;
}
