import {
  AlertTriangle,
  BookOpenCheck,
  CheckCircle2,
  ExternalLink,
  Plus,
} from "lucide-react";
import { Form, Link } from "react-router";
import { BrandMark } from "~/components/brand-mark";
import { Dialog } from "~/components/dialog";
import {
  DirectMultipartUpload,
  DirectUploadCompletionConflictError,
} from "~/components/direct-multipart-upload";
import {
  DraftRecoveryFeedback,
  DraftRecoveryStatus,
  LoadServerVersionButton,
} from "~/components/draft-recovery-feedback";
import { Button, ButtonLink } from "~/components/ui/button";
import { DerivedSlugField } from "~/components/ui/derived-slug-field";
import { DomainStatusBadge } from "~/components/ui/domain-status-badge";
import { PageHeader } from "~/components/ui/page-header";
import { ScopedStyle } from "~/components/ui/scoped-style";
import { requireValue } from "~/lib/required-value";
import { maximumMegabytes } from "~/modules/files/file-policy";
import { emptyResourceExternalEmbedDraft } from "~/modules/resources/resource-recovery";
import { UserFacingError } from "~/platform/user-facing-error";
import {
  type AdminResourcesData,
  emptyResourceDocument as emptyDocument,
  ResourceAdminModelContext,
  useResourceAdminModel,
  useResourceAdminState,
} from "./admin-resources-model";
import { ResourceDocument } from "./resource-document";
import { ResourceExternalEmbedEditor } from "./resource-external-embed-editor";
import { RichResourceEditor } from "./rich-resource-editor";

type ResourceAttachmentCompletion = {
  ok?: boolean;
  committed?: boolean;
  error?: string;
  message?: string;
};

export async function readResourceAttachmentCompletion(response: Response) {
  const result = (await response.json()) as ResourceAttachmentCompletion;
  if (response.status === 409)
    throw new DirectUploadCompletionConflictError(
      result.error ??
        "The resource draft changed during upload. Reload the latest draft before choosing the file again.",
    );
  if (response.status === 207 && result.committed === true) {
    return {
      message:
        result.message ??
        "The attachment was saved, but other open views could not be updated automatically. Reload them before continuing.",
    };
  }
  if (!response.ok || result.ok !== true)
    throw new UserFacingError(
      result.error ??
        result.message ??
        "The attachment could not be saved. Try again.",
    );
  return { message: result.message };
}

function ResourceSaveIntent() {
  return <input type="hidden" name="intent" value="save" />;
}

function ResourceEditingIdentity() {
  const { editing, editorRevision } = useResourceAdminModel();
  return editing ? (
    <>
      <input type="hidden" name="id" value={editing.id} />
      <input type="hidden" name="revision" value={editorRevision} />
    </>
  ) : null;
}

function ResourceDocumentValue() {
  const { document } = useResourceAdminModel();
  return (
    <input type="hidden" name="documentJson" value={JSON.stringify(document)} />
  );
}

function ResourceEditorHeader() {
  const { editing } = useResourceAdminModel();
  return (
    <div className="resource-editor-head">
      <div>
        <span className="pc-section-kicker">
          {editing
            ? `Version ${editing.versionNumber ?? 1} · ${editing.versionStatus}`
            : "New draft"}
        </span>
        <h2>{editing?.title ?? "Untitled resource"}</h2>
      </div>
      {editing ? (
        <DomainStatusBadge domain="content" status={editing.status} />
      ) : null}
    </div>
  );
}

