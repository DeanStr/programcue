import type { ContextArguments } from "~/lib/context-arguments";
import type { AirtableProviderBoundary } from "~/modules/airtable/airtable-provider-boundary.server";
import {
  inviteAcceptedCoSpeaker,
  recoverAcceptedCoSpeakerInvitation,
} from "./submission-accepted-co-speaker-workflows.server";
import {
  getAdminSubmission,
  getAdminSubmissionQueueContext,
  listAdminSubmissionPage,
  listAdminSubmissions,
} from "./submission-administration-queries.server";
import {
  authorizeApplicantMultipartUpload,
  authorizeApplicantProfileImport,
  createDraft,
  discardDraft,
  getApplicantPortal,
  saveDraft,
  startAnonymousDraft,
  submitDraft,
  submitDraftForParticipantApi,
  withdrawSubmission,
  withdrawSubmissionForParticipantApi,
} from "./submission-applicant-workflows.server";
import {
  claimCoSpeaker,
  claimCoSpeakerToken,
  getCoSpeakerClaim,
  resendCoSpeakerInvitation,
  updateClaimedCoSpeakerProfile,
  updateClaimedSpeakerProfile,
} from "./submission-co-speaker-workflows.server";
import {
  createDirectSession,
  createDirectSessionForApi,
} from "./submission-direct-session-commands.server";
import { synchronizeSubmissionFormEventChoices } from "./submission-form-choice-synchronization";
import { submissionFormWorkspaceToInput } from "./submission-form-choice-synchronization.server";
import {
  defaultFormInput,
  getAdminWorkspace,
  getDefaultFormInput,
  getFormEventTimezone,
  getLatestPublishedFormSlug,
  listAdminForms,
  listRoutingTeams,
  listRoutingTracks,
  publishForm,
  saveForm,
} from "./submission-form-workflows.server";
import { createManualApplication } from "./submission-manual-application-commands.server";
import {
  createSubmissionContext,
  getApplicantAccessForm,
  getApplicationEventScope,
  getConfiguredSessionFormats,
  getDraftDiscardAccessForm,
  getPublicForm,
  requireClaimedCoSpeakerContext,
  type SubmissionContext,
} from "./submission-service-foundation.server";
import { reviseSubmitted } from "./submission-submitted-revision-workflows.server";

export {
  PublicFormUnavailableError,
  type SubmissionApiActor,
} from "./submission-service-foundation.server";

/** Stable submission façade over context-first workflow functions. */
export class SubmissionService {
  static workspaceToInput = submissionFormWorkspaceToInput;
  static synchronizeFormEventChoices = synchronizeSubmissionFormEventChoices;

  private readonly context: SubmissionContext;
  readonly repository: SubmissionContext["repository"];
  readonly applicants: SubmissionContext["applicants"];

  constructor(
    env: CloudflareEnvironment,
    dependencies: { airtable?: AirtableProviderBoundary } = {},
  ) {
    this.context = createSubmissionContext(env, dependencies);
    this.repository = this.context.repository;
    this.applicants = this.context.applicants;
  }

  getApplicationEventScope(
    ...args: ContextArguments<typeof getApplicationEventScope>
  ) {
    return getApplicationEventScope(this.context, ...args);
  }
  getConfiguredSessionFormats(
    ...args: ContextArguments<typeof getConfiguredSessionFormats>
  ) {
    return getConfiguredSessionFormats(this.context, ...args);
  }
  getPublicForm(...args: ContextArguments<typeof getPublicForm>) {
    return getPublicForm(this.context, ...args);
  }
  getApplicantAccessForm(
    ...args: ContextArguments<typeof getApplicantAccessForm>
  ) {
    return getApplicantAccessForm(this.context, ...args);
  }
  getDraftDiscardAccessForm(
    ...args: ContextArguments<typeof getDraftDiscardAccessForm>
  ) {
    return getDraftDiscardAccessForm(this.context, ...args);
  }
  requireClaimedCoSpeakerContext(
    ...args: ContextArguments<typeof requireClaimedCoSpeakerContext>
  ) {
    return requireClaimedCoSpeakerContext(this.context, ...args);
  }

  getAdminWorkspace(...args: ContextArguments<typeof getAdminWorkspace>) {
    return getAdminWorkspace(this.context, ...args);
  }
  listAdminForms(...args: ContextArguments<typeof listAdminForms>) {
    return listAdminForms(this.context, ...args);
  }
  getLatestPublishedFormSlug(
    ...args: ContextArguments<typeof getLatestPublishedFormSlug>
  ) {
    return getLatestPublishedFormSlug(this.context, ...args);
  }
  defaultFormInput(...args: Parameters<typeof defaultFormInput>) {
    return defaultFormInput(...args);
  }
  getFormEventTimezone(...args: ContextArguments<typeof getFormEventTimezone>) {
    return getFormEventTimezone(this.context, ...args);
  }

