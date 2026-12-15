import { DndContext, DragOverlay, type DragStartEvent } from "@dnd-kit/core";
import { ExternalLink, PanelRightClose, PanelRightOpen } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Form } from "react-router";
import { SessionCopyAction } from "~/components/contextual-ai-actions";
import { ScheduleContentWorkflows } from "~/components/schedule-content-workflows";
import { Button, ButtonLink, IconButton } from "~/components/ui/button";
import { statusPresentation } from "~/components/ui/domain-status-badge";
import { StatusNotice } from "~/components/ui/status-notice";
import { sameAutoPlacementSessionRevisions } from "~/modules/schedule/schedule-auto-placement";
import { ScheduleBreakDialog } from "./schedule-break-dialog";
import { useScheduleSaveWarnings } from "./schedule-content-editor-shared";
import { ScheduleCanvasPanel } from "./schedule-planner-canvas-panel";
import {
  AutoPlacementPreviewDialog,
  ScheduleDraftDialog,
  SchedulePublicationDialog,
} from "./schedule-planner-dialogs";
import { placementDeliveryWarning } from "./schedule-planner-optimistic";
import type { SchedulePlannerWorkspaceData } from "./schedule-planner-panel-types";
import { ScheduleSourcePanel } from "./schedule-planner-source-panel";
import { ScheduleValidationPanel } from "./schedule-planner-validation-panel";
import {
  conflictTypeLabel,
  sessionFormatLabel,
} from "./schedule-planner-workspace-helpers";
import { SchedulePublicationDigestPanel } from "./schedule-publication-digest-panel";
import { ScheduleReviewLinksPanel } from "./schedule-review-links-panel";
import { ScheduleScenariosPanel } from "./schedule-scenarios-panel";
import { useSchedulePlannerController } from "./use-schedule-planner-controller";

export {
  parseScheduleActionNotices,
  SCHEDULE_ACTION_INVALID_RESPONSE_MESSAGE,
} from "./schedule-planner-workspace-helpers";