function ResourceSettingsPanel() {
  const {
    audienceScope,
    setAudienceScope,
    title,
    setTitle,
    slug,
    setSlug,
    category,
    setCategory,
    setDirty,
    editing,
    editorKey,
  } = useResourceAdminModel();
  return (
    <div className="resource-settings-grid">
      <label className="label">
        Title
        <input
          className="field"
          name="title"
          value={title}
          onChange={(event) => {
            setTitle(event.target.value);
            setDirty(true);
          }}
          required
          maxLength={180}
        />
      </label>
      <DerivedSlugField
        source={title}
        value={slug}
        onChange={(value) => {
          setSlug(value);
          setDirty(true);
        }}
        initiallyDerived={!editing}
        resetKey={editorKey}
        maximumLength={100}
      />
      <label className="label">
        Category
        <input
          className="field"
          name="category"
          value={category}
          onChange={(event) => {
            setCategory(event.target.value);
            setDirty(true);
          }}
        />
      </label>
      <label className="label">
        Audience
        <select
          className="select"
          name="audienceScope"
          value={audienceScope}
          onChange={(event) => {
            const value = event.target.value;
            if (
              value === "all_speakers" ||
              value === "accepted_speakers" ||
              value === "confirmed_speakers" ||
              value === "custom"
            ) {
              setAudienceScope(value);
              setDirty(true);
            }
          }}
        >
          <option value="all_speakers">All speakers</option>
          <option value="accepted_speakers">
            Speakers with accepted sessions
          </option>
          <option value="confirmed_speakers">
            Speakers with confirmed sessions
          </option>
          <option value="custom">Selected speakers</option>
        </select>
      </label>
    </div>
  );
}

function ResourceCustomAudiencePanel() {
  const {
    loaderData,
    audienceScope,
    audiencePersonIds,
    setAudiencePersonIds,
    setDirty,
  } = useResourceAdminModel();
  return audienceScope === "custom" ? (
    <fieldset className="card pad mt">
      <legend>Selected speakers</legend>
      {loaderData.audienceCandidates.length ? (
        <div className="stack">
          {loaderData.audienceCandidates.map((person) => (
            <label className="toggle" key={person.id}>
              <input
                type="checkbox"
                name="audiencePersonIds"
                value={person.id}
                checked={audiencePersonIds.includes(person.id)}
                onChange={(event) => {
                  setAudiencePersonIds((current) =>
                    event.target.checked
                      ? [...new Set([...current, person.id])]
                      : current.filter((id) => id !== person.id),
                  );
                  setDirty(true);
                }}
              />{" "}
              <span>
                <strong>{person.displayName}</strong>
                <small>{person.email}</small>
              </span>
            </label>
          ))}
        </div>
      ) : (
        <p className="help">
          Add speakers to sessions before creating a selected-speaker audience.
        </p>
      )}
    </fieldset>
  ) : null;
}

function ResourceAcknowledgementSetting() {
  const { acknowledgementRequired, setAcknowledgementRequired, setDirty } =
    useResourceAdminModel();
  return (
    <label className="speaker-confirm">
      <input
        type="checkbox"
        name="acknowledgementRequired"
        checked={acknowledgementRequired}
        onChange={(event) => {
          setAcknowledgementRequired(event.target.checked);
          setDirty(true);
        }}
      />{" "}
      Create and track an acknowledgement task for this resource
    </label>
  );
}

function ResourceAuthoringPanel() {
  const {
    loaderData,
    document,
    setDocument,
    externalEmbedDraft,
    setExternalEmbedDraft,
    setDirty,
    editorKey,
  } = useResourceAdminModel();
  return (
    <div className="resource-authoring-grid">
      <div>
        <div className="label">Page content</div>
        <RichResourceEditor
          key={editorKey}
          document={document}
          onChange={(next) => {
            setDocument(next);
            setDirty(true);
          }}
        />
      </div>
      <ResourceExternalEmbedEditor
        document={document}
        configuration={loaderData.embedConfiguration}
        draft={externalEmbedDraft}
        onChange={(next) => {
          setDocument(next);
          setDirty(true);
        }}
        onDraftChange={(next) => {
          setExternalEmbedDraft(next);
          setDirty(true);
        }}
      />
    </div>
  );
}

