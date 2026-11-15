import type { Viewer } from "~/platform/auth/authorize.server";
import { EvaluationAdminWorkspaceReader } from "./evaluation-admin-workspace-reader.server";
import {
  assertEvaluationManager,
  assertViewerEvent,
  type EvaluationContext,
  readAuthoritative,
} from "./evaluation-service-foundation.server";

export async function getAdminWorkspace(
  context: EvaluationContext,
  viewer: Viewer,
) {
  await assertViewerEvent(context, viewer);
  assertEvaluationManager(viewer);
  return readAuthoritative(context, viewer, () =>
    new EvaluationAdminWorkspaceReader(context.env).read(viewer),
  );
}
