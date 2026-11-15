import type { ContextArguments } from "~/lib/context-arguments";
import {
  configureAccelevents,
  disconnect,
  getWorkspace,
} from "./integration-connection-workflows.server";
import { previewExport, startRun } from "./integration-export-workflows.server";
import {
  deleteMapping,
  saveMapping,
} from "./integration-mapping-workflows.server";
import {
  createIntegrationServiceContext,
  type IntegrationServiceContext,
  type IntegrationServiceDependencies,
} from "./integration-service-foundation.server";

export {
  configureIntegrationConnectionSchema,
  type IntegrationApiActor,
  type IntegrationPlanChange,
  type IntegrationPlanItem,
  IntegrationStateError,
  integrationMappingInputSchema,
  integrationRunMessageSchema,
} from "./integration-service-foundation.server";

export class IntegrationService {
  private readonly context: IntegrationServiceContext;

  constructor(
    env: CloudflareEnvironment,
    dependencies: IntegrationServiceDependencies = {},
  ) {
    this.context = createIntegrationServiceContext(env, dependencies);
  }

  getWorkspace(...args: ContextArguments<typeof getWorkspace>) {
    return getWorkspace(this.context, ...args);
  }

  configureAccelevents(...args: ContextArguments<typeof configureAccelevents>) {
    return configureAccelevents(this.context, ...args);
  }

  disconnect(...args: ContextArguments<typeof disconnect>) {
    return disconnect(this.context, ...args);
  }

  saveMapping(...args: ContextArguments<typeof saveMapping>) {
    return saveMapping(this.context, ...args);
  }

  deleteMapping(...args: ContextArguments<typeof deleteMapping>) {
    return deleteMapping(this.context, ...args);
  }

  preview(...args: ContextArguments<typeof previewExport>) {
    return previewExport(this.context, ...args);
  }

  startRun(...args: ContextArguments<typeof startRun>) {
    return startRun(this.context, ...args);
  }
}
