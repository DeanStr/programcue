import type { Viewer } from "~/platform/auth/authorize.server";
import {
  ADMIN_SUBMISSION_PAGE_SIZE,
  type AdminSubmissionFilters,
} from "./submission-repository-shared";
import type { SubmissionContext } from "./submission-service-foundation.server";

export async function listAdminSubmissions(
  context: SubmissionContext,
  viewer: Viewer,
  filters: AdminSubmissionFilters,
) {
  await context.airtable.assertReadable(viewer);
  return context.repository.listAdminSubmissions(
    viewer.organisationId,
    viewer.eventId,
    filters,
  );
}

export async function listAdminSubmissionPage(
  context: SubmissionContext,
  viewer: Viewer,
  filters: AdminSubmissionFilters,
  page: number,
) {
  await context.airtable.assertReadable(viewer);
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !Number.isSafeInteger(page * ADMIN_SUBMISSION_PAGE_SIZE)
  ) {
    throw new Response("Invalid submissions page", { status: 400 });
  }
  const pageSize = ADMIN_SUBMISSION_PAGE_SIZE;
  const offset = (page - 1) * pageSize;
  const { submissions, categories, matchingTotal, summary } =
    await context.repository.listAdminSubmissionPage(
      viewer.organisationId,
      viewer.eventId,
      filters,
      { limit: pageSize, offset },
    );
  const totalPages = Math.max(1, Math.ceil(matchingTotal / pageSize));
  if (page > totalPages) {
    throw new Response(
      "This application result page no longer exists. Return to the first page and refresh the working set.",
      { status: 404 },
    );
  }
  return {
    summary,
    categories,
    results: {
      submissions,
      matchingTotal,
      page,
      pageSize,
      firstItem: matchingTotal === 0 ? null : offset + 1,
      lastItem: matchingTotal === 0 ? null : offset + submissions.length,
      totalPages,
    },
  };
}

export async function getAdminSubmissionQueueContext(
  context: SubmissionContext,
  viewer: Viewer,
  submissionId: string,
  filters: AdminSubmissionFilters,
  page: number,
) {
  await context.airtable.assertReadable(viewer);
  if (
    !Number.isSafeInteger(page) ||
    page < 1 ||
    !Number.isSafeInteger(page * ADMIN_SUBMISSION_PAGE_SIZE)
  ) {
    throw new Response("Invalid submissions page", { status: 400 });
  }
  const pageSize = ADMIN_SUBMISSION_PAGE_SIZE;
  const offset = Math.max(0, (page - 1) * pageSize - 1);
  const expectedPageStart = page === 1 ? 0 : 1;
  const rows = await context.repository.listAdminSubmissions(
    viewer.organisationId,
    viewer.eventId,
    filters,
    {
      limit: page === 1 ? pageSize + 1 : pageSize + 2,
      offset,
    },
  );
  const currentIndex = rows.findIndex((row) => row.id === submissionId);
  if (
    currentIndex < expectedPageStart ||
    currentIndex >= expectedPageStart + pageSize
  ) {
    throw new Response(
      "The submission is no longer on the requested queue page. Return to the queue and refresh the working set.",
      { status: 409 },
    );
  }
  const neighbour = (index: number) => {
    const row = rows[index];
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      page: Math.floor((offset + index) / pageSize) + 1,
    };
  };
  return {
    previous: neighbour(currentIndex - 1),
    next: neighbour(currentIndex + 1),
  };
}

export async function getAdminSubmission(
  context: SubmissionContext,
  viewer: Viewer,
  submissionId: string,
) {
  await context.airtable.assertReadable(viewer);
  return context.repository.getAdminSubmission(
    viewer.organisationId,
    viewer.eventId,
    submissionId,
  );
}