function ResourcePreviewPanel() {
  const {
    loaderData,
    document,
    title,
    category,
    previewViewport,
    setPreviewViewport,
    resourcePreview,
  } = useResourceAdminModel();
  /* The editor already formats the page as it is written, so the speaker
     preview, with its event chrome, embeds and device widths, opens on
     request instead of repeating the whole page beneath it. */
  return (
    <details className="pc-disclosure resource-live-preview mt">
      <summary>Preview as speakers see it</summary>
      <fieldset
        className="pc-segmented resource-preview-size"
        aria-label="Resource preview size"
      >
        <button
          type="button"
          aria-pressed={previewViewport === "mobile"}
          onClick={() => setPreviewViewport("mobile")}
        >
          Mobile
        </button>
        <button
          type="button"
          aria-pressed={previewViewport === "desktop"}
          onClick={() => setPreviewViewport("desktop")}
        >
          Desktop
        </button>
      </fieldset>
      {resourcePreview.error ? (
        <div className="validation-item error" role="alert">
          <strong>Preview unavailable</strong>
          <span>{resourcePreview.error}</span>
        </div>
      ) : (
        <ScopedStyle
          as="article"
          className={`resource-preview-device event-branded is-${previewViewport}`}
          values={{
            "--event-accent": loaderData.previewEvent.brandAccent,
          }}
        >
          <header>
            <BrandMark size="small" />
            <span>
              <strong>{loaderData.previewEvent.name}</strong>
              <small>Speaker resources</small>
            </span>
          </header>
          <div className="speaker-resource-content">
            <span className="pill">{category.trim() || "General"}</span>
            <h2>{title.trim() || "Untitled resource"}</h2>
            <ResourceDocument
              document={document}
              configuration={loaderData.embedConfiguration}
            />
          </div>
        </ScopedStyle>
      )}
      <p className="help">
        This preview is local to your browser. Saving creates the draft version
        of record; publishing controls what speakers can see.
      </p>
    </details>
  );
}

function ResourceEditorActions() {
  const { navigation, pendingIntent, recovery, saveConflict } =
    useResourceAdminModel();
  return (
    <div className="sticky-actions">
      <DraftRecoveryStatus state={recovery.state} />
      <span className="spacer" />
      <Button
        type="submit"
        variant="primary"
        disabled={
          saveConflict ||
          navigation.state !== "idle" ||
          !!recovery.pendingChoice
        }
      >
        {navigation.state === "submitting" && pendingIntent === "save"
          ? "Saving…"
          : "Save draft version"}
      </Button>
    </div>
  );
}