export function SchedulePlannerWorkspace({
  workspace: loadedWorkspace,
  refreshFailed,
  onPlannerRead,
}: {
  onPlannerRead: (
    count: number,
    recentRecords: SchedulePlannerWorkspaceData["recentRecords"],
  ) => void;
  workspace: SchedulePlannerWorkspaceData;
  refreshFailed: boolean;
}) {
  const [draftOpen, setDraftOpen] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [breakOpen, setBreakOpen] = useState(false);
  const [breakNotice, setBreakNotice] = useState<{
    message: string;
    warning: boolean;
  } | null>(null);
  const inspectorToggleRef = useRef<HTMLButtonElement>(null);
  const publicationReturnFocusRef = useRef<HTMLElement | null>(null);
  const autoPlacementButton = useRef<HTMLButtonElement>(null);
  const autoPlacementReturnFocus = useRef<HTMLElement>(null);
  const plannerHeading = useRef<HTMLHeadingElement>(null);
  // Applying the last proposal can disable the opener in the same commit
  // that unmounts the dialog. Resolve focus from the updated controls.
  useLayoutEffect(() => {
    const button = autoPlacementButton.current;
    autoPlacementReturnFocus.current =
      button && !button.disabled ? button : plannerHeading.current;
  });
  const inspectorTitleRef = useRef<HTMLHeadingElement>(null);
  const inspectorFocusAfterToggle = useRef(false);
  useEffect(() => {
    setInspectorOpen(window.matchMedia("(min-width: 1440px)").matches);
  }, []);
  useEffect(() => {
    if (!inspectorFocusAfterToggle.current) return;
    inspectorFocusAfterToggle.current = false;
    const target = inspectorOpen
      ? inspectorTitleRef.current
      : inspectorToggleRef.current;
    target?.focus({ preventScroll: true });
  }, [inspectorOpen]);
  const {
    actionNotices,
    actionResult,
    allPlacementSlots,
    autoError,
    autoPlacementFetcher,
    autoPreview,
    autoResult,
    clearAutoError,
    clearAutoFeedback,
    conflictSeverityByEntryId,
    dismissAutoPreview,
    draggingSessionId,
    editLock,
    entriesBySlot,
    eventDays,
    fetcher,
    moveInStandardCalendar,
    navigation,
    onPlannerRefresh,
    place,
    placementAvailable,
    placementBusy,
    publishOpen,
    publishRefreshing,
    quickDurationMinutes,
    quickEntry,
    quickRoomId,
    quickSession,
    quickSessionId,
    quickStartsAt,
    requestPublish,
    resize,
    resourceInventory,
    revealConflictEntries,
    revealedEntryIds,
    roomScrollRef,
    scheduledSessionIds,
    unscheduledSessions,
    selectQuickSession,
    selectedDay,
    sensors,
    sessionById,
    sessionLabel,
    setDraggingSessionId,
    setPublishOpen,
    setQuickDurationMinutes,
    setQuickRoomId,
    setQuickStartsAt,
    setSelectedDay,
    setView,
    slotLabel,
    slots,
    submitQuickPlacement,
    trackGroups,
    unassign,
    undoAvailable,
    view,
    visibleSessions,
    workspace,
  } = useSchedulePlannerController(loadedWorkspace, refreshFailed);
  const { reportWarning, warningNotice } = useScheduleSaveWarnings();
  useEffect(() => {
    reportWarning(placementDeliveryWarning(fetcher.data));
  }, [fetcher.data, reportWarning]);
  const actionMessage =
    actionResult &&
    "message" in actionResult &&
    !placementDeliveryWarning(actionResult)
      ? actionResult.message
      : null;
  const undoForm =
    undoAvailable && placementAvailable && workspace.version ? (
      <fetcher.Form method="post">
        <input type="hidden" name="intent" value="undo" />
        <input
          type="hidden"
          name="scheduleVersionId"
          value={workspace.version.id}
        />
        <input
          type="hidden"
          name="scheduleRevision"
          value={undoAvailable.scheduleRevision}
        />
        <input type="hidden" name="undoToken" value={undoAvailable.token} />
        <Button size="small" type="submit" disabled={fetcher.state !== "idle"}>
          Undo
        </Button>
      </fetcher.Form>
    ) : null;
  // Active sensors listen on the document even when the board is inert.
  // Expire the drag so a retry cannot re-enable this particular drop.
  useLayoutEffect(() => {
    if (refreshFailed) setDraggingSessionId(null);
  }, [refreshFailed, setDraggingSessionId]);
  // Each full planner read has a new intent ID. A reconciled placement
  // keeps the old projection while the shell receives a newer count.
  const reportedRead = useRef<string>(null);
  useLayoutEffect(() => {
    if (refreshFailed || reportedRead.current === workspace.intentId) return;
    reportedRead.current = workspace.intentId;
    onPlannerRead(workspace.blockingConflictCount, workspace.recentRecords);
  }, [
    onPlannerRead,
    refreshFailed,
    workspace.intentId,
    workspace.recentRecords,
    workspace.blockingConflictCount,
  ]);
  function inspectSession(sessionId: string) {
    selectQuickSession(sessionId);
    setInspectorOpen(true);
  }
  function toggleInspector(open: boolean) {
    inspectorFocusAfterToggle.current = true;
    setInspectorOpen(open);
  }
  const unscheduledCount = workspace.sessions.length - scheduledSessionIds.size;
  const showAutoPlaceReadiness =
    placementAvailable && !workspace.autoPlacementReadiness.canPreview;

  return (
    <div className="schedule-page" inert={refreshFailed}>
      <div className="page-head schedule-page-head">
        <div>
          <h1 ref={plannerHeading} tabIndex={-1}>
            Schedule planner
          </h1>
          <p className="schedule-page-stats">
            {workspace.entries.length} placed · {unscheduledCount} to place ·{" "}
            {workspace.conflicts.length ? (
              <button
                type="button"
                className="schedule-page-stats-jump"
                onClick={() => {
                  const panel = document.getElementById("schedule-validation");
                  panel?.scrollIntoView({ block: "nearest" });
                  panel
                    ?.querySelector<HTMLElement>(".validation-item button")
                    ?.focus({ preventScroll: true });
                }}
              >
                {workspace.conflicts.length} conflict
                {workspace.conflicts.length === 1 ? "" : "s"}
              </button>
            ) : (
              "0 conflicts"
            )}
          </p>
        </div>
        <div className="page-actions schedule-page-actions">
          {workspace.event.programmePublishedAt ? (
            <ButtonLink
              variant="ghost"
              to={`/public/programme/${workspace.event.publicSlug}`}
              target="_blank"
              rel="noreferrer"
            >
              Open public programme <ExternalLink aria-hidden size={14} />
              <span className="sr-only">(opens in a new tab)</span>
            </ButtonLink>
          ) : null}
          <ButtonLink to="/admin/sessions/new">Add session</ButtonLink>
          <Button
            type="button"
            onClick={() => {
              setBreakNotice(null);
              setBreakOpen(true);
            }}
          >
            Create break
          </Button>
          {placementAvailable ? (
            <Button
              ref={autoPlacementButton}
              type="button"
              disabled={
                !workspace.autoPlacementReadiness.canPreview ||
                autoPlacementFetcher.state !== "idle"
              }
              title={
                workspace.autoPlacementReadiness.disabledReason ?? undefined
              }
              onClick={() => {
                clearAutoFeedback();
                autoPlacementFetcher.submit(
                  { intent: "auto-place-preview" },
                  { method: "post" },
                );
              }}
            >
              {autoPlacementFetcher.state === "idle"
                ? "Auto-place unscheduled sessions"
                : "Preparing auto-place preview…"}
            </Button>
          ) : null}
          {/* Beside the action that changes it. A full-width bar above the
              board used to repeat this version; the board now carries the
              read-only marker. */}
          {workspace.version ? (
            <span className="schedule-page-version">
              Version {workspace.version.versionNumber} ·{" "}
              {statusPresentation("version", workspace.version.status).label}
            </span>
          ) : editLock.reason ? (
            <span className="schedule-page-version">
              {editLock.reason.title}
            </span>
          ) : null}
          {placementAvailable ? (
            <Button
              variant="primary"
              type="button"
              disabled={publishRefreshing || placementBusy}
              onClick={(event) => {
                publicationReturnFocusRef.current = event.currentTarget;
                void requestPublish();
              }}
            >
              {publishRefreshing ? "Refreshing preview…" : "Publish schedule"}
            </Button>
          ) : workspace.version ? (
            <Button
              variant="primary"
              type="button"
              disabled={navigation.state !== "idle"}
              ref={autoPlacementButton}
              onClick={() => setDraftOpen(true)}
            >
              Edit next version
            </Button>
          ) : (
            <Form method="post">
              <input type="hidden" name="intent" value="create-draft" />
              <input type="hidden" name="intentId" value={workspace.intentId} />
              <Button
                type="submit"
                variant="primary"
                disabled={navigation.state !== "idle"}
              >
                Create schedule
              </Button>
            </Form>
          )}
        </div>
      </div>
      {breakNotice ? (
        <StatusNotice
          tone={breakNotice.warning ? "warning" : "success"}
          title={
            breakNotice.warning
              ? "Break created; follow-up needed"
              : "Break created"
          }
        >
          {breakNotice.message}
        </StatusNotice>
      ) : null}
      {workspace.createdSessionId ? (
        <div
          className={`validation-item schedule-notice ${workspace.createdSessionNeedsAttention ? "warn" : "ok"} mb`}
          role="status"
        >
          <strong>Direct session created</strong>
          <span>
            The new session is selected for placement and marked in the session
            source. Speaker participation must still be confirmed before
            publication.
          </span>
          {workspace.createdSessionNeedsAttention ? (
            <span>
              One or more invitation or webhook operations need attention.
              Review Speakers and Operations before publication.
            </span>
          ) : null}
        </div>
      ) : null}
      {autoError ? (
        <div className="validation-item schedule-notice error mb" role="alert">
          <strong>Auto-place blocked</strong>
          <span>{autoError}</span>
        </div>
      ) : null}
      {showAutoPlaceReadiness ? (
        <section
          className="schedule-readiness"
          aria-labelledby="auto-placement-readiness-heading"
          data-testid="auto-placement-readiness"
        >
          <strong id="auto-placement-readiness-heading">
            Auto-place unavailable
          </strong>
          <span>{workspace.autoPlacementReadiness.disabledReason}</span>
          {workspace.autoPlacementReadiness.blocked.length ? (
            <div className="stack">
              {workspace.autoPlacementReadiness.blocked.map((item) => (
                <span key={item.sessionId}>
                  {sessionById.get(item.sessionId)?.title ?? item.sessionId}:{" "}
                  {item.reason}
                </span>
              ))}
            </div>
          ) : null}
        </section>
      ) : null}
      {autoResult ? (
        <div
          className={`validation-item schedule-notice ${autoResult.warning || autoResult.unplacedCount || autoResult.excludedCount ? "warn" : "ok"} mb`}
          role="status"
        >
          <strong>
            Auto-place applied {autoResult.appliedCount} placement
            {autoResult.appliedCount === 1 ? "" : "s"}.
          </strong>
          <span>The draft schedule was refreshed and was not published.</span>
          {autoResult.warning ? <span>{autoResult.warning}</span> : null}
          {autoResult.excludedCount ? (
            <span>
              {autoResult.excludedCount} deselected proposal
              {autoResult.excludedCount === 1 ? " remains" : "s remain"}{" "}
              unscheduled.
            </span>
          ) : null}
          {autoResult.unplacedCount ? (
            <>
              <span>
                {autoResult.unplacedCount} session
                {autoResult.unplacedCount === 1 ? " remains" : "s remain"} in
                the source list.
              </span>
              {autoResult.unplaced.length ? (
                <div
                  className="stack"
                  data-testid="auto-placement-confirmed-unplaced"
                >
                  <strong>Unplaced reasons</strong>
                  {autoResult.unplaced.map((item) => (
                    <span key={item.sessionId}>
                      {sessionById.get(item.sessionId)?.title ?? item.sessionId}
                      : {item.reason}
                    </span>
                  ))}
                </div>
              ) : (
                <span>
                  Prepare a fresh preview to review the blocking reasons.
                </span>
              )}
            </>
          ) : null}
        </div>
      ) : null}
      {workspace.activeFilter ? (
        <div className="validation-item schedule-notice info mb" role="status">
          <strong>Filtered view</strong>
          <span>
            {visibleSessions.length} session
            {visibleSessions.length === 1 ? "" : "s"} match{" "}
            {workspace.activeFilter.replaceAll("_", " ")}.
          </span>
          <ButtonLink size="small" to="/admin/schedule">
            Clear filter
          </ButtonLink>
        </div>
      ) : null}
      {workspace.conflictUnavailable ? (
        <StatusNotice tone="warning" title="Linked conflict unavailable">
          The linked conflict is no longer listed for this schedule. Review the
          current conflicts below.
        </StatusNotice>
      ) : null}
      {workspace.sessionUnavailable ? (
        <StatusNotice tone="warning" title="Linked session unavailable">
          The linked session is no longer in this schedule.
          <ButtonLink size="small" to="/admin/schedule">
            Clear focus
          </ButtonLink>
        </StatusNotice>
      ) : null}
      {workspace.focusedSessionId ? (
        <div className="validation-item schedule-notice info mb" role="status">
          <strong>Focused session</strong>
          <span>
            {sessionById.get(workspace.focusedSessionId)?.title ??
              "Named session"}
          </span>
          <ButtonLink size="small" to="/admin/schedule">
            Clear focus
          </ButtonLink>
        </div>
      ) : null}
      {placementBusy ? (
        <div className="validation-item schedule-notice info mb" role="status">
          <span>Saving schedule change…</span>
        </div>
      ) : null}
      {warningNotice}
      {actionNotices.error ? (
        <div className="validation-item schedule-notice error mb" role="alert">
          <span>{actionNotices.error}</span>
        </div>
      ) : actionResult && "error" in actionResult ? (
        <div className="validation-item schedule-notice error mb" role="alert">
          <span>{actionResult.error}</span>
          {actionNotices.conflicts.map((conflict, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: Duplicate stateless conflict notices are valid and have no persisted identity.
            <span key={`${conflict.type}-${index}`}>
              <strong>{conflictTypeLabel(conflict.type)}:</strong>{" "}
              {conflict.message}
            </span>
          ))}
          {undoForm}
        </div>
      ) : actionMessage || actionNotices.warnings.length || undoForm ? (
        <div
          className={`validation-item schedule-notice ${actionNotices.warnings.length ? "warn" : "ok"} mb`}
          role="status"
        >
          {actionMessage ? <span>{actionMessage}</span> : null}
          {actionNotices.warnings.map((warning, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: Duplicate stateless warning notices are valid and have no persisted identity.
            <span key={`${warning.type}-${index}`}>
              <strong>{conflictTypeLabel(warning.type)}:</strong>{" "}
              {warning.message}
            </span>
          ))}
          {undoForm}
        </div>
      ) : null}
      <DndContext
        id="schedule-planner-dnd-instructions"
        sensors={placementBusy || refreshFailed ? [] : sensors}
        cancelDrop={() => refreshFailed || !draggingSessionId}
        accessibility={{
          screenReaderInstructions: {
            draggable:
              "Press space or enter to pick up this session. Use the arrow keys to move it between rooms and times, space or enter to place it, and escape to cancel.",
          },
          /* dnd-kit's defaults read the raw identifiers aloud, so a keyboard
             user heard "slot:room-301a:1747742400" rather than a room and a
             time. */
          announcements: {
            onDragStart: ({ active }) => `Picked up ${sessionLabel(active)}.`,
            onDragOver: ({ over }) =>
              over ? `Over ${slotLabel(over)}.` : "Not over a placement slot.",
            onDragEnd: ({ active, over }) =>
              over
                ? `Placed ${sessionLabel(active)} in ${slotLabel(over)}.`
                : `${sessionLabel(active)} was not placed.`,
            onDragCancel: ({ active }) =>
              `Cancelled. ${sessionLabel(active)} was not moved.`,
          },
        }}
        onDragStart={(event: DragStartEvent) =>
          setDraggingSessionId(
            String(event.active.data.current?.sessionId ?? ""),
          )
        }
        onDragCancel={() => setDraggingSessionId(null)}
        onDragEnd={(event) => {
          setDraggingSessionId(null);
          place(event);
        }}
      >
        <div
          className={`schedule-workspace${inspectorOpen ? " is-inspecting" : ""}`}
        >
          <ScheduleSourcePanel
            refreshFailed={refreshFailed}
            workspace={workspace}
            fetcher={fetcher}
            placementAvailable={placementAvailable}
            quickSessionId={quickSessionId}
            selectQuickSession={selectQuickSession}
            allPlacementSlots={allPlacementSlots}
            quickStartsAt={quickStartsAt}
            setQuickStartsAt={setQuickStartsAt}
            quickRoomId={quickRoomId}
            setQuickRoomId={setQuickRoomId}
            quickDurationMinutes={quickDurationMinutes}
            setQuickDurationMinutes={setQuickDurationMinutes}
            quickSession={quickSession}
            resourceInventory={resourceInventory}
            visibleSessions={visibleSessions}
            scheduledSessionIds={scheduledSessionIds}
            editLock={editLock}
            quickEntry={quickEntry}
            unassign={unassign}
            submitQuickPlacement={submitQuickPlacement}
          />
          <div className="schedule-stage">
            <ScheduleCanvasPanel
              workspace={workspace}
              fetcher={fetcher}
              view={view}
              setView={setView}
              selectedDay={selectedDay}
              eventDays={eventDays}
              setSelectedDay={setSelectedDay}
              placementAvailable={placementAvailable}
              editLock={editLock}
              placementBusy={placementBusy}
              moveInStandardCalendar={moveInStandardCalendar}
              resize={resize}
              selectQuickSession={inspectSession}
              trackGroups={trackGroups}
              sessionById={sessionById}
              roomScrollRef={roomScrollRef}
              slots={slots}
              entriesBySlot={entriesBySlot}
              conflictSeverityByEntryId={conflictSeverityByEntryId}
              revealedEntryIds={revealedEntryIds}
            />
            <ScheduleValidationPanel
              workspace={workspace}
              latestPlacementConflicts={actionNotices.conflicts}
              fetcher={fetcher}
              revealConflictEntries={revealConflictEntries}
            />
          </div>
          <button
            ref={inspectorToggleRef}
            type="button"
            className="schedule-inspector-toggle"
            hidden={inspectorOpen}
            aria-expanded={inspectorOpen}
            aria-controls="schedule-inspector"
            onClick={() => toggleInspector(true)}
            /* Rotated text in a 44px rail had to be read with a tilted head.
               An icon and a one-word label fit the rail horizontally; the
               full name and the selected session stay in the button name. */
            aria-label={`Notes and session content · ${editLock.reason ? "Read-only · " : ""}${quickSession ? quickSession.title : "Schedule notes"}`}
            title="Show notes and session content"
          >
            <PanelRightOpen aria-hidden size={16} />
            <span>Notes</span>
          </button>
          <aside
            id="schedule-inspector"
            className="schedule-inspector"
            hidden={!inspectorOpen}
            aria-labelledby="schedule-inspector-title"
            data-testid="schedule-inspector"
          >
            <div className="schedule-inspector-head">
              <div>
                <h2
                  id="schedule-inspector-title"
                  ref={inspectorTitleRef}
                  tabIndex={-1}
                >
                  Notes and session content
                </h2>
                {quickSession ? (
                  <p className="help">{quickSession.title}</p>
                ) : null}
              </div>
              {/* No read-only marker here. The page header status stays on
                  screen in this fixed-height layout, each editor below carries
                  its own caption, and the frozen fields now render inert — a
                  pill added another copy at the cost of wrapping the heading
                  and truncating the session name in a 320px column. */}
              {/* An icon: the head is 320px at its narrowest, and a spelled-out
                  label crowds the session name it sits beside. */}
              <IconButton
                className="schedule-inspector-hide"
                aria-expanded={inspectorOpen}
                aria-controls="schedule-inspector"
                aria-label="Hide panel"
                title="Hide panel"
                onClick={() => toggleInspector(false)}
              >
                <PanelRightClose aria-hidden size={16} />
              </IconButton>
            </div>
            <div className="schedule-inspector-body">
              {quickSession ? (
                <details className="pc-disclosure">
                  <summary>
                    <strong>Draft AI copy</strong>
                    <span className="help">Public description only</span>
                  </summary>
                  <SessionCopyAction
                    sessionId={quickSession.id}
                    key={`ai-copy-${quickSession.id}`}
                  />
                </details>
              ) : null}

              <ScheduleContentWorkflows
                inspectorOpen={inspectorOpen}
                refreshFailed={refreshFailed}
                key={JSON.stringify([
                  workspace.recoveryScope.eventId,
                  workspace.recoveryScope.personId,
                ])}
                workspace={workspace}
                onPlannerRefresh={onPlannerRefresh}
                session={quickSession ?? null}
                recoveryScope={workspace.recoveryScope}
                calendarPreview={
                  quickSession
                    ? (workspace.calendarPreviews[quickSession.id] ?? null)
                    : null
                }
              />
            </div>
          </aside>
        </div>
        {/* Rendered in a portal above both panes. Without it the dragged card
            is clipped the moment it leaves the source list, which has
            overflow:auto, on its way to a board with overflow:hidden. */}
        <DragOverlay dropAnimation={null}>
          {draggingSessionId ? (
            <div
              className={`session-card is-dragging ${sessionById.get(draggingSessionId)?.format ?? ""}`}
            >
              <span className="session-card-format">
                {sessionFormatLabel(
                  workspace.sessionFormats,
                  sessionById.get(draggingSessionId)?.format ?? "",
                )}
              </span>
              <strong>
                {sessionById.get(draggingSessionId)?.title ?? "Session"}
              </strong>
              <small>
                {sessionById.get(draggingSessionId)?.durationMinutes ?? 0} min
              </small>
            </div>
          ) : null}
        </DragOverlay>
      </DndContext>
      {breakOpen ? (
        <ScheduleBreakDialog
          resources={resourceInventory}
          onClose={() => setBreakOpen(false)}
          onCreated={(notice) => {
            setBreakNotice(notice);
            setBreakOpen(false);
          }}
        />
      ) : null}
      <ScheduleScenariosPanel
        workspace={workspace}
        autoPlacementFetcher={autoPlacementFetcher}
        clearAutoError={clearAutoError}
        autoError={autoError}
      />
      <SchedulePublicationDigestPanel
        publication={workspace.publicationDigest}
        timeZone={workspace.event.timezone}
      />
      <ScheduleReviewLinksPanel workspace={workspace} />
      {autoPreview ? (
        <AutoPlacementPreviewDialog
          preview={autoPreview}
          returnFocus={autoPlacementReturnFocus}
          applyDisabledReason={
            editLock.reason?.detail ??
            (autoPreview.scheduleVersionId !== workspace.version?.id ||
            autoPreview.scheduleRevision !== workspace.version.revision ||
            autoPreview.eventRevision !== workspace.event.revision ||
            autoPreview.policyRevision !== workspace.policyRevision ||
            !sameAutoPlacementSessionRevisions(
              autoPreview.sessionRevisions,
              unscheduledSessions.map(({ id: sessionId, revision }) => ({
                sessionId,
                revision,
              })),
            )
              ? "The schedule changed. Prepare a new auto-placement preview."
              : null)
          }
          workspace={workspace}
          sessionById={sessionById}
          fetcher={autoPlacementFetcher}
          dismiss={dismissAutoPreview}
          clearError={clearAutoError}
        />
      ) : null}
      {publishOpen && workspace.version && workspace.publicationPreview ? (
        <SchedulePublicationDialog
          workspace={{ ...workspace, version: workspace.version }}
          fetcher={fetcher}
          preview={workspace.publicationPreview}
          returnFocusRef={publicationReturnFocusRef}
          close={() => setPublishOpen(false)}
          revealConflictEntries={revealConflictEntries}
        />
      ) : null}
      {draftOpen && workspace.version ? (
        <ScheduleDraftDialog
          workspace={{ ...workspace, version: workspace.version }}
          close={() => setDraftOpen(false)}
        />
      ) : null}
    </div>
  );
}
