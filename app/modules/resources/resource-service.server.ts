import type { ContextArguments } from "~/lib/context-arguments";
import type { Viewer } from "~/platform/auth/authorize.server";
import { ResourceAttachmentAuthoringService } from "./resource-attachment-authoring-service.server";
import { getAdminWorkspace, save } from "./resource-authoring-service.server";
import {
  acknowledge,
  getParticipantWorkspace,
} from "./resource-participant-service.server";
import { ResourcePublicationService } from "./resource-publication-service.server";
import {
  createResourceContext,
  type ResourceContext,
} from "./resource-service-base.server";

export {
  materializePublishedConfirmedSpeakerAcknowledgements,
  materializePublishedResourceAcknowledgementsForClaimedSpeaker,
  materializePublishedResourceAcknowledgementsForSession,
  ResourceAudienceError,
  ResourceInvariantError,
  ResourceRevisionConflictError,
  ResourceSlugConflictError,
  ResourceTaskDependencyError,
} from "./resource-service-shared";

/** Stable facade over resource authoring/publication and participant reading. */
export class ResourceService {
  private readonly context: ResourceContext;
  private readonly publication: ResourcePublicationService;
  private readonly attachments: ResourceAttachmentAuthoringService;

  constructor(env: CloudflareEnvironment) {
    this.context = createResourceContext(env);
    this.publication = new ResourcePublicationService(this.context);
    this.attachments = new ResourceAttachmentAuthoringService(this.context);
  }

  getAdminWorkspace(...args: ContextArguments<typeof getAdminWorkspace>) {
    return getAdminWorkspace(this.context, ...args);
  }

  save(...args: ContextArguments<typeof save>) {
    return save(this.context, ...args);
  }

  publish(
    viewer: Viewer,
    pageId: string,
    revision: number,
    command?: { operationId: string; auditId: string },
  ) {
    return this.publication.publish(viewer, pageId, revision, command);
  }

  attachToDraft(
    viewer: Viewer,
    pageId: string,
    versionId: string,
    revision: number,
    assetId: string,
    fileVersionId: string,
  ) {
    return this.attachments.attachToDraft(
      viewer,
      pageId,
      versionId,
      revision,
      assetId,
      fileVersionId,
    );
  }

  getParticipantWorkspace(
    ...args: ContextArguments<typeof getParticipantWorkspace>
  ) {
    return getParticipantWorkspace(this.context, ...args);
  }

  acknowledge(...args: ContextArguments<typeof acknowledge>) {
    return acknowledge(this.context, ...args);
  }
}