function ResourceEditorPanel() {
  const {
    loaderData,
    navigation,
    dirty,
    publishConfirmationOpen,
    setPublishConfirmationOpen,
    editing,
    editorKey,
    beginSave,
    recovery,
    saveConflict,
  } = useResourceAdminModel();
  const action = editing
    ? `/admin/resources?resource=${encodeURIComponent(editing.id)}`
    : "/admin/resources";
  return (
    <section className="pc-res-editor">
      <Form
        key={editorKey}
        method="post"
        className="resource-edit-form"
        action={action}
        onSubmit={(event) => {
          if (
            saveConflict ||
            recovery.pendingChoice ||
            navigation.state !== "idle"
          )
            event.preventDefault();
          else beginSave("save");
        }}
      >
        <ResourceSaveIntent />
        <ResourceEditingIdentity />
        <ResourceDocumentValue />
        <ResourceEditorHeader />
        <ResourceSettingsPanel />
        <ResourceCustomAudiencePanel />
        <ResourceAcknowledgementSetting />
        <ResourceAuthoringPanel />
        <ResourcePreviewPanel />
        <ResourceEditorActions />
      </Form>
      {editing ? (
        <div className="resource-secondary-actions">
          {editing.versionId ? (
            <DirectMultipartUpload
              key={`${editing.versionId}:${editing.revision}`}
              target={{ targetType: "resource", targetId: editing.id }}
              kinds={[
                {
                  value: "resource_attachment",
                  label: "Resource attachment",
                  accept:
                    ".pdf,.doc,.docx,.xls,.xlsx,.zip,application/pdf,application/zip",
                  maximumBytes:
                    loaderData.previewEvent.filePolicy
                      .supportingDocumentMaximumBytes,
                },
              ]}
              heading="Private resource attachment"
              description={`PDF, Office document or ZIP attachments upload straight from this browser to private storage (maximum ${maximumMegabytes(loaderData.previewEvent.filePolicy.supportingDocumentMaximumBytes)} MB). Save page edits first; the completed file is linked only to this exact draft version and stays quarantined until scanning passes.`}
              disabled={
                editing.versionStatus !== "draft" ||
                saveConflict ||
                !!recovery.pendingChoice ||
                dirty ||
                navigation.state !== "idle"
              }
              onCompleted={async ({ assetId, versionId }) => {
                const response = await fetch("/files/resource-attachment", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    pageId: editing.id,
                    pageVersionId: editing.versionId,
                    revision: editing.revision,
                    assetId,
                    fileVersionId: versionId,
                  }),
                });
                return readResourceAttachmentCompletion(response);
              }}
            />
          ) : (
            <div className="validation-item error" role="alert">
              This resource has no current draft version. Save a draft before
              uploading an attachment.
            </div>
          )}
          {editing.attachments.length ? (
            <div className="stack resource-admin-attachments">
              {editing.attachments.map((attachment) => (
                <div className="file-version-row" key={attachment.id}>
                  <span>
                    <strong>{attachment.filename}</strong>
                    <small>
                      {attachment.uploadStatus} · scan {attachment.scanStatus}
                    </small>
                  </span>
                  <span
                    className={`status ${attachment.scanStatus === "clean" ? "success" : "warning"}`}
                  >
                    {attachment.scanStatus === "pending"
                      ? "Quarantined"
                      : attachment.scanStatus}
                  </span>
                </div>
              ))}
            </div>
          ) : null}
          <div className="page-actions resource-publish-action">
            <Button
              variant="primary"
              type="button"
              onClick={() => setPublishConfirmationOpen(true)}
              disabled={
                editing.versionStatus !== "draft" ||
                saveConflict ||
                !!recovery.pendingChoice ||
                dirty ||
                navigation.state !== "idle"
              }
            >
              <BookOpenCheck aria-hidden size={15} /> Publish current draft
            </Button>
          </div>
        </div>
      ) : null}
      {publishConfirmationOpen && editing ? (
        <Dialog
          title="Publish this resource version?"
          onClose={() => setPublishConfirmationOpen(false)}
          footer={
            <>
              <Button
                type="button"
                onClick={() => setPublishConfirmationOpen(false)}
              >
                Keep as draft
              </Button>
              <Form
                method="post"
                action={action}
                onSubmit={(event) => {
                  if (recovery.pendingChoice) {
                    event.preventDefault();
                    return;
                  }
                  beginSave("publish");
                  setPublishConfirmationOpen(false);
                }}
              >
                <input type="hidden" name="intent" value="publish" />
                <input type="hidden" name="id" value={editing.id} />
                <input type="hidden" name="revision" value={editing.revision} />
                <Button
                  variant="primary"
                  type="submit"
                  disabled={
                    !!recovery.pendingChoice ||
                    (editing.publicationImpact?.blockingDependentTasks ?? 0) > 0
                  }
                >
                  Publish version {editing.versionNumber}
                </Button>
              </Form>
            </>
          }
        >
          <p>
            <strong>{editing.title}</strong> will immediately replace the
            current public resource for its audience.
          </p>
          <ul>
            <li>Audience: {editing.audienceScope.replaceAll("_", " ")}.</li>
            {editing.acknowledgementRequired ? (
              <li>
                Create or reset acknowledgement tasks for{" "}
                {editing.publicationImpact?.tasksCreatedOrReset ?? 0} eligible
                speaker
                {(editing.publicationImpact?.eligibleSpeakerCount ?? 0) === 1
                  ? ""
                  : "s"}
                .
              </li>
            ) : (
              <li>No acknowledgement will be required for this version.</li>
            )}
            {(editing.publicationImpact?.tasksWaived ?? 0) > 0 ? (
              <li>
                Waive{" "}
                {
                  requireValue(
                    editing.publicationImpact,
                    "Required editing.publicationImpact is unavailable.",
                  ).tasksWaived
                }{" "}
                existing acknowledgement task
                {requireValue(
                  editing.publicationImpact,
                  "Required editing.publicationImpact is unavailable.",
                ).tasksWaived === 1
                  ? ""
                  : "s"}
                .
              </li>
            ) : null}
            {(editing.publicationImpact?.templateDependenciesRemoved ?? 0) >
            0 ? (
              <li>
                Remove acknowledgement as a prerequisite from{" "}
                {
                  requireValue(
                    editing.publicationImpact,
                    "Required editing.publicationImpact is unavailable.",
                  ).templateDependenciesRemoved
                }{" "}
                active task template
                {requireValue(
                  editing.publicationImpact,
                  "Required editing.publicationImpact is unavailable.",
                ).templateDependenciesRemoved === 1
                  ? ""
                  : "s"}
                .
              </li>
            ) : null}
          </ul>
          {(editing.publicationImpact?.blockingDependentTasks ?? 0) > 0 ? (
            <div className="validation-item error" role="alert">
              Reopen the submitted or completed dependent task before publishing
              this acknowledgement reset.
            </div>
          ) : null}
        </Dialog>
      ) : null}
    </section>
  );
}

