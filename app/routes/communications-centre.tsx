import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Link,
  useActionData,
  useNavigation,
  useNavigationType,
} from "react-router";
import {
  SenderDnsRecords,
  type TemplateDraftFields,
} from "~/components/communications-centre-panels";
import {
  CommunicationsSetupView,
  CommunicationsWorkView,
} from "~/components/communications-centre-workspace";
import { ButtonLink } from "~/components/ui/button";
import { useDraftRecovery } from "~/platform/drafts/draft-recovery";
import type { Route } from "./+types/communications-centre";
import {
  type ActionResult,
  action,
  loader,
} from "./communications-centre.server";

export type { CommunicationsCentreLoaderData } from "./communications-centre.server";
export { action, loader };

export const meta = () => [{ title: "Communications · Program Cue" }];

export default function CommunicationsCentre({
  loaderData,
}: Route.ComponentProps) {
  // Remount before any editor or recovery effect can observe another
  // account's dirty fields, even when both viewers selected the same version.
  const { eventId, personId } = loaderData.recoveryScope;
  return (
    <CommunicationsWorkspace
      key={JSON.stringify([eventId, personId])}
      loaderData={loaderData}
    />
  );
}

function CommunicationsWorkspace({
  loaderData,
}: Pick<Route.ComponentProps, "loaderData">) {
  const actionData = useActionData<typeof action>() as ActionResult | undefined;
  const navigation = useNavigation();
  const navigationType = useNavigationType();
  const selected = loaderData.selected;
  const working = navigation.state !== "idle";
  const pendingIntent = navigation.formData?.get("intent");
  const [templateDirty, setTemplateDirty] = useState(false);
  const templateName = selected?.name ?? "";
  const templateCategory = selected?.category ?? "ad_hoc";
  const templateSubject =
    selected?.subject ??
    "Hi {{recipient.firstName}} — an update from {{event.name}}";
  const templateBody =
    selected?.content.body ??
    "Hi {{recipient.firstName}},\n\nHere is an update from {{event.name}}.";
  const templatePhysicalAddress =
    selected?.content.physicalAddress ?? loaderData.organisationPhysicalAddress;
  const templateButtonText = selected?.content.buttonText ?? "";
  const templateButtonUrl = selected?.content.buttonUrl ?? "";
  const templateFromServer = useMemo<TemplateDraftFields>(
    () => ({
      name: templateName,
      category: templateCategory,
      subject: templateSubject,
      body: templateBody,
      physicalAddress: templatePhysicalAddress,
      buttonText: templateButtonText,
      buttonUrl: templateButtonUrl,
    }),
    [
      templateBody,
      templateButtonText,
      templateButtonUrl,
      templateCategory,
      templateName,
      templatePhysicalAddress,
      templateSubject,
    ],
  );
  const source = useMemo(
    () => ({
      recordId: selected?.templateId ?? "new",
      revision: `${selected?.id ?? "new"}:${selected?.versionNumber ?? 0}`,
      payload: templateFromServer,
    }),
    [
      selected?.templateId,
      selected?.id,
      selected?.versionNumber,
      templateFromServer,
    ],
  );
  const [loaded, setLoaded] = useState(source);
  const [templateDraft, setTemplateDraft] = useState(templateFromServer);
  const restoreTemplate = useCallback((draft: TemplateDraftFields) => {
    setTemplateDraft(draft);
    setTemplateDirty(true);
  }, []);
  const recovery = useDraftRecovery({
    scope: {
      ...loaderData.recoveryScope,
      recordType: "communication_template",
      recordId: loaded.recordId,
    },
    serverRevision: loaded.revision,
    payload: templateDraft,
    dirty: templateDirty,
    onRestore: restoreTemplate,
  });
  useEffect(() => {
    if (navigation.state !== "idle") return;
    if (loaded === source) {
      if (actionData) void recovery.finishSubmission(null);
      return;
    }
    // Process a validated save redirect before moving recovery to the
    // assigned template ID. History and validation responses are not saves.
    const savedRecord =
      !actionData &&
      navigationType !== "POP" &&
      loaderData.clearedRecoveryRecord === loaded.recordId
        ? loaded.recordId
        : null;
    const continued =
      savedRecord &&
      recovery.hasSubmissionEdits() &&
      JSON.stringify(templateDraft) !== JSON.stringify(source.payload);
    void recovery.finishSubmission(
      savedRecord,
      savedRecord
        ? {
            revision: source.revision,
            createdRecordId:
              savedRecord === "new" ? source.recordId : undefined,
            payload: source.payload,
          }
        : undefined,
    );
    setLoaded(source);
    if (!continued) {
      setTemplateDraft(source.payload);
      setTemplateDirty(false);
    }
  }, [
    actionData,
    loaded,
    loaderData.clearedRecoveryRecord,
    navigation.state,
    navigationType,
    recovery.finishSubmission,
    recovery.hasSubmissionEdits,
    source,
    templateDraft,
  ]);
  const setup = loaderData.view === "setup";
  return (
    <>
      <div className="page-head comms-page-head">
        <div>
          <h1>{setup ? "Delivery settings" : "Communications"}</h1>
        </div>
        <div className="page-actions">
          {setup ? (
            <ButtonLink to="/admin/communications">
              Back to Communications
            </ButtonLink>
          ) : (
            <ButtonLink variant="primary" to="/admin/communications/compose">
              New communication
            </ButtonLink>
          )}
        </div>
      </div>

      {loaderData.activeFilter === "failed" ? (
        <div className="validation-item error mb" role="status">
          <strong>Failed delivery filter</strong>
          <span>
            {loaderData.communications.length} failed or partially failed
            communication{loaderData.communications.length === 1 ? "" : "s"}{" "}
            require attention.
          </span>
          <ButtonLink size="small" to="/admin/communications">
            Clear filter
          </ButtonLink>
        </div>
      ) : null}

      {loaderData.notice ? (
        <div className="card pad mb validation-item ok" role="status">
          <strong>✓</strong>
          <span>
            {loaderData.notice} Preview it, then publish when it is ready.
          </span>
        </div>
      ) : null}
      {loaderData.deliveryNotice ? (
        <div className="card pad mb validation-item ok" role="status">
          <strong>✓</strong>
          <span>{loaderData.deliveryNotice}</span>
        </div>
      ) : null}
      {loaderData.audiencePreset ? (
        <div className="card pad mb validation-item warn" role="status">
          <strong>Reminder preset</strong>
          <span>
            {loaderData.categoryPreset === "task_reminder"
              ? "The task-reminder audience is preselected; use the matching published template."
              : "An audience has been preselected."}{" "}
            Review the exact recipients in preview before confirming delivery.
          </span>
          <ButtonLink
            size="small"
            to={`/admin/communications/compose?${new URLSearchParams({
              audience: loaderData.audiencePreset,
              ...(loaderData.categoryPreset
                ? { category: loaderData.categoryPreset }
                : {}),
            })}`}
          >
            Start durable draft
          </ButtonLink>
        </div>
      ) : null}
      {actionData ? (
        <div
          className={`card pad mb validation-item ${actionData.ok ? "ok" : "error"}`}
          role={actionData.ok ? "status" : "alert"}
        >
          <strong>{actionData.ok ? "✓" : "△"}</strong>
          <div>
            {actionData.message}
            {actionData.operationId ? (
              <>
                {" "}
                <Link to="/admin/operations">Follow it in Operations</Link>
              </>
            ) : null}
            {actionData.senderRecords ? (
              <SenderDnsRecords records={actionData.senderRecords} />
            ) : null}
          </div>
        </div>
      ) : null}

      {setup ? (
        <CommunicationsSetupView
          loaderData={loaderData}
          working={working}
          pendingIntent={pendingIntent}
        />
      ) : (
        <CommunicationsWorkView
          loaderData={loaderData}
          selected={selected}
          working={working}
          pendingIntent={pendingIntent}
          recovery={recovery}
          templateDirty={templateDirty}
          templateDraft={templateDraft}
          setTemplateDraft={setTemplateDraft}
          setTemplateDirty={setTemplateDirty}
        />
      )}
    </>
  );
}
