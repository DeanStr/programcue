import type { ContextArguments } from "~/lib/context-arguments";
import type { AirtableProviderBoundary } from "~/modules/airtable/airtable-provider-boundary.server";
import { addComment } from "./participant-task-comment-commands.server";
import {
  completeParticipant,
  undoCompletion,
} from "./participant-task-completion-commands.server";
import { attachCompletedFileEvidence } from "./participant-task-evidence-commands.server";
import {
  listParticipantTaskSnapshot,
  listParticipantTasks,
} from "./participant-task-queries.server";
import { assertFileEvidenceUploadAllowed } from "./participant-task-workflow-foundation.server";
import {
  administerTask,
  extendSpeakerDeadline,
  getAdminWorkspace,
} from "./task-administration-workflows.server";
import {
  createTaskContext,
  type TaskContext,
} from "./task-service-foundation.server";
import {
  assignTemplate,
  createSessionDetailsReviewTemplate,
  createTemplate,
} from "./task-template-workflows.server";
import {
  createTravelOnboardingTemplates,
  travelOnboardingTemplatesAreReady,
} from "./task-travel-onboarding-workflows.server";

export {
  fixedDateEndEpoch,
  type TaskCompletionMutationResult,
  TaskEvidenceAttachmentConflictError,
  TaskStateError,
  taskTemplateIdForCreationIntent,
  taskTemplateIdForIntent,
} from "./task-service-foundation.server";

/** Stable task-domain façade over independent template, participant and admin workflows. */
export class TaskService {
  private readonly context: TaskContext;

  constructor(
    env: CloudflareEnvironment,
    dependencies: { airtable?: AirtableProviderBoundary } = {},
  ) {
    this.context = createTaskContext(env, dependencies);
  }

  createTemplate(...args: ContextArguments<typeof createTemplate>) {
    return createTemplate(this.context, ...args);
  }

  createTravelOnboardingTemplates(
    ...args: ContextArguments<typeof createTravelOnboardingTemplates>
  ) {
    return createTravelOnboardingTemplates(this.context, ...args);
  }

  createSessionDetailsReviewTemplate(
    ...args: ContextArguments<typeof createSessionDetailsReviewTemplate>
  ) {
    return createSessionDetailsReviewTemplate(this.context, ...args);
  }

  assignTemplate(...args: ContextArguments<typeof assignTemplate>) {
    return assignTemplate(this.context, ...args);
  }

  listParticipantTasks(...args: ContextArguments<typeof listParticipantTasks>) {
    return listParticipantTasks(this.context, ...args);
  }

  listParticipantTaskSnapshot(
    ...args: ContextArguments<typeof listParticipantTaskSnapshot>
  ) {
    return listParticipantTaskSnapshot(this.context, ...args);
  }

  assertFileEvidenceUploadAllowed(
    ...args: ContextArguments<typeof assertFileEvidenceUploadAllowed>
  ) {
    return assertFileEvidenceUploadAllowed(this.context, ...args);
  }

  completeParticipant(...args: ContextArguments<typeof completeParticipant>) {
    return completeParticipant(this.context, ...args);
  }

  undoCompletion(...args: ContextArguments<typeof undoCompletion>) {
    return undoCompletion(this.context, ...args);
  }

  attachCompletedFileEvidence(
    ...args: ContextArguments<typeof attachCompletedFileEvidence>
  ) {
    return attachCompletedFileEvidence(this.context, ...args);
  }

  addComment(...args: ContextArguments<typeof addComment>) {
    return addComment(this.context, ...args);
  }

  async getAdminWorkspace(...args: ContextArguments<typeof getAdminWorkspace>) {
    const workspace = await getAdminWorkspace(this.context, ...args);
    return {
      ...workspace,
      travelOnboardingReady: travelOnboardingTemplatesAreReady(
        workspace.templates,
      ),
    };
  }

  administerTask(...args: ContextArguments<typeof administerTask>) {
    return administerTask(this.context, ...args);
  }

  extendSpeakerDeadline(
    ...args: ContextArguments<typeof extendSpeakerDeadline>
  ) {
    return extendSpeakerDeadline(this.context, ...args);
  }
}
