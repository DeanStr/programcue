import { z } from "zod";

import type { Viewer } from "~/platform/auth/authorize.server";
import {
  type ApiAdministrationCommandContext,
  createApiAdministrationCommandContext,
  type Family,
} from "./api-administration-command-foundation.server";
import {
  executeDecisions,
  executeResources,
  executeSessions,
  executeTaskAssignments,
  executeTaskTemplates,
} from "./api-administration-domain-commands.server";
import {
  executeIntegrationConnections,
  executeIntegrationMappings,
  executeWebhookEndpoints,
} from "./api-administration-integration-commands.server";
import {
  executeForms,
  executeMemberships,
  executePeople,
} from "./api-administration-people-commands.server";
import {
  apiAdministrationCommandSchema,
  apiAdministrationFamilySchema,
} from "./api-command-contract";

const identifierSchema = z.string().trim().min(1).max(300);

export class ApiAdministrationCommandService {
  private readonly context: ApiAdministrationCommandContext;

  constructor(env: CloudflareEnvironment) {
    this.context = createApiAdministrationCommandContext(env);
  }

  async execute(
    viewer: Viewer,
    rawFamily: string | undefined,
    rawItemId: string | undefined,
    rawCommand: string | undefined,
    rawInput: unknown,
    idempotencyKey: string,
  ) {
    const family = apiAdministrationFamilySchema.parse(rawFamily);
    const command = apiAdministrationCommandSchema.parse(rawCommand);
    const itemId = identifierSchema.parse(rawItemId);
    const handlers = {
      forms: executeForms,
      people: executePeople,
      memberships: executeMemberships,
      sessions: executeSessions,
      decisions: executeDecisions,
      "task-templates": executeTaskTemplates,
      "task-assignments": executeTaskAssignments,
      resources: executeResources,
      "integration-connections": executeIntegrationConnections,
      "integration-mappings": executeIntegrationMappings,
      "webhook-endpoints": executeWebhookEndpoints,
    } satisfies Record<Family, typeof executeForms>;
    return handlers[family](
      this.context,
      viewer,
      family,
      itemId,
      command,
      rawInput,
      idempotencyKey,
    );
  }
}
