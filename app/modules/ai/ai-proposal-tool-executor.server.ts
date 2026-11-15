import {
  executeProposeEmailTemplateDraft,
  executeProposeReminderSend,
} from "./ai-communication-proposal-workflows.server";
import {
  executeProposeReviewerAssignment,
  executeProposeRubricUpdate,
} from "./ai-evaluation-proposal-workflows.server";
import {
  executeProposeFormDraft,
  executeProposeFormPublication,
} from "./ai-form-proposal-workflows.server";
import {
  executeProposeAcceleventsRun,
  executeProposeTask,
} from "./ai-operations-proposal-workflows.server";
import type { AiProposalExecutorContext } from "./ai-proposal-executor-foundation.server";
import {
  executeProposeSchedulePlacement,
  executeProposeSchedulePublication,
} from "./ai-schedule-proposal-workflows.server";
import { adminRoles } from "./ai-tool-contracts.server";
import {
  type AiToolExecution,
  AiToolPermissionError,
} from "./ai-tool-execution";

export { prepareReminderSendProposal } from "./ai-proposal-executor-foundation.server";

export function executeProposalTool(
  context: AiProposalExecutorContext,
  name: string,
  encodedArguments: string,
): Promise<AiToolExecution> {
  if (!adminRoles.has(context.viewer.role)) throw new AiToolPermissionError();
  switch (name) {
    case "propose_reminder_send":
      return executeProposeReminderSend(context, encodedArguments);
    case "propose_form_draft":
      return executeProposeFormDraft(context, encodedArguments);
    case "propose_rubric_update":
      return executeProposeRubricUpdate(context, encodedArguments);
    case "propose_reviewer_assignment":
      return executeProposeReviewerAssignment(context, encodedArguments);
    case "propose_email_template_draft":
      return executeProposeEmailTemplateDraft(context, encodedArguments);
    case "propose_schedule_placement":
      return executeProposeSchedulePlacement(context, encodedArguments);
    case "propose_form_publication":
      return executeProposeFormPublication(context, encodedArguments);
    case "propose_schedule_publication":
      return executeProposeSchedulePublication(context, encodedArguments);
    case "propose_accelevents_run":
      return executeProposeAcceleventsRun(context, encodedArguments);
    case "propose_task":
      return executeProposeTask(context, encodedArguments);
    default:
      throw new AiToolPermissionError(`Tool ${name} is not a proposal tool.`);
  }
}
