import type { ShouldRevalidateFunctionArgs } from "react-router";

// The planner refreshes its own authoritative data after an editor save.
// Reloading either ancestor separately can replace the editor with an
// error boundary while the next local write is still being debounced.
export function shouldRevalidateScheduleParent({
  currentUrl,
  nextUrl,
  formMethod,
  actionResult,
  defaultShouldRevalidate,
}: Pick<
  ShouldRevalidateFunctionArgs,
  | "currentUrl"
  | "nextUrl"
  | "formMethod"
  | "actionResult"
  | "defaultShouldRevalidate"
>) {
  if (
    (currentUrl.pathname === "/admin/schedule" ||
      currentUrl.pathname === "/admin/schedule/") &&
    nextUrl.pathname === currentUrl.pathname &&
    nextUrl.searchParams.toString() === currentUrl.searchParams.toString() &&
    formMethod === "POST" &&
    actionResult?.ok === true &&
    actionResult.committed === true &&
    (actionResult.intent === "save-schedule-notes" ||
      actionResult.intent === "save-session-content")
  )
    return false;
  return defaultShouldRevalidate;
}
