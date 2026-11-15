import type { ContextArguments } from "~/lib/context-arguments";
import type { AirtableProviderBoundary } from "~/modules/airtable/airtable-provider-boundary.server";
import type { Viewer } from "~/platform/auth/authorize.server";
import { resendAcceptedSpeakerInvitation } from "./accepted-speaker-invitation.server";
import {
  changeCommitteeChairAccess,
  inviteEvaluationMember,
} from "./evaluation-access-workflows.server";
import {
  assign,
  undoAssignments,
} from "./evaluation-assignment-workflows.server";
import {
  changeRoundReviewerPool,
  changeTeamMember,
  saveTeam,
} from "./evaluation-configuration-workflows.server";
import { declareConflict } from "./evaluation-conflict-declaration-workflow.server";
import { EvaluationDecisionService } from "./evaluation-decision-service.server";
import {
  addDiscussionMessage,
  listDiscussion,
} from "./evaluation-discussion-workflows.server";
import { savePlan } from "./evaluation-plan-save-workflow.server";
import { getAdminWorkspace } from "./evaluation-plan-workspace-workflow.server";
import { abstain } from "./evaluation-review-abstention-workflow.server";
import { startReviewCycle } from "./evaluation-review-cycle-start-workflow.server";
import { saveReview } from "./evaluation-review-save-workflow.server";
import { prepareReviewerReminder } from "./evaluation-reviewer-reminder-workflow.server";
import { moderate, reopenReview } from "./evaluation-reviewer-workflows.server";
import {
  downloadReviewerAttachment,
  getReviewerWorkbench,
  getReviewerWorkspace,
} from "./evaluation-reviewer-workspace-workflows.server";
import { addNextRound } from "./evaluation-round-add-workflow.server";
import { advanceRound } from "./evaluation-round-advance-workflow.server";
import { deleteDraftRound } from "./evaluation-round-delete-workflow.server";
import { updateDraftRound } from "./evaluation-round-update-workflow.server";
import {
  createEvaluationContext,
  type EvaluationApiCommand,
  type EvaluationContext,
  projectCommand,
} from "./evaluation-service-foundation.server";

export {
  EvaluationDecisionAuthorityError,
  EvaluationDecisionFinalError,
  EvaluationDemoActivationError,
  EvaluationInvitationDeliveryError,
  EvaluationRevisionConflictError,
  EvaluationStateError,
  EvaluationValidationError,
} from "./evaluation-errors";
export {
  type EvaluationAdminActor,
  type EvaluationAdvancementExecutionResult,
  type EvaluationAdvancementResult,
  type EvaluationApiActor,
  type EvaluationApiCommand,
  type EvaluationAssignmentResult,
  type EvaluationReviewCycleResult,
  type EvaluationRoundReviewerResult,
  sessionReviewSnapshotSchema,
} from "./evaluation-service-foundation.server";

function decide(
  context: EvaluationContext,
  viewer: Viewer,
  input: unknown,
  command?: EvaluationApiCommand & { commandId: string },
) {
  return projectCommand(
    context,
    viewer,
    "evaluation.decision.save",
    input,
    command,
    () =>
      new EvaluationDecisionService(context.env).decide(
        viewer,
        input,
        command?.commandId,
      ),
  );
}

function reopen(context: EvaluationContext, viewer: Viewer, input: unknown) {
  return projectCommand(
    context,
    viewer,
    "evaluation.decision.reopen",
    input,
    undefined,
    () => new EvaluationDecisionService(context.env).reopen(viewer, input),
  );
}

/** Stable evaluation façade composed from independent use-case services. */
export class EvaluationService {
  private readonly context: EvaluationContext;

  constructor(
    env: CloudflareEnvironment,
    dependencies: { airtable?: AirtableProviderBoundary } = {},
  ) {
    this.context = createEvaluationContext(env, dependencies);
  }