function ResourceLibraryPanel() {
  const { loaderData, selected, creating } = useResourceAdminModel();
  return (
    <aside className="pc-res-library">
      <div className="pc-res-library-head">
        <h2>Library</h2>
        <span>{loaderData.pages.length}</span>
      </div>
      {loaderData.pages.length ? (
        <ul className="pc-res-list">
          {loaderData.pages.map((page) => (
            <li key={page.id}>
              <Link
                className={`pc-res-item${!creating && selected?.id === page.id ? " is-active" : ""}`}
                to={`/admin/resources?resource=${page.id}`}
              >
                <strong>{page.title}</strong>
                <small>
                  {page.category ?? "General"} · version{" "}
                  {page.versionNumber ?? "—"}
                </small>
                <DomainStatusBadge domain="content" status={page.status} />
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="pc-res-empty">No resource pages yet.</p>
      )}
    </aside>
  );
}

function ResourceAdministrationLayout() {
  return (
    <div className="pc-res-layout">
      <ResourceLibraryPanel />
      <ResourceEditorPanel />
    </div>
  );
}

function ResourceAdminHeader() {
  const {
    navigation,
    recovery,
    setDocument,
    setExternalEmbedDraft,
    setCreating,
    setAudienceScope,
    setTitle,
    setSlug,
    setCategory,
    setAudiencePersonIds,
    setAcknowledgementRequired,
    setDirty,
  } = useResourceAdminModel();
  return (
    <PageHeader
      title="Speaker resources"
      actions={
        <>
          <ButtonLink
            to="/participant/resources"
            target="_blank"
            rel="noopener noreferrer"
          >
            <ExternalLink aria-hidden size={15} /> Speaker view
            <span className="sr-only"> (opens in a new tab)</span>
          </ButtonLink>
          <Button
            variant="primary"
            type="button"
            disabled={navigation.state !== "idle" || !!recovery.pendingChoice}
            onClick={() => {
              setCreating(true);
              setDocument(emptyDocument);
              setExternalEmbedDraft(emptyResourceExternalEmbedDraft);
              setAudienceScope("all_speakers");
              setTitle("");
              setSlug("");
              setCategory("");
              setAudiencePersonIds([]);
              setAcknowledgementRequired(false);
              setDirty(false);
            }}
          >
            <Plus aria-hidden size={15} /> New resource
          </Button>
        </>
      }
    />
  );
}

function ResourceActionNotice() {
  const { actionData, saveConflict } = useResourceAdminModel();
  if (!actionData || actionData.conflict) return null;
  // A later revision can block further edits without undoing this commit.
  const saved = actionData.ok || actionData.committed === true;
  if (saveConflict && !saved) return null;
  const delayed = saved && !actionData.ok;
  const label = actionData.intent === "publish" ? "Published" : "Saved";
  return (
    <div
      className={`pc-status-notice ${delayed ? "is-warning" : saved ? "is-success" : "is-danger"} mb`}
      role={saved ? "status" : "alert"}
    >
      {actionData.ok ? (
        <CheckCircle2 aria-hidden size={18} />
      ) : (
        <AlertTriangle aria-hidden size={18} />
      )}
      <div className="pc-status-notice-copy">
        <strong>
          {saved ? label : "Action needed"}
          {delayed ? " · live update delayed" : null}
        </strong>
        <div>{actionData.message}</div>
      </div>
    </div>
  );
}

function ResourceLiveUpdateNotice() {
  const { loaderData } = useResourceAdminModel();
  return loaderData.liveUpdateDelayed ? (
    <div className="pc-status-notice is-warning mb" role="status">
      <AlertTriangle aria-hidden size={18} />
      <div className="pc-status-notice-copy">
        <strong>Draft saved · live update delayed</strong>
        <div>
          Your draft is saved. Refresh other open views before continuing.
        </div>
      </div>
    </div>
  ) : null;
}

function ResourceDraftRecoveryNotice() {
  const { recovery, navigation } = useResourceAdminModel();
  return (
    <DraftRecoveryFeedback
      recovery={recovery}
      disabled={navigation.state !== "idle"}
    />
  );
}

function ResourceDraftConflictNotice() {
  const { slug, recoveryPayload, recovery, saveConflict } =
    useResourceAdminModel();
  return saveConflict ? (
    <div className="validation-item error card pad mb" role="alert">
      <strong>Draft conflict</strong>
      <span>
        The editor and browser recovery copy remain intact. Export them or
        explicitly load the latest server version.
      </span>
      <span className="row-actions right">
        <Button
          size="small"
          type="button"
          onClick={() => {
            const blob = new Blob([JSON.stringify(recoveryPayload, null, 2)], {
              type: "application/json",
            });
            const href = URL.createObjectURL(blob);
            const link = window.document.createElement("a");
            link.href = href;
            link.download = `${slug || "resource"}-recovery.json`;
            link.click();
            URL.revokeObjectURL(href);
          }}
        >
          Export local edits
        </Button>
        <LoadServerVersionButton
          recovery={recovery}
          title="Load the latest server version?"
          description="Your unsaved edits and the copy kept in this browser are discarded, then the page reloads the latest saved draft. Export your local edits first if you still need them."
          confirmLabel="Discard and reload"
        />
      </span>
    </div>
  ) : null;
}

function ResourceAdministrationPage() {
  return (
    <div className="pc-res">
      <ResourceAdminHeader />
      <ResourceActionNotice />
      <ResourceLiveUpdateNotice />
      <ResourceDraftRecoveryNotice />
      <ResourceDraftConflictNotice />
      <ResourceAdministrationLayout />
    </div>
  );
}

export function AdminResourcesWorkspace({
  loaderData,
}: {
  loaderData: AdminResourcesData;
}) {
  const model = useResourceAdminState(loaderData);
  return (
    <ResourceAdminModelContext.Provider value={model}>
      <ResourceAdministrationPage />
    </ResourceAdminModelContext.Provider>
  );
}