  getDefaultFormInput(...args: ContextArguments<typeof getDefaultFormInput>) {
    return getDefaultFormInput(this.context, ...args);
  }
  saveForm(...args: ContextArguments<typeof saveForm>) {
    return saveForm(this.context, ...args);
  }
  publishForm(...args: ContextArguments<typeof publishForm>) {
    return publishForm(this.context, ...args);
  }
  listRoutingTeams(...args: ContextArguments<typeof listRoutingTeams>) {
    return listRoutingTeams(this.context, ...args);
  }
  listRoutingTracks(...args: ContextArguments<typeof listRoutingTracks>) {
    return listRoutingTracks(this.context, ...args);
  }

  inviteAcceptedCoSpeaker(
    ...args: ContextArguments<typeof inviteAcceptedCoSpeaker>
  ) {
    return inviteAcceptedCoSpeaker(this.context, ...args);
  }
  recoverAcceptedCoSpeakerInvitation(
    ...args: ContextArguments<typeof recoverAcceptedCoSpeakerInvitation>
  ) {
    return recoverAcceptedCoSpeakerInvitation(this.context, ...args);
  }
  updateClaimedSpeakerProfile(
    ...args: ContextArguments<typeof updateClaimedSpeakerProfile>
  ) {
    return updateClaimedSpeakerProfile(this.context, ...args);
  }
  updateClaimedCoSpeakerProfile(
    ...args: ContextArguments<typeof updateClaimedCoSpeakerProfile>
  ) {
    return updateClaimedCoSpeakerProfile(this.context, ...args);
  }
  claimCoSpeaker(...args: ContextArguments<typeof claimCoSpeaker>) {
    return claimCoSpeaker(this.context, ...args);
  }
  getCoSpeakerClaim(...args: ContextArguments<typeof getCoSpeakerClaim>) {
    return getCoSpeakerClaim(this.context, ...args);
  }
  claimCoSpeakerToken(...args: ContextArguments<typeof claimCoSpeakerToken>) {
    return claimCoSpeakerToken(this.context, ...args);
  }
  resendCoSpeakerInvitation(
    ...args: ContextArguments<typeof resendCoSpeakerInvitation>
  ) {
    return resendCoSpeakerInvitation(this.context, ...args);
  }

  authorizeApplicantProfileImport(
    ...args: ContextArguments<typeof authorizeApplicantProfileImport>
  ) {
    return authorizeApplicantProfileImport(this.context, ...args);
  }
  authorizeApplicantMultipartUpload(
    ...args: ContextArguments<typeof authorizeApplicantMultipartUpload>
  ) {
    return authorizeApplicantMultipartUpload(this.context, ...args);
  }
  getApplicantPortal(...args: ContextArguments<typeof getApplicantPortal>) {
    return getApplicantPortal(this.context, ...args);
  }
  createDraft(...args: ContextArguments<typeof createDraft>) {
    return createDraft(this.context, ...args);
  }
  startAnonymousDraft(...args: ContextArguments<typeof startAnonymousDraft>) {
    return startAnonymousDraft(this.context, ...args);
  }
  saveDraft(...args: ContextArguments<typeof saveDraft>) {
    return saveDraft(this.context, ...args);
  }
  discardDraft(...args: ContextArguments<typeof discardDraft>) {
    return discardDraft(this.context, ...args);
  }
  submitDraft(...args: ContextArguments<typeof submitDraft>) {
    return submitDraft(this.context, ...args);
  }
  submitDraftForParticipantApi(
    ...args: ContextArguments<typeof submitDraftForParticipantApi>
  ) {
    return submitDraftForParticipantApi(this.context, ...args);
  }
  reviseSubmitted(...args: ContextArguments<typeof reviseSubmitted>) {
    return reviseSubmitted(this.context, ...args);
  }
  withdrawSubmission(...args: ContextArguments<typeof withdrawSubmission>) {
    return withdrawSubmission(this.context, ...args);
  }
  withdrawSubmissionForParticipantApi(
    ...args: ContextArguments<typeof withdrawSubmissionForParticipantApi>
  ) {
    return withdrawSubmissionForParticipantApi(this.context, ...args);
  }

  listAdminSubmissions(...args: ContextArguments<typeof listAdminSubmissions>) {
    return listAdminSubmissions(this.context, ...args);
  }
  listAdminSubmissionPage(
    ...args: ContextArguments<typeof listAdminSubmissionPage>
  ) {
    return listAdminSubmissionPage(this.context, ...args);
  }
  getAdminSubmissionQueueContext(
    ...args: ContextArguments<typeof getAdminSubmissionQueueContext>
  ) {
    return getAdminSubmissionQueueContext(this.context, ...args);
  }
  getAdminSubmission(...args: ContextArguments<typeof getAdminSubmission>) {
    return getAdminSubmission(this.context, ...args);
  }
  createDirectSession(...args: ContextArguments<typeof createDirectSession>) {
    return createDirectSession(this.context, ...args);
  }
  createDirectSessionForApi(
    ...args: ContextArguments<typeof createDirectSessionForApi>
  ) {
    return createDirectSessionForApi(this.context, ...args);
  }
  createManualApplication(
    ...args: ContextArguments<typeof createManualApplication>
  ) {
    return createManualApplication(this.context, ...args);
  }
}
