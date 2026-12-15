import {
  ReviewWorkbenchModelContext,
  type ReviewWorkbenchWorkspaceProps,
  useReviewWorkbenchModel,
  useReviewWorkbenchState,
} from "~/components/review-workbench-model";
import { ReviewerShell } from "~/components/reviewer-shell";
import {
  ReviewAbstentionDialog,
  ReviewActionNotice,
  ReviewConflictDialog,
  ReviewDraftConflictNotice,
  ReviewDraftRecoveryNotice,
  ReviewShortcutSheet,
  ReviewSubmitDialog,
  ReviewWorkbenchHeader,
} from "./review-workbench-dialogs";
import { ReviewDiscussionPanel } from "./review-workbench-discussion-panel";
import { ReviewWorkspaceState } from "./review-workbench-score-panel";

export {
  reviewCanAdoptServerPayload,
  reviewSaveCoversCurrentEdits,
} from "~/components/review-workbench-model";

function ReviewWorkbenchPage() {
  const { viewer, eventName, workspace, deferDocumentExit } =
    useReviewWorkbenchModel();
  const hasSelectedReview = Boolean(workspace.selected && workspace.submission);
  return (
    <ReviewerShell
      viewer={viewer}
      eventName={eventName}
      deferDocumentExit={deferDocumentExit}
    >
      <div className="review-workbench-viewport">
        <ReviewWorkbenchHeader />
        <ReviewDraftRecoveryNotice />
        <ReviewActionNotice />
        <ReviewWorkspaceState />
      </div>
      {hasSelectedReview ? <ReviewDiscussionPanel /> : null}
      <ReviewShortcutSheet />
      <ReviewSubmitDialog />
      <ReviewDraftConflictNotice />
      <ReviewConflictDialog />
      <ReviewAbstentionDialog />
    </ReviewerShell>
  );
}

export function ReviewWorkbenchWorkspace(props: ReviewWorkbenchWorkspaceProps) {
  const model = useReviewWorkbenchState(props);
  return (
    <ReviewWorkbenchModelContext.Provider value={model}>
      <ReviewWorkbenchPage />
    </ReviewWorkbenchModelContext.Provider>
  );
}
