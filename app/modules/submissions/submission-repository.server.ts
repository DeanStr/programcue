import type { ContextArguments } from "~/lib/context-arguments";
import {
  getAdminSubmission,
  listAdminSubmissionPage,
  listAdminSubmissions,
} from "./submission-admin-repository.server";
import {
  createDraft,
  findDraftCreationReplay,
  getApplicantDraftForm,
  getApplicantDrafts,
  reviseSubmitted,
  saveDraft,
  submitDraft,
  withdrawSubmission,
} from "./submission-applicant-repository.server";
import {
  claimCoSpeaker,
  getCoSpeakerInvitations,
} from "./submission-co-speaker-repository.server";
import {
  beginDraftDiscard,
  completeDraftDiscard,
  findDraftDiscardReplay,
  getDraftFileAssets,
} from "./submission-draft-discard-repository.server";
import {
  createForm,
  getAdminWorkspace,
  getCoSpeakerClaimForm,
  getDraftDiscardApplicationForm,
  getPublicForm,
  getSubmittedApplicationForm,
  publishForm,
  saveForm,
} from "./submission-form-repository.server";
import { closeDateFromEpoch } from "./submission-repository-shared";

export type {
  AdminSubmission,
  Applicant,
  ApplicantDraft,
  CoSpeakerInvitation,
  FormSummary,
  FormVersion,
  FormWorkspace,
  ParticipantApplicantDraft,
  SubmittedRevisionCommand,
  SubmittedRevisionCommit,
} from "./submission-repository-shared";
export {
  SubmissionDraftSavedError,
  SubmissionRevisionConflictError,
  SubmissionStateError,
} from "./submission-repository-shared";

/**
 * Stable repository facade used by routes and services. The repository
 * modules keep form administration, applicant drafts, draft discard and
 * administrator read models independently navigable.
 */
export class D1SubmissionRepository {
  static closeDateFromEpoch = closeDateFromEpoch;

  constructor(private readonly env: CloudflareEnvironment) {}

  getAdminWorkspace(...args: ContextArguments<typeof getAdminWorkspace>) {
    return getAdminWorkspace(this.env, ...args);
  }

  createForm(...args: ContextArguments<typeof createForm>) {
    return createForm(this.env, ...args);
  }

  saveForm(...args: ContextArguments<typeof saveForm>) {
    return saveForm(this.env, ...args);
  }

  publishForm(...args: ContextArguments<typeof publishForm>) {
    return publishForm(this.env, ...args);
  }

  getPublicForm(...args: ContextArguments<typeof getPublicForm>) {
    return getPublicForm(this.env, ...args);
  }

  getSubmittedApplicationForm(
    ...args: ContextArguments<typeof getSubmittedApplicationForm>
  ) {
    return getSubmittedApplicationForm(this.env, ...args);
  }

  getDraftDiscardApplicationForm(
    ...args: ContextArguments<typeof getDraftDiscardApplicationForm>
  ) {
    return getDraftDiscardApplicationForm(this.env, ...args);
  }

  getCoSpeakerClaimForm(
    ...args: ContextArguments<typeof getCoSpeakerClaimForm>
  ) {
    return getCoSpeakerClaimForm(this.env, ...args);
  }

  getApplicantDrafts(...args: ContextArguments<typeof getApplicantDrafts>) {
    return getApplicantDrafts(this.env, ...args);
  }

  getCoSpeakerInvitations(
    ...args: ContextArguments<typeof getCoSpeakerInvitations>
  ) {
    return getCoSpeakerInvitations(this.env, ...args);
  }

  claimCoSpeaker(...args: ContextArguments<typeof claimCoSpeaker>) {
    return claimCoSpeaker(this.env, ...args);
  }

  getApplicantDraftForm(
    ...args: ContextArguments<typeof getApplicantDraftForm>
  ) {
    return getApplicantDraftForm(this.env, ...args);
  }

  findDraftCreationReplay(
    ...args: ContextArguments<typeof findDraftCreationReplay>
  ) {
    return findDraftCreationReplay(this.env, ...args);
  }

  createDraft(...args: ContextArguments<typeof createDraft>) {
    return createDraft(this.env, ...args);
  }

  saveDraft(...args: ContextArguments<typeof saveDraft>) {
    return saveDraft(this.env, ...args);
  }

  beginDraftDiscard(...args: ContextArguments<typeof beginDraftDiscard>) {
    return beginDraftDiscard(this.env, ...args);
  }

  findDraftDiscardReplay(
    ...args: ContextArguments<typeof findDraftDiscardReplay>
  ) {
    return findDraftDiscardReplay(this.env, ...args);
  }

  getDraftFileAssets(...args: ContextArguments<typeof getDraftFileAssets>) {
    return getDraftFileAssets(this.env, ...args);
  }

  completeDraftDiscard(...args: ContextArguments<typeof completeDraftDiscard>) {
    return completeDraftDiscard(this.env, ...args);
  }

  withdrawSubmission(...args: ContextArguments<typeof withdrawSubmission>) {
    return withdrawSubmission(this.env, ...args);
  }

  submitDraft(...args: ContextArguments<typeof submitDraft>) {
    return submitDraft(this.env, ...args);
  }

  reviseSubmitted(...args: ContextArguments<typeof reviseSubmitted>) {
    return reviseSubmitted(this.env, ...args);
  }

  listAdminSubmissions(...args: ContextArguments<typeof listAdminSubmissions>) {
    return listAdminSubmissions(this.env, ...args);
  }

  listAdminSubmissionPage(
    ...args: ContextArguments<typeof listAdminSubmissionPage>
  ) {
    return listAdminSubmissionPage(this.env, ...args);
  }

  getAdminSubmission(...args: ContextArguments<typeof getAdminSubmission>) {
    return getAdminSubmission(this.env, ...args);
  }
}