  getAdminWorkspace(...args: ContextArguments<typeof getAdminWorkspace>) {
    return getAdminWorkspace(this.context, ...args);
  }
  prepareReviewerReminder(
    ...args: ContextArguments<typeof prepareReviewerReminder>
  ) {
    return prepareReviewerReminder(this.context, ...args);
  }
  startReviewCycle(...args: ContextArguments<typeof startReviewCycle>) {
    return startReviewCycle(this.context, ...args);
  }
  savePlan(...args: ContextArguments<typeof savePlan>) {
    return savePlan(this.context, ...args);
  }
  inviteEvaluationMember(
    ...args: ContextArguments<typeof inviteEvaluationMember>
  ) {
    return inviteEvaluationMember(this.context, ...args);
  }
  changeCommitteeChairAccess(
    ...args: ContextArguments<typeof changeCommitteeChairAccess>
  ) {
    return changeCommitteeChairAccess(this.context, ...args);
  }
  saveTeam(...args: ContextArguments<typeof saveTeam>) {
    return saveTeam(this.context, ...args);
  }
  changeTeamMember(...args: ContextArguments<typeof changeTeamMember>) {
    return changeTeamMember(this.context, ...args);
  }
  changeRoundReviewerPool(
    ...args: ContextArguments<typeof changeRoundReviewerPool>
  ) {
    return changeRoundReviewerPool(this.context, ...args);
  }
  addNextRound(...args: ContextArguments<typeof addNextRound>) {
    return addNextRound(this.context, ...args);
  }
  updateDraftRound(...args: ContextArguments<typeof updateDraftRound>) {
    return updateDraftRound(this.context, ...args);
  }
  deleteDraftRound(...args: ContextArguments<typeof deleteDraftRound>) {
    return deleteDraftRound(this.context, ...args);
  }
  advanceRound(...args: ContextArguments<typeof advanceRound>) {
    return advanceRound(this.context, ...args);
  }
  assign(...args: ContextArguments<typeof assign>) {
    return assign(this.context, ...args);
  }
  undoAssignments(...args: ContextArguments<typeof undoAssignments>) {
    return undoAssignments(this.context, ...args);
  }
  getReviewerWorkspace(...args: ContextArguments<typeof getReviewerWorkspace>) {
    return getReviewerWorkspace(this.context, ...args);
  }
  getReviewerWorkbench(...args: ContextArguments<typeof getReviewerWorkbench>) {
    return getReviewerWorkbench(this.context, ...args);
  }
  downloadReviewerAttachment(
    ...args: ContextArguments<typeof downloadReviewerAttachment>
  ) {
    return downloadReviewerAttachment(this.context, ...args);
  }
  saveReview(...args: ContextArguments<typeof saveReview>) {
    return saveReview(this.context, ...args);
  }
  declareConflict(...args: ContextArguments<typeof declareConflict>) {
    return declareConflict(this.context, ...args);
  }

  abstain(...args: ContextArguments<typeof abstain>) {
    return abstain(this.context, ...args);
  }
  moderate(...args: ContextArguments<typeof moderate>) {
    return moderate(this.context, ...args);
  }
  reopenReview(...args: ContextArguments<typeof reopenReview>) {
    return reopenReview(this.context, ...args);
  }
  decide(...args: ContextArguments<typeof decide>) {
    return decide(this.context, ...args);
  }
  reopenDecision(...args: ContextArguments<typeof reopen>) {
    return reopen(this.context, ...args);
  }
  listDiscussion(...args: ContextArguments<typeof listDiscussion>) {
    return listDiscussion(this.context, ...args);
  }
  addDiscussionMessage(...args: ContextArguments<typeof addDiscussionMessage>) {
    return addDiscussionMessage(this.context, ...args);
  }
  resendAcceptedSpeakerInvitation(viewer: Viewer, input: unknown) {
    return resendAcceptedSpeakerInvitation({
      env: this.context.env,
      viewer,
      value: input,
    });
  }
}
