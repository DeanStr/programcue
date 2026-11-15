import type { Viewer } from "~/platform/auth/authorize.server";
import { placeScheduleEntry } from "./schedule-place-command.server";
import type { SchedulePlacementWorkflowContext } from "./schedule-placement-workflow-support.server";
import type {
  SchedulePlacementCommand,
  SchedulePlacementResult,
  ScheduleUnassignmentResult,
  ScheduleWorkflowContext,
} from "./schedule-service.server";
import { unassignScheduleEntry } from "./schedule-unassign-command.server";
import { undoSchedulePlacement } from "./schedule-undo-command.server";

/** Placement commands load the workspace without publication conflicts. */
function placementContext(
  context: ScheduleWorkflowContext,
): SchedulePlacementWorkflowContext {
  return {
    env: context.env,
    getWorkspace: (viewer) =>
      context.getWorkspace(viewer, { includePublicationConflicts: false }),
  };
}

export function placeD1(
  context: ScheduleWorkflowContext,
  viewer: Viewer,
  input: unknown,
  command?: SchedulePlacementCommand,
): Promise<SchedulePlacementResult> {
  return placeScheduleEntry(placementContext(context), viewer, input, command);
}

export function unassignD1(
  context: ScheduleWorkflowContext,
  viewer: Viewer,
  input: unknown,
): Promise<ScheduleUnassignmentResult> {
  return unassignScheduleEntry(placementContext(context), viewer, input);
}

export function undoD1(
  context: ScheduleWorkflowContext,
  viewer: Viewer,
  input: unknown,
) {
  return undoSchedulePlacement(placementContext(context), viewer, input);
}
