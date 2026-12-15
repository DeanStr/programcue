import type { ShouldRevalidateFunctionArgs } from "react-router";
import { ReviewWorkbenchWorkspace } from "~/components/review-workbench-workspace";
import type { Route } from "./+types/review-workbench";

export {
  reviewCanAdoptServerPayload,
  reviewSaveCoversCurrentEdits,
} from "~/components/review-workbench-workspace";
export { action, loader } from "./review-workbench.server";

export const meta = () => [{ title: "Review Workbench · Program Cue" }];

export function shouldRevalidate({
  actionResult,
  defaultShouldRevalidate,
}: ShouldRevalidateFunctionArgs) {
  // The workbench keeps the closing fetcher mounted through history
  // navigation. It retires recovery and loads the intended queue entry.
  // An earlier unqualified read could select another assignment first.
  if (
    actionResult &&
    typeof actionResult === "object" &&
    ("clearedAssignmentId" in actionResult ||
      ("submittedAssignmentId" in actionResult &&
        actionResult.submittedAssignmentId))
  )
    return false;
  return defaultShouldRevalidate;
}

export default function ReviewWorkbench({ loaderData }: Route.ComponentProps) {
  return <ReviewWorkbenchWorkspace loaderData={loaderData} />;
}
