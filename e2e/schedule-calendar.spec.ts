import { readFile } from "node:fs/promises";
import {
  type APIResponse,
  type Browser,
  type BrowserContext,
  expect,
  type Page,
  type Route,
  test,
} from "@playwright/test";

import {
  acceptConfirm,
  confirmDialog,
  dismissConfirm,
} from "./support/confirm-dialog";
import {
  countDraftCopies,
  delayNextRecoveryOpen,
  failNextDraftDelete,
  failNextDraftOpen,
  holdNextDraftWrite,
  readStoredDrafts,
} from "./support/draft-recovery";
import { e2eOrigin } from "./support/e2e-origin";
import { runLocalFixtureCommand } from "./support/local-fixtures";
import { openRecordPanel } from "./support/open-record-panel";
import { resetDemoEvent } from "./support/reset-demo-event";

// Keep the real commit, simulating only the follow-up delivery warning
// in the React Router single-fetch response.
function withDeliveryWarning(body: string) {
  const envelope = JSON.parse(body);
  const warningKey = envelope.indexOf("warning");
  expect(warningKey).toBeGreaterThan(0);
  envelope[2][`_${warningKey}`] = envelope.length;
  envelope.push("Test-only follow-up delivery failed.");
  return `${JSON.stringify(envelope)}\n`;
}

// React Router single-fetch response for a failed editor request.
function failedScheduleSave(
  intent: string | null,
  message: string,
  retryable = true,
) {
  const failure = [
    { _1: 2 },
    "data",
    { _3: 4, _5: 6, _7: 8, _9: 10 },
    "ok",
    false,
    "intent",
    intent,
    "error",
    message,
    "retryable",
    retryable,
  ];
  return `${JSON.stringify(failure)}\n`;
}

async function waitForPlannerRecovery(page: Page) {
  // Hydration enables the inputs before IndexedDB has checked both editors.
  // Editing during that check deliberately pauses autosave for confirmation.
  await expect(
    page
      .getByTestId("schedule-inspector")
      .getByText("Checking recovery…", { exact: true }),
  ).toHaveCount(0);
}

async function waitForInterface(page: Page, path: string) {
  const response = await page.goto(path);
  expect(response?.ok()).toBeTruthy();
  await page.locator("body[data-hydrated='true']").waitFor();
  await waitForPlannerRecovery(page);
}

async function expectStatus(page: Page, text: string | RegExp) {
  await expect(
    page.getByRole("status").filter({ hasText: text }).first(),
  ).toBeVisible();
}

async function createNextScheduleDraft(page: Page) {
  await page
    .getByRole("button", { name: "Edit next version", exact: true })
    .click();
  const confirmation = page.getByRole("dialog", {
    name: "Edit next version?",
  });
  await expect(confirmation).toContainText(
    "The published programme will not change",
  );
  await confirmation.getByRole("button", { name: "Confirm new draft" }).click();
  await expect(page.getByText(/Version \d+ · Draft/)).toHaveCount(1);
  await waitForPlannerRecovery(page);
}

async function addUnscheduledSession(page: Page, title: string) {
  await waitForInterface(page, "/admin/sessions/new");
  const directSession = page.locator("form").filter({
    has: page.getByRole("button", {
      name: "Add session",
      exact: true,
    }),
  });
  await directSession.getByLabel("Session title").fill(title);
  await directSession.getByLabel("Track").selectOption({ index: 1 });
  await directSession
    .getByLabel("Description")
    .fill("A deterministic auto-placement test session.");
  await directSession.getByLabel("Find existing speaker 1").fill("Priya");
  const existingSpeaker = directSession.getByRole("button", {
    name: /Priya Shah.*Already on this event roster/,
  });
  await expect(existingSpeaker).toBeEnabled();
  await existingSpeaker.click();
  await expect(directSession.getByLabel("Speaker 1 name")).toHaveValue(
    "Priya Shah",
  );
  // A speaker picked from the directory is that identity, so the
  // session is created without an identity review.
  await directSession.getByRole("button", { name: "Add session" }).click();
  await expect(page).toHaveURL(/\/admin\/schedule\?session=[^&]+&created=1/u);
  await expect(
    page.getByRole("status").filter({ hasText: "Direct session created" }),
  ).toContainText("selected for placement");
}

test.beforeEach(async ({ page }) => {
  await page.context().addCookies([
    {
      name: "program_cue_event",
      value: "evt-foe-2025",
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  // Opening the public route establishes the deterministic demo publication that
  // both admin views read; production mode never executes this seed path.
  await waitForInterface(page, "/public/programme/future-of-events-2027");
});

test.afterEach(async ({ request }) => {
  await resetDemoEvent(request);
});

test("schedule source search updates its URL without reloading the workspace", async ({
  page,
}) => {
  await waitForInterface(page, "/admin/schedule?sourceQuery=AI");
  await createNextScheduleDraft(page);
  await page.getByText("Place or move with form", { exact: true }).click();
  await expect(page.getByLabel("Find session")).toBeVisible();
  const routeReads: string[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (request.method() === "GET" && url.pathname === "/admin/schedule") {
      routeReads.push(url.href);
    }
  });

  await page.getByLabel("Find session").fill("panel");
  await expect(page).toHaveURL(/sourceQuery=panel/u);
  await expect(page.getByText(/of \d+ sessions match/u)).toBeVisible();
  expect(routeReads).toEqual([]);
});

test("schedule publication previews material changes and readiness", async ({
  page,
}) => {
  await waitForInterface(page, "/admin/schedule");
  await createNextScheduleDraft(page);
  await page.getByRole("button", { name: "Publish schedule" }).click();
  const publication = page.getByRole("dialog", { name: "Publish schedule" });
  await expect(publication).toContainText("Changes since version 1");
  await expect(publication).toContainText(
    "No session placement, visibility or public content changes were found.",
  );
  await expect(publication).toContainText("Publication readiness");
  await expect(publication).toContainText("No publication blockers found");
  await expect(publication).toContainText("Participant change email");
  await expect(publication).toContainText("Off for this event");
  await expect(publication).toContainText(
    "No schedule-change emails will be sent.",
  );
  await expect(publication).toContainText(
    "Calendar invitations and updates are separate and may still be emailed to participants.",
  );
  await expect(
    publication.getByRole("button", { name: "Confirm publication" }),
  ).toBeEnabled();
  await publication
    .getByRole("button", { name: "Cancel", exact: true })
    .click();
  const publish = page.getByRole("button", {
    name: "Publish schedule",
    exact: true,
  });
  await expect(publication).toBeHidden();
  await expect(publish).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(publication).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(publication).toBeHidden();
  await expect(publish).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(publication).toBeVisible();
  await publication
    .getByRole("button", { name: "Confirm publication" })
    .click();
  await expect(publication).toBeHidden();
  const digest = page.getByRole("region", {
    name: /version \d+ change digest/i,
  });
  await expect(digest).toContainText("0 material changes");
});

test("Scenario Lab explains how to create an eligible starting session", async ({
  page,
}) => {
  await waitForInterface(page, "/admin/schedule");
  await createNextScheduleDraft(page);
  const scenarioLab = page.locator(".schedule-scenarios");
  await expect(scenarioLab).toContainText(
    "The remaining unplaced sessions are not unscheduled",
  );
  await expect(
    scenarioLab.getByRole("link", { name: "Create an unscheduled session" }),
  ).toHaveAttribute("href", "/admin/sessions/new");
});

test("schedule and programme render the event calendar date and timezone", async ({
  page,
}) => {
  await expect(page.locator(".hero")).toContainText(
    "Thursday, May 20–Saturday, May 22",
  );
  await expect(page.locator(".hero")).not.toContainText("Wednesday, May 19");
  await waitForInterface(page, "/public/programme/future-of-events-2027");
  await expect(page.locator(".public-top .brand")).toHaveAttribute(
    "href",
    "/public/programme/future-of-events-2027",
  );
  const calendar = await page.request.get(
    "/api/v1/public/events/future-of-events-2027/calendar.ics",
  );
  expect(calendar.ok()).toBeTruthy();
  const unfoldedCalendar = (await calendar.text()).replace(/\r?\n[ \t]/g, "");
  const calendarEvents = unfoldedCalendar
    .split("BEGIN:VEVENT")
    .slice(1)
    .map((event) => ({
      summary: event.match(/^SUMMARY:(.+)$/m)?.[1],
      url: event.match(/^URL(?:;[^:]*)?:(.+)$/m)?.[1],
    }));
  expect(calendarEvents).toHaveLength(5);
  for (const { summary, url } of calendarEvents) {
    expect(summary).toBeTruthy();
    expect(url).toMatch(
      /^https?:\/\/[^/]+\/public\/programme\/future-of-events-2027\/sessions\?session=[a-z0-9-]+$/,
    );
  }
  const linkedEvent = calendarEvents.find(
    (event) => event.summary === "Community and Connection",
  );
  expect(linkedEvent).toBeDefined();
  const linkedSession = new URL(linkedEvent!.url!);
  await waitForInterface(
    page,
    `${linkedSession.pathname}${linkedSession.search}`,
  );
  await expect(page.locator(".session-detail-panel h2")).toHaveText(
    linkedEvent!.summary!,
  );

  const hydrationErrors: string[] = [];
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      /hydration|didn't match/i.test(message.text())
    ) {
      hydrationErrors.push(message.text());
    }
  });
  await waitForInterface(page, "/admin/schedule");
  await expect(
    page.getByRole("button", { name: "Room", pressed: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Thu, May 20 · Room view" }),
  ).toBeVisible();
  await expect(
    page.locator(".schedule-room-board .time").filter({ hasText: "9:00 AM" }),
  ).toBeVisible();
  await page.getByRole("button", { name: /Fri, May 21.*2 placed/ }).click();
  await expect(
    page.getByRole("heading", { name: "Fri, May 21 · Room view" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", {
      name: "View Community and Connection details.",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.locator(".schedule-room-board .time").filter({ hasText: "9:30 AM" }),
  ).toBeVisible();
  await expect(
    page.locator(".schedule-session-source").first(),
  ).toHaveAttribute("aria-describedby", "schedule-planner-dnd-instructions");
  await expect(page.locator("#schedule-planner-dnd-instructions")).toHaveCount(
    1,
  );
  await page.getByRole("button", { name: "Day", pressed: false }).click();
  await expect(page.getByRole("heading", { name: "Day view" })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "day schedule calendar" }),
  ).toBeVisible();
  await expect(
    page.getByText(/Community and Connection/).first(),
  ).toBeVisible();
  await page.getByRole("button", { name: "Week", pressed: false }).click();
  await expect(page.getByRole("heading", { name: "Week view" })).toBeVisible();
  await expect(
    page.getByRole("region", { name: "week schedule calendar" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "List", pressed: false }).click();
  await expect(
    page.getByRole("region", { name: "list schedule calendar" }),
  ).toBeVisible();
  expect(hydrationErrors).toEqual([]);

  await waitForInterface(page, "/admin/programme");
  await expect(
    page.getByRole("link", {
      name: /Public programme.*opens in a new tab/,
    }),
  ).toHaveAttribute("href", "/public/programme/future-of-events-2027");
  await expect(
    page.getByText("Event timezone · America/Toronto"),
  ).toBeVisible();
  await expect(
    page
      .locator(".programme-table-wrap")
      .getByText(/May 20, 2027.*9:00 AM.*(?:EDT|GMT-4)/),
  ).toBeVisible();
  const embedBuilder = page.getByRole("button", {
    name: "Embed builder",
    exact: true,
  });
  await embedBuilder.click();
  await expect(embedBuilder).toHaveAttribute("aria-pressed", "true");
  const iframeCode = page.getByRole("textbox", { name: "Iframe code" });
  await expect(iframeCode).toHaveValue(
    new RegExp(`<iframe src="${e2eOrigin}/embed/future-of-events-2027`),
  );
  await expect(iframeCode).not.toHaveValue(/accent=/);
  await expect(page.getByRole("link", { name: "Static JSON" })).toHaveAttribute(
    "href",
    /format=json$/,
  );
  await expect(page.getByRole("link", { name: "Static HTML" })).toHaveAttribute(
    "href",
    /format=html$/,
  );
  await expect(page.locator(".programme-pulse")).toContainText("5 public");
});

test("focuses the exact named schedule record", async ({ page }) => {
  const response = await page.request.get(
    "/api/v1/public/events/future-of-events-2027/programme",
  );
  expect(response.ok()).toBeTruthy();
  const programme = (await response.json()) as {
    sessions: Array<{ id: string }>;
  };
  const sessionId = programme.sessions[0]!.id;
  await waitForInterface(
    page,
    `/admin/schedule?session=${encodeURIComponent(sessionId)}`,
  );

  await expect(page).toHaveURL(new RegExp(`session=${sessionId}`));
  await expect(
    page.getByText("Focused session", { exact: true }),
  ).toBeVisible();
  await expect(page.locator(`#schedule-session-${sessionId}`)).toBeFocused();
});

test("keeps notes and session content beside the planner", async ({ page }) => {
  await waitForInterface(page, "/admin/schedule?session=demo-session-1");
  const inspector = page.getByRole("complementary", {
    name: "Notes and session content",
  });
  const canvas = page.locator(".schedule-canvas");
  await expect(inspector).toBeVisible();
  await expect(canvas).toBeVisible();
  await expect(
    inspector.getByRole("heading", { name: "Schedule notes" }),
  ).toBeVisible();
  await expect(
    inspector.getByRole("heading", { name: "Session editor" }),
  ).toBeVisible();
  await expect(inspector.getByLabel("Title")).toHaveValue(
    "The Future of Attendee Engagement",
  );
  const inspectorBox = await inspector.boundingBox();
  const canvasBox = await canvas.boundingBox();
  expect(inspectorBox, "inspector should be measured").toBeTruthy();
  expect(canvasBox, "canvas should be measured").toBeTruthy();
  expect(inspectorBox!.x).toBeGreaterThan(canvasBox!.x);
  expect(Math.abs(inspectorBox!.y - canvasBox!.y)).toBeLessThan(80);

  await inspector.getByRole("button", { name: "Hide panel" }).click();
  await expect(inspector).toBeHidden();
  await expect(
    page.getByRole("button", { name: /Notes and session content/ }),
  ).toBeFocused();

  const otherSession = page.locator(
    '.schedule-room-board .session-card[data-session-id="demo-session-2"]',
  );
  // Publishing disables movement, not inspection. The card must remain an
  // honestly enabled button for pointer, keyboard and assistive-technology
  // users even though its dnd-kit activator is disabled.
  await expect(otherSession).toBeEnabled();
  await expect(otherSession).not.toHaveAttribute("aria-disabled", "true");
  await expect(otherSession).toHaveAccessibleName(
    "View AI in Event Operations details.",
  );
  const overflowingMetadata = await otherSession
    .locator("small")
    .evaluateAll((labels) =>
      labels
        .filter((label) => {
          const card = label.closest(".session-card");
          if (!card) throw new Error("Session metadata needs a card");
          return (
            label.getBoundingClientRect().right >
            card.getBoundingClientRect().right + 1
          );
        })
        .map((label) => label.textContent),
    );
  expect(
    overflowingMetadata,
    "Session time and speaker labels must fit inside their card",
  ).toEqual([]);
  await otherSession.focus();
  await page.keyboard.press("Enter");
  await expect(inspector).toBeVisible();
  await expect(inspector.getByLabel("Title")).toHaveValue(
    "AI in Event Operations",
  );
  await expect(otherSession).toBeFocused();
});

test("states why the published planner is read-only and clears it on the next draft", async ({
  page,
}) => {
  await waitForInterface(page, "/admin/schedule?session=demo-session-1");
  // The version and its way out sit together in the page header; the board
  // carries the marker where a drag fails, with the full reason for screen
  // readers, instead of a separate full-width bar repeating the version.
  await expect(page.locator(".schedule-page-version")).toHaveText(
    "Version 1 · Published",
  );
  await expect(
    page.getByRole("button", { name: "Edit next version", exact: true }),
  ).toBeVisible();
  const boardMarker = page
    .locator(".schedule-canvas-title")
    .getByTestId("schedule-read-only-marker");
  await expect(boardMarker).toBeVisible();
  await expect(boardMarker).toContainText("Version 1 is published");
  await expect(boardMarker).toContainText(
    "Select Edit next version to make changes",
  );
  await page
    .getByRole("group", { name: "Schedule view" })
    .getByRole("button", { name: "Week", exact: true })
    .click();
  await expect(boardMarker).toBeVisible();
  await page
    .getByRole("group", { name: "Schedule view" })
    .getByRole("button", { name: "Room", exact: true })
    .click();

  const inspector = page.getByRole("complementary", {
    name: "Notes and session content",
  });
  const notesEditor = page.getByTestId("schedule-notes-editor");
  const sessionEditor = page.getByTestId("session-content-editor");
  // The head is 320px at its narrowest and its contents are clipped, so a
  // control that overflows it disappears in silence rather than failing.
  const hide = inspector.getByRole("button", { name: "Hide panel" });
  const hideBox = await hide.boundingBox();
  const inspectorBox = await inspector.boundingBox();
  expect(hideBox, "hide control should be measured").toBeTruthy();
  expect(inspectorBox, "inspector should be measured").toBeTruthy();
  expect(hideBox!.x + hideBox!.width).toBeLessThanOrEqual(
    inspectorBox!.x + inspectorBox!.width,
  );
  // Notes used to disable their textarea in silence, which is the state this
  // covers: the marker has to sit on the frozen panel, not only at page level.
  await expect(
    notesEditor.getByTestId("schedule-read-only-marker"),
  ).toBeVisible();
  await expect(
    sessionEditor.getByTestId("schedule-read-only-marker"),
  ).toBeVisible();
  await expect(
    notesEditor.getByText("Saved with this schedule version."),
  ).toBeHidden();
  await expect(sessionEditor.getByLabel("Approved status")).toBeVisible();
  await expect(
    sessionEditor.getByText("Revision 1", { exact: true }),
  ).toBeVisible();
  await expect(
    inspector.getByRole("textbox", { name: /^Schedule notes/ }),
  ).toBeDisabled();
  await expect(inspector.getByLabel("Title")).toBeDisabled();

  await createNextScheduleDraft(page);
  await expect(page.getByText(/Version \d+ · Draft/)).toBeVisible();
  await expect(boardMarker).toBeHidden();
  await expect(page.getByTestId("schedule-read-only-marker")).toHaveCount(0);
  await expect(
    inspector.getByRole("textbox", { name: "Schedule notes" }),
  ).toBeEnabled();
  const notes = notesEditor.getByRole("textbox", { name: "Schedule notes" });
  const scopeNote = notesEditor.getByText("Saved with this schedule version.");
  await expect(scopeNote).toBeVisible();
  const notesBox = await notes.boundingBox();
  const scopeNoteBox = await scopeNote.boundingBox();
  expect(notesBox, "schedule notes should be measured").toBeTruthy();
  expect(scopeNoteBox, "schedule scope note should be measured").toBeTruthy();
  expect(scopeNoteBox!.y).toBeGreaterThanOrEqual(
    notesBox!.y + notesBox!.height,
  );
});

test.describe("mutable schedule authoring", () => {
  test.afterEach(async ({ context }) => {
    await context.setOffline(false);
  });

  test("a failed planner refresh pauses an open break dialog without losing its label", async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/schedule");
    await createNextScheduleDraft(page);
    const notes = page
      .getByTestId("schedule-notes-editor")
      .getByLabel("Schedule notes", { exact: true });
    await expect(notes).toBeEditable();
    const open = page.getByRole("button", {
      name: "Create break",
      exact: true,
    });
    const dialog = page.getByRole("dialog", {
      name: "Create break",
      exact: true,
    });
    const label = dialog.getByRole("textbox", { name: "Label", exact: true });
    let unavailable = true;
    await page.route("**/admin/schedule.data*", async (route) => {
      if (route.request().method() === "GET")
        return unavailable ? route.abort("connectionreset") : route.continue();
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await open.click();
      await label.fill("Working lunch");
      await route.fulfill({ response });
    });
    await notes.fill("Saving before a planner refresh");
    const retry = page.getByRole("button", { name: "Retry schedule refresh" });
    await expect(retry).toBeFocused({ timeout: 8000 });
    await expect(dialog).toBeHidden();
    unavailable = false;
    await retry.click();
    await expect(label).toHaveValue("Working lunch");
    await page.keyboard.press("Escape");
    await expect(open).toBeFocused();
  });

  for (const [action, title] of [
    ["Publish schedule", "Publish schedule"],
    ["Create review link", "Create a confidential draft review link?"],
  ] as const) {
    test(`a failed planner refresh blocks the ${action} dialog until retry`, async ({
      page,
    }) => {
      await waitForInterface(page, "/admin/schedule");
      await createNextScheduleDraft(page);
      const open = page.getByRole("button", { name: action, exact: true });
      await expect(open).toBeEnabled();
      let unavailable = true;
      await page.route("**/admin/schedule.data*", (route) => {
        const url = new URL(route.request().url());
        if (
          unavailable &&
          route.request().method() === "GET" &&
          url.searchParams.get("_routes") === "routes/schedule-planner"
        )
          return route.abort("connectionreset");
        return route.continue();
      });
      const dialog = page.getByRole("dialog", { name: title, exact: true });
      await open.click();
      const retry = page.getByRole("button", {
        name: "Retry schedule refresh",
      });
      await expect(retry).toBeFocused({ timeout: 3000 });
      await expect(dialog).toBeHidden();
      unavailable = false;
      await retry.click();
      await expect(dialog).toBeVisible();
      await expect(retry).toBeHidden();
      await page.keyboard.press("Escape");
      await expect(open).toBeFocused();
    });
  }

  function seedLinkedWarning() {
    runLocalFixtureCommand([
      "d1",
      "execute",
      "program-cue-db",
      "--command",
      `INSERT INTO schedule_conflicts (id,event_id,schedule_version_id,conflict_type,severity,fingerprint,primary_entry_id,details_json)
      SELECT 'linked-warning',entry.event_id,entry.schedule_version_id,'event_boundary','warning','linked-warning',entry.id,'{"message":"Earlier timing warning"}'
      FROM schedule_entries entry JOIN schedule_versions version ON version.id=entry.schedule_version_id AND version.event_id=entry.event_id
      WHERE entry.event_id='evt-foe-2025' AND entry.session_id='demo-session-1' AND version.status='draft';`,
    ]);
  }

  test("Show on board takes precedence over a different session in the URL", async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/schedule");
    await createNextScheduleDraft(page);
    await expect(page.getByText(/Version \d+ · Draft/)).toBeVisible();
    seedLinkedWarning();
    await waitForInterface(page, "/admin/schedule?session=demo-session-3");
    await expect(
      page.locator("#schedule-session-demo-session-3"),
    ).toBeFocused();
    await page.getByRole("button", { name: "List", exact: true }).click();
    const card = page.locator("#schedule-session-demo-session-1");
    await expect(card).toHaveCount(0);
    await page.clock.install();
    await page.getByRole("button", { name: "Show on board" }).click();
    await expect(card).toBeFocused({ timeout: 2000 });
    await page.clock.fastForward(3000);
    await expect(card).not.toHaveClass(/revealed/);
    await expect(card).toBeFocused();
  });

  test("the room board opens at the earliest session after a move", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1550, height: 620 });
    await waitForInterface(page, "/admin/schedule");
    await createNextScheduleDraft(page);
    await expect(page.getByText(/Version \d+ · Draft/)).toBeVisible();
    await page.getByText("Place or move with form", { exact: true }).click();
    const placement = page
      .locator("form")
      .filter({ has: page.locator('input[name="intent"][value="place"]') });
    await placement
      .locator('select[name="sessionId"]')
      .selectOption("demo-session-3");
    await placement
      .getByRole("combobox", { name: /^Start ·/ })
      .selectOption({ index: 0 });
    await placement
      .getByRole("button", { name: "Move or resize session" })
      .click();
    await expect(
      page.getByRole("button", { name: "Undo", exact: true }),
    ).toBeEnabled();
    await page.getByRole("button", { name: "List", exact: true }).click();
    const card = page.locator("#schedule-session-demo-session-3");
    await expect(card).toHaveCount(0);
    await page.getByRole("button", { name: "Room", exact: true }).click();
    await expect(card).toBeVisible();
    const header = page.locator(".schedule-room-board > .header").first();
    await expect
      .poll(
        async () => {
          const row = await header.boundingBox();
          const bounds = await card.boundingBox();
          return row && bounds ? bounds.y - row.y - row.height : null;
        },
        { timeout: 2000 },
      )
      .toBeGreaterThanOrEqual(0);
  });

  test("a move retires a linked warning without a planner reload", async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/schedule");
    await createNextScheduleDraft(page);
    await expect(page.getByText(/Version \d+ · Draft/)).toBeVisible();
    seedLinkedWarning();
    await waitForInterface(
      page,
      "/admin/schedule?session=demo-session-1&conflict=linked-warning",
    );
    const unavailable = page.getByText("Linked conflict unavailable");
    await expect(unavailable).toHaveCount(0);
    await page.getByText("Place or move with form", { exact: true }).click();
    const placement = page
      .locator("form")
      .filter({ has: page.locator('input[name="intent"][value="place"]') });
    await placement
      .getByRole("combobox", { name: /^Start ·/ })
      .selectOption({ index: 0 });
    const reads: string[] = [];
    page.on("request", (r) => {
      const url = new URL(r.url());
      const routes = url.searchParams.get("_routes");
      if (
        r.method() === "GET" &&
        url.pathname === "/admin/schedule.data" &&
        (routes === null ||
          routes.split(",").includes("routes/schedule-planner"))
      )
        reads.push(r.url());
    });
    await placement
      .getByRole("button", { name: "Move or resize session" })
      .click();
    await expect(
      page.getByRole("button", { name: "Undo", exact: true }),
    ).toBeEnabled();
    await expect(unavailable).toBeVisible({ timeout: 2500 });
    await expect(page).toHaveURL(/conflict=linked-warning/);
    expect(reads).toEqual([]);
  });

  for (const problem of [
    "missing intent",
    "success without intent",
    "missing version",
    "missing revision",
    "missing session",
    "missing committed flag",
    "bare success",
    "non-object",
  ] as const) {
    test(`an invalid placement response (${problem}) keeps the planner open without undo`, async ({
      page,
    }) => {
      await waitForInterface(page, "/admin/schedule?session=demo-session-1");
      await createNextScheduleDraft(page);
      await page.getByText("Place or move with form", { exact: true }).click();
      const placement = page.locator("form").filter({
        has: page.locator('input[name="intent"][value="place"]'),
      });
      const move = placement.getByRole("button", {
        name: "Move or resize session",
      });
      const revision = placement.locator('input[name="scheduleRevision"]');
      await page.route("**/admin/schedule.data*", async (route) => {
        if (
          route.request().method() !== "POST" ||
          !route.request().postData()?.includes("intent=place")
        ) {
          return route.continue();
        }
        // Keep the real commit, then break only its single-fetch acknowledgement.
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        const keys = {
          "missing intent": "intent",
          "missing version": "scheduleVersionId",
          "missing revision": "scheduleRevision",
          "missing session": "session",
          "missing committed flag": "committed",
        };
        const body =
          problem === "success without intent"
            ? `${JSON.stringify([{ _1: 2 }, "data", { _3: 4, _5: 6 }, "ok", true, "message", "Session placed."])}\n`
            : problem === "bare success"
              ? `${JSON.stringify([
                  { _1: 2 },
                  "data",
                  { _3: 4, _5: 6, _7: 8 },
                  "ok",
                  true,
                  "intent",
                  "place",
                  "message",
                  "Session placed.",
                ])}\n`
              : problem === "non-object"
                ? `${JSON.stringify([{ _1: 2 }, "data", "incomplete"])}\n`
                : (await response.text()).replace(
                    `"${keys[problem]}"`,
                    '"omitted"',
                  );
        await route.fulfill({ response, body });
      });
      await placement
        .getByRole("combobox", { name: /^Start ·/ })
        .selectOption({ index: 0 });
      await move.click();
      await expect(
        page.getByText(
          "The schedule action returned an invalid response. Refresh and try again.",
        ),
      ).toBeVisible();
      await expect(revision).toHaveValue("2");
      await expect(move).toBeEnabled();
      await expect(
        page.getByRole("button", { name: "Undo", exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByText("Session placed.", { exact: true }),
      ).toHaveCount(0);
    });
  }

  for (const [destination, warning] of [
    ["the next schedule version", false],
    ["a newer revision in the same draft", false],
    ["a newer revision in the same draft", true],
  ] as const) {
    test(`a delayed placement cannot change ${destination}${warning ? " with a delivery warning" : ""}`, async ({
      page,
      context,
    }) => {
      const path = "/admin/schedule?session=demo-session-1";
      await waitForInterface(page, path);
      await createNextScheduleDraft(page);
      await page.getByText("Place or move with form", { exact: true }).click();
      const placement = page.locator("form").filter({
        has: page.locator('input[name="intent"][value="place"]'),
      });
      const revision = placement.locator('input[name="scheduleRevision"]');
      const move = placement.getByRole("button", {
        name: "Move or resize session",
      });
      let release!: () => void;
      let committed!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const saved = new Promise<void>((resolve) => {
        committed = resolve;
      });
      const message =
        "Test-only placement broadcast failed. Refresh other views.";
      let delayed = true;
      await page.route("**/admin/schedule.data*", async (route) => {
        const request = route.request();
        if (
          !delayed ||
          request.method() !== "POST" ||
          !request.postData()?.includes("intent=place")
        ) {
          return route.continue();
        }
        const response = await route.fetch();
        expect(response.ok()).toBeTruthy();
        delayed = false;
        committed();
        await held;
        if (warning) {
          // Keep the real placement, revision and Undo token. Simulate
          // only the partial delivery failure in the single-fetch reply.
          const envelope = JSON.parse(await response.text());
          for (const [key, value] of [
            ["ok", false],
            ["message", message],
          ] as const) {
            const index = envelope.indexOf(key);
            expect(index).toBeGreaterThan(0);
            envelope[2][`_${index}`] = envelope.length;
            envelope.push(value);
          }
          return route.fulfill({
            response,
            status: 207,
            body: `${JSON.stringify(envelope)}\n`,
          });
        }
        await route.fulfill({ response });
      });
      await placement
        .getByRole("combobox", { name: /^Start ·/ })
        .selectOption({ index: 0 });
      await move.click();
      await saved;
      const nextVersion = destination === "the next schedule version";
      const currentRevision = nextVersion ? 1 : 3;
      const other = await context.newPage();
      try {
        await waitForInterface(other, path);
        if (nextVersion) {
          await other.getByRole("button", { name: "Publish schedule" }).click();
          await other
            .getByRole("button", { name: "Confirm publication" })
            .click();
          await createNextScheduleDraft(other);
          await expect(other.locator(".schedule-page-version")).toHaveText(
            "Version 3 · Draft",
          );
        } else {
          const notes = other.getByTestId("schedule-notes-editor");
          await expect(
            notes.getByText("Checking recovery…", { exact: true }),
          ).toBeHidden();
          await notes
            .getByLabel("Schedule notes", { exact: true })
            .fill("Advance this draft after the move");
          await expect(notes.getByText("Saved", { exact: true })).toBeVisible({
            timeout: 8500,
          });
        }
        await page.getByRole("link", { name: "Clear focus" }).click();
        await expect(page.locator(".schedule-page-version")).toHaveText(
          nextVersion ? "Version 3 · Draft" : "Version 2 · Draft",
        );
        await expect(revision).toHaveValue(String(currentRevision));
        await expect(move).toBeDisabled();
      } finally {
        release();
        await other.close();
      }
      await expect(move).toBeEnabled();
      const delivery = page.getByRole("status").filter({ hasText: message });
      if (warning) await expect(delivery).toBeVisible({ timeout: 3000 });
      await expect(revision).toHaveValue(String(currentRevision));
      await expect(
        page.getByRole("button", { name: "Undo", exact: true }),
      ).toHaveCount(0);
      await expect(
        page.getByText("Session placed.", { exact: true }),
      ).toHaveCount(0);
      await placement
        .getByRole("combobox", { name: /^Start ·/ })
        .selectOption({ index: 1 });
      await move.click();
      await expectStatus(page, "Session placed");
      await expect(revision).toHaveValue(String(currentRevision + 1));
      await expect(
        page.getByRole("button", { name: "Undo", exact: true }),
      ).toBeEnabled();
      if (warning) {
        await expect(delivery).toBeVisible();
        await delivery.getByRole("button", { name: "Dismiss warning" }).click();
        await expect(delivery).toBeHidden();
        await expect(
          page.getByRole("button", { name: "Undo", exact: true }),
        ).toBeEnabled();
      }
    });
  }

  test("a placement rejected after remote publication locks the planner immediately", async ({
    page,
    context,
  }) => {
    const path = "/admin/schedule?session=demo-session-1";
    await waitForInterface(page, path);
    await createNextScheduleDraft(page);
    await page.getByText("Place or move with form", { exact: true }).click();
    const placement = page.locator("form").filter({
      has: page.locator('input[name="intent"][value="place"]'),
    });
    const move = placement.getByRole("button", {
      name: "Move or resize session",
    });
    await expect(move).toBeEnabled();
    const remote = await context.newPage();
    await waitForInterface(remote, path);
    await remote.getByRole("button", { name: "Publish schedule" }).click();
    await remote.getByRole("button", { name: "Confirm publication" }).click();
    await expect(
      remote.getByRole("button", { name: "Edit next version", exact: true }),
    ).toBeVisible();
    await remote.close();
    await placement
      .getByRole("combobox", { name: /^Start ·/ })
      .selectOption({ index: 0 });
    let offline = true;
    await page.route("**/admin/schedule.data*", (route) =>
      offline && route.request().method() === "GET"
        ? route.abort("connectionreset")
        : route.continue(),
    );
    await move.click();
    const retry = page.getByRole("button", { name: "Retry schedule refresh" });
    await expect(retry).toBeFocused();
    const failedRetry = page.waitForEvent("requestfailed", (r) =>
      r.url().includes("/admin/schedule.data"),
    );
    await retry.click();
    await failedRetry;
    await expect(retry).toBeFocused();
    offline = false;
    await retry.click();
    await expect(retry).toBeHidden();
    await expect(
      page.getByText(/The schedule changed after this page loaded/),
    ).toBeVisible();
    await expect(page.locator(".schedule-page-version")).toHaveText(
      "Version 2 · Published",
    );
    await expect(move).toBeHidden();
    await expect(
      page.getByRole("button", { name: "Publish schedule" }),
    ).toBeHidden();
    await expect(
      page.getByRole("button", { name: "Edit next version", exact: true }),
    ).toBeVisible();
  });

  async function archiveUnscheduledSession(remote: Page, title: string) {
    await waitForInterface(remote, "/admin/sessions/bulk");
    await remote.locator('select[name="action"]').selectOption("archive");
    await remote
      .getByRole("checkbox", { name: `Select ${title}`, exact: true })
      .check();
    await remote
      .getByRole("button", { name: "Preview affected records" })
      .click();
    await expect(remote.getByText("unscheduled → archived")).toBeVisible();
    await remote.getByRole("button", { name: "Confirm exact changes" }).click();
    await acceptConfirm(remote);
    await expect(
      remote
        .getByRole("status")
        .filter({ hasText: "confirmed changes were applied" }),
    ).toBeVisible();
  }

  test("a session search waits for the committed schedule revision", async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/schedule?sourceQuery=AI");
    await createNextScheduleDraft(page);
    await page.getByText("Place or move with form", { exact: true }).click();
    const placement = page
      .locator("form")
      .filter({ has: page.locator('input[name="intent"][value="place"]') });
    const revision = placement.locator('input[name="scheduleRevision"]');
    const before = Number(await revision.inputValue());
    const editor = page.getByTestId("schedule-notes-editor");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let refreshing = false;
    await page.route("**/admin/schedule.data*", async (route) => {
      if (route.request().method() === "GET" && !refreshing) {
        refreshing = true;
        await held;
      }
      return route.continue();
    });
    try {
      await editor
        .getByLabel("Schedule notes", { exact: true })
        .fill("Advance the schedule before searching");
      await expect.poll(() => refreshing, { timeout: 7500 }).toBe(true);
      await page.getByLabel("Find session").fill("panel");
      await expect(page.getByText(/of \d+ sessions match/u)).toBeVisible();
      // Keep the acknowledged revision in flight past the URL debounce.
      await page.waitForTimeout(600);
      await expect(page).not.toHaveURL(/sourceQuery=panel/, { timeout: 500 });
    } finally {
      release();
    }
    await expect(page).toHaveURL(/sourceQuery=panel/);
    await expect(editor.getByText("Saved", { exact: true })).toBeVisible();
    await expect(revision).toHaveValue(String(before + 1));
  });

  test("a debounced session search keeps the correction through a failed refresh", async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/schedule?sourceQuery=AI");
    await createNextScheduleDraft(page);
    await page.getByText("Place or move with form", { exact: true }).click();
    const search = page.getByLabel("Find session");
    await expect(search).toBeVisible();
    const notes = page
      .getByTestId("schedule-notes-editor")
      .getByLabel("Schedule notes", { exact: true });
    const correction = "Keep this correction during a session search";
    let unavailable = true;
    await page.route("**/admin/schedule.data*", async (route) => {
      if (!unavailable) return route.continue();
      if (route.request().method() === "GET")
        return route.abort("connectionreset");
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await search.fill("panel");
      await notes.fill(correction);
      await route.fulfill({ response });
    });
    await notes.fill("Before the session search");
    const retry = page.getByRole("button", { name: "Retry schedule refresh" });
    await expect(retry).toBeVisible({ timeout: 7500 });
    await expect
      .poll(() => readStoredDrafts(page), { timeout: 3000 })
      .toContain(correction);
    await expect(page).not.toHaveURL(/sourceQuery=panel/);
    unavailable = false;
    await retry.click();
    await expect(page).toHaveURL(/sourceQuery=panel/);
    await expect(notes).toHaveValue(correction);
    await expect(
      page
        .getByTestId("schedule-notes-editor")
        .getByText("Saved", { exact: true }),
    ).toBeVisible({ timeout: 6000 });
    await page.reload();
    await expect(notes).toHaveValue(correction);
  });

  const selectOwner = (context: BrowserContext) =>
    context.addCookies([
      {
        name: "program_cue_demo_identity",
        value: "owner",
        domain: "127.0.0.1",
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);

  test("a full planner reload after an account switch preserves the original workspace for export", async ({
    page,
    context,
  }) => {
    await waitForInterface(page, "/admin/schedule");
    await createNextScheduleDraft(page);
    const editor = page.getByTestId("schedule-notes-editor");
    const notes = editor.locator("textarea");
    await expect(notes).toBeEditable();
    await expect(
      editor.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await page.route(
      "**/admin/schedule.data*",
      (route) => route.abort("connectionreset"),
      { times: 1 },
    );
    await notes.fill("Unconfirmed original request");
    await expect(
      editor.getByRole("button", { name: "Retry the same save" }),
    ).toBeVisible({ timeout: 7500 });
    await selectOwner(context);
    const correction = "Private correction before full refresh";
    await notes.fill(correction);
    await page
      .getByRole("link", { name: "Schedule planner", exact: true })
      .click();
    const alert = page
      .getByRole("alert")
      .filter({ hasText: "Schedule workspace changed" });
    await expect(
      alert.getByRole("link", { name: /Open current planner/ }),
    ).toBeFocused({ timeout: 3500 });
    await expect(page.locator(".schedule-page")).toHaveAttribute("inert", "");
    await expect(notes).toHaveValue(correction);
    await expect.poll(() => readStoredDrafts(page)).toContain(correction);
    const file = page.waitForEvent("download");
    await alert.getByRole("button", { name: "Export schedule notes" }).click();
    expect(
      JSON.parse(await readFile(await (await file).path(), "utf8")).notes,
    ).toBe(correction);
  });

  for (const change of ["event", "person"] as const) {
    test(`planner retry refuses a different ${change} and retains the original edits`, async ({
      page,
      context,
    }) => {
      if (change === "event") await selectOwner(context);
      await waitForInterface(page, "/admin/schedule");
      await createNextScheduleDraft(page);
      const notes = page
        .getByTestId("schedule-notes-editor")
        .locator("textarea");
      await expect(notes).toBeEditable();
      const correction = "Retained correction during a workspace switch";
      let failed = false;
      await page.route("**/admin/schedule.data*", async (route) => {
        if (failed) return route.continue();
        if (route.request().method() === "GET") {
          failed = true;
          return route.abort("connectionreset");
        }
        const response = await route.fetch();
        await notes.fill(correction);
        await route.fulfill({ response });
      });
      await notes.fill("Before a workspace switch");
      const retry = page.getByRole("button", {
        name: "Retry schedule refresh",
      });
      await expect(retry).toBeVisible({ timeout: 7500 });
      await expect.poll(() => readStoredDrafts(page)).toContain(correction);
      if (change === "event") {
        const other = await context.newPage();
        await waitForInterface(other, "/admin/events/new");
        const token = Date.now();
        await other.getByLabel("Event name").fill(`Planner target ${token}`);
        await other.getByLabel("Public slug").fill(`planner-switch-${token}`);
        await other.getByRole("button", { name: "Create blank event" }).click();
        await expect(other).toHaveURL("/admin/command");
        await other.close();
      } else {
        await selectOwner(context);
      }
      await retry.click();
      await expect(
        page.getByText("Schedule workspace changed", { exact: true }),
      ).toBeVisible({ timeout: 3000 });
      const link = page.getByRole("link", {
        name: "Open current planner in a new tab",
      });
      await expect(link).toBeFocused();
      await expect(retry).toBeHidden();
      await expect(page.locator(".schedule-page")).toHaveAttribute("inert", "");
      await expect(notes).toHaveValue(correction);
      const opened = page.waitForEvent("popup");
      await link.click();
      const current = await opened;
      await expect(
        current.getByRole("heading", { name: "Schedule planner" }),
      ).toBeVisible();
      if (change === "event")
        await expect(
          current.getByRole("button", { name: "Create schedule" }),
        ).toBeVisible();
      await current.close();
      await expect.poll(() => readStoredDrafts(page)).toContain(correction);
    });
  }

  for (const change of ["session saves", "placement moves"]) {
    test(`${change} refresh blocking schedule notifications`, async ({
      page,
    }) => {
      await waitForInterface(page, "/admin/schedule?session=demo-session-1");
      await createNextScheduleDraft(page);
      const editor = page.getByTestId("session-content-editor");
      const title = editor.getByLabel("Title", { exact: true });
      await expect(title).toBeEditable();
      // Model a persisted conflict that the next schedule change will recompute.
      runLocalFixtureCommand([
        "d1",
        "execute",
        "program-cue-db",
        "--command",
        `INSERT INTO schedule_conflicts
        (id, event_id, schedule_version_id, primary_entry_id, conflict_type, severity, fingerprint, details_json)
        SELECT 'obsolete-conflict', v.event_id, v.id, entry.id, 'room', 'blocking', 'obsolete-conflict', '{"message":"Previous room overlap"}'
        FROM schedule_versions v JOIN schedule_entries entry ON entry.schedule_version_id=v.id AND entry.event_id=v.event_id
        WHERE v.status='draft' AND v.event_id='evt-foe-2025' AND entry.session_id='demo-session-1';`,
      ]);
      await page.reload();
      await page.locator("body[data-hydrated='true']").waitFor();
      const bell = page.getByRole("button", {
        name: /operational notifications?$/,
      });
      const warning = page.getByRole("link", {
        name: /Blocking schedule conflicts/,
      });
      await bell.click();
      await expect(warning).toBeVisible();
      await page.keyboard.press("Escape");
      if (change === "session saves") {
        await title.fill("Updated title after room correction");
        await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
          timeout: 7500,
        });
      } else {
        await page
          .getByText("Place or move with form", { exact: true })
          .click();
        const placement = page.locator("form").filter({
          has: page.locator('input[name="intent"][value="place"]'),
        });
        await placement
          .getByRole("combobox", { name: /^Start ·/ })
          .selectOption({ index: 0 });
        await placement
          .getByRole("button", { name: "Move or resize session" })
          .click();
        await expect(
          placement.locator('input[name="scheduleRevision"]'),
        ).toHaveValue("2");
      }
      await expect(page.locator(".schedule-page-stats")).not.toContainText(
        "1 conflict",
      );
      await bell.click();
      await expect(page.getByRole("dialog")).toBeVisible();
      await expect(warning).toBeHidden();
    });
  }

  test("recent commands include both schedule editor saves without a parent reload", async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/schedule?session=demo-session-1");
    await createNextScheduleDraft(page);
    const title = page.getByTestId("session-content-editor");
    const notes = page.getByTestId("schedule-notes-editor");
    await expect(title.getByLabel("Title", { exact: true })).toBeEditable();
    await expect(notes.locator("textarea")).toBeEditable();
    const parentReads: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (
        request.method() === "GET" &&
        url.pathname === "/admin/schedule.data" &&
        url.searchParams.get("_routes")?.includes("routes/admin-layout")
      )
        parentReads.push(request.url());
    });
    for (const [editor, field, value, label] of [
      [
        title,
        title.getByLabel("Title", { exact: true }),
        "Confirmed recent session",
        "session · content · updated",
      ],
      [
        notes,
        notes.locator("textarea"),
        "Confirmed recent notes",
        "schedule · notes · updated",
      ],
    ] as const) {
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      await field.fill(value);
      await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
        timeout: 7500,
      });
      await page
        .getByRole("button", { name: "Search or run a command" })
        .click();
      const dialog = page.getByRole("dialog");
      await expect(dialog.getByText("Recent", { exact: true })).toBeVisible();
      await expect(
        dialog.getByText(label, { exact: true }).first(),
      ).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
    }
    expect(parentReads).toEqual([]);
  });

  test("equivalent query encodings retain a correction during a failed planner refresh", async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/schedule");
    await createNextScheduleDraft(page);
    await expect(page.getByText(/Version \d+ · Draft/)).toBeVisible();
    await waitForInterface(
      page,
      "/admin/schedule?session=demo-session-1&sourceQuery=Some%20notes",
    );
    const notes = page
      .getByTestId("schedule-notes-editor")
      .getByLabel("Schedule notes", { exact: true });
    const correction = "Corrected while the encoded query refreshed";
    let failed = false;
    await page.route("**/admin/schedule.data*", async (route) => {
      if (failed) return route.continue();
      if (route.request().method() === "GET") {
        failed = true;
        return route.abort("connectionreset");
      }
      const response = await route.fetch();
      expect(response.status()).toBe(200);
      await notes.fill(correction);
      await route.fulfill({ response });
    });
    await notes.fill("Before correcting the encoded query");
    const retry = page.getByRole("button", { name: "Retry schedule refresh" });
    await expect(retry).toBeVisible({ timeout: 7500 });
    await expect.poll(() => readStoredDrafts(page)).toContain(correction);
    await retry.click();
    await expect(notes).toHaveValue(correction);
    await expect(
      page
        .getByTestId("schedule-notes-editor")
        .getByText("Saved", { exact: true }),
    ).toBeVisible({ timeout: 7500 });
    await page.reload();
    await expect(notes).toHaveValue(correction);
  });

  for (const rejection of ["connection loss", "revision conflict"]) {
    test(`an overlapping notes save with ${rejection} refreshes the committed session`, async ({
      page,
    }) => {
      await waitForInterface(page, "/admin/schedule?session=demo-session-1");
      await createNextScheduleDraft(page);
      const editor = page.getByTestId("session-content-editor");
      const title = editor.getByLabel("Title", { exact: true });
      const notesEditor = page.getByTestId("schedule-notes-editor");
      const notes = notesEditor.getByLabel("Schedule notes", { exact: true });
      await expect(title).toBeEditable();
      await expect(notes).toBeEditable();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let waiting = false;
      const committed = "Session saved before notes rejection";
      const pending = "Keep the rejected notes";
      await page.route("**/admin/schedule.data*", async (route) => {
        const request = route.request();
        if (request.method() === "GET" && !waiting) {
          waiting = true;
          await held;
          return route.continue();
        }
        if (
          request.method() === "POST" &&
          request.postData()?.includes("intent=save-schedule-notes")
        ) {
          if (rejection === "connection loss")
            return route.abort("connectionreset");
          const response = await route.fetch();
          expect(response.status()).toBe(409);
          return route.fulfill({ response });
        }
        return route.continue();
      });
      try {
        await title.fill(committed);
        await expect.poll(() => waiting, { timeout: 7500 }).toBe(true);
        await notes.fill(pending);
        const rejected =
          rejection === "connection loss"
            ? notesEditor.getByRole("button", { name: "Retry the same save" })
            : notesEditor.getByText("Schedule-notes conflict", { exact: true });
        await expect(rejected).toBeVisible({ timeout: 7500 });
        await expect(editor.getByText("Saved", { exact: true })).toBeVisible();
        await expect(
          page.getByRole("status").filter({ hasText: "Focused session" }),
        ).toContainText(committed, { timeout: 3000 });
        await expect(notes).toHaveValue(pending);
        await expect.poll(() => readStoredDrafts(page)).toContain(pending);
      } finally {
        release();
      }
    });
  }

  test("a failed refresh cancels a placement already in progress", async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/schedule");
    await createNextScheduleDraft(page);
    const card = page.locator(".schedule-entry-draggable").first();
    await expect(card).toHaveAccessibleName(/Move/);
    const placements: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let refreshing = false;
    await page.route("**/admin/schedule.data*", async (route) => {
      const request = route.request();
      if (request.method() === "POST") {
        placements.push(request.url());
        return route.continue();
      }
      if (
        new URL(request.url()).searchParams.get("_routes") !==
        "routes/schedule-planner"
      )
        return route.continue();
      refreshing = true;
      await held;
      return route.abort("connectionreset");
    });
    try {
      await page
        .getByRole("link", { name: "Schedule planner", exact: true })
        .click();
      await expect.poll(() => refreshing).toBe(true);
      await card.press("Space");
      await expect(page.locator(".session-card.is-dragging")).toBeVisible();
      await page.keyboard.press("ArrowRight");
      await expect(page.locator(".schedule-drop.is-over")).toHaveCount(1);
    } finally {
      release();
    }
    await expect(
      page.getByRole("button", { name: "Retry schedule refresh" }),
    ).toBeFocused();
    await page.keyboard.press("Space");
    await expect(page.locator(".session-card.is-dragging")).toBeHidden();
    await expect(
      page.locator('[aria-live="assertive"]').filter({ hasText: "Cancelled." }),
    ).toHaveCount(1);
    expect(placements).toEqual([]);
    await page.unroute("**/admin/schedule.data*");
    await page.getByRole("button", { name: "Retry schedule refresh" }).click();
    await expect(page.locator(".schedule-page")).not.toHaveAttribute(
      "inert",
      "",
    );
    await card.press("Space");
    await expect(page.locator(".session-card.is-dragging")).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(page.locator(".schedule-drop.is-over")).toHaveCount(1);
    const placement = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/admin/schedule.data",
    );
    await page.keyboard.press("Space");
    expect((await placement).ok()).toBeTruthy();
    await expectStatus(page, "Session placed");
  });

  test("the current planner link keeps pending edits when the same URL fails", async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/schedule");
    await createNextScheduleDraft(page);
    await expect(page).toHaveURL("/admin/schedule");
    const editor = page.getByTestId("schedule-notes-editor");
    const notes = editor.getByLabel("Schedule notes", { exact: true });
    await expect(notes).toBeEditable();
    await expect(
      editor.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    const text = "Unsaved notes when reopening this page";
    let failed = false;
    await page.route("**/admin/schedule.data*", async (route) => {
      const r = route.request();
      if (
        !failed &&
        r.method() === "GET" &&
        new URL(r.url()).searchParams.get("_routes") ===
          "routes/schedule-planner"
      ) {
        failed = true;
        return route.abort("connectionreset");
      }
      return route.continue();
    });
    await notes.fill(text);
    await page
      .getByRole("link", { name: "Schedule planner", exact: true })
      .click();
    await expect.poll(() => failed).toBe(true);
    const retry = page.getByRole("button", { name: "Retry schedule refresh" });
    await expect(retry).toBeVisible({ timeout: 3000 });
    await expect(notes).toHaveValue(text);
    await expect.poll(() => readStoredDrafts(page)).toContain(text);
    const exportNotes = page
      .getByRole("alert")
      .getByRole("button", { name: "Export schedule notes" });
    await expect(exportNotes).toBeVisible();
    const file = page.waitForEvent("download");
    await exportNotes.click();
    expect(
      JSON.parse(await readFile(await (await file).path(), "utf8")).notes,
    ).toBe(text);
    await retry.click();
    await expect(exportNotes).toBeHidden();
    await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
      timeout: 7500,
    });
    await page.reload();
    await expect(notes).toHaveValue(text);
  });

  async function updatePlannerEvent(page: Page) {
    // Establish an event revision with an older valid predecessor.
    await waitForInterface(page, "/admin/event");
    await openRecordPanel(page, "Programme tracks");
    await page
      .getByRole("textbox", {
        name: "Leadership track name",
        exact: true,
      })
      .fill("Renamed before the schedule change");
    await page.getByRole("button", { name: "Save event" }).click();
    await expect(
      page.getByText("Event settings saved.", { exact: true }),
    ).toBeVisible();
  }
  async function sendPlannerRead(
    route: Route,
    change:
      | "older event"
      | "older event and newer schedule"
      | "newer event"
      | "newer policy",
    captured?: APIResponse,
  ) {
    const response = captured ?? (await route.fetch());
    const envelope = JSON.parse(await response.text());
    const eventKey = `_${envelope.indexOf("event")}`;
    const policyKey = `_${envelope.indexOf("policyRevision")}`;
    const record = envelope.find(
      (item: unknown) =>
        item &&
        typeof item === "object" &&
        eventKey in item &&
        policyKey in item,
    );
    const event = envelope[record[eventKey]];
    const version = envelope[record[`_${envelope.indexOf("version")}`]];
    const revision = `_${envelope.indexOf("revision")}`;
    if (change === "newer event" || change === "newer policy") {
      const target = change === "newer event" ? event : record;
      const key = change === "newer event" ? revision : policyKey;
      // This response predates the session save, which increments the
      // event revision itself. Model one further event or policy change.
      const next = envelope[target[key]] + (change === "newer event" ? 2 : 1);
      target[key] = envelope.length;
      envelope.push(next);
    } else {
      expect(envelope[event[revision]]).toBeGreaterThan(1);
      event[revision] = envelope.length;
      envelope.push(1);
    }
    if (change === "older event and newer schedule") {
      const next = envelope[version[revision]] + 1;
      version[revision] = envelope.length;
      envelope.push(next);
    }
    await route.fulfill({
      response,
      body: `${JSON.stringify(envelope)}\n`,
    });
  }
  async function updateSchedulePolicies(
    page: Page,
    changes: Record<string, string>,
  ) {
    // The conflict-free demo hides the policy controls. Change the policy
    // through the schedule action using the current policy revision.
    const policies = await page
      .locator("#schedule-validation form")
      .evaluate((form: HTMLFormElement) =>
        Object.fromEntries(
          Array.from(new FormData(form), ([name, value]) => [
            name,
            String(value),
          ]),
        ),
      );
    const update = await page.request.post("/admin/schedule.data", {
      headers: { origin: e2eOrigin },
      form: { ...policies, ...changes },
    });
    expect(update.status()).toBe(200);
  }

  for (const reason of [
    "automatic recovery",
    "manual retry",
    "newer event",
    "newer policy",
  ] as const) {
    test(`a planner read older than the confirmed editor save keeps editing paused (${reason})`, async ({
      page,
      browser,
    }) => {
      const staleAgain = reason !== "automatic recovery";
      const path = "/admin/schedule?session=demo-session-1";
      await waitForInterface(page, path);
      await createNextScheduleDraft(page);
      const editor = page.getByTestId("session-content-editor");
      const input = editor.getByLabel("Title", { exact: true });
      await expect(input).toBeEditable();
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const earlier = await page.request.get(
        "/admin/schedule.data?session=demo-session-1&_routes=routes%2Fschedule-planner",
      );
      expect(earlier.status()).toBe(200);
      const title = "Confirmed title after stale planner read";
      let reads = 0;
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route("**/admin/schedule.data*", async (route) => {
        const request = route.request();
        if (
          request.method() === "GET" &&
          new URL(request.url()).searchParams.get("_routes") ===
            "routes/schedule-planner"
        ) {
          reads++;
          if (reads === 1) {
            // The first stale response can already have observed later
            // settings, even though its schedule predates the save.
            if (reason === "newer event" || reason === "newer policy")
              return sendPlannerRead(route, reason, earlier);
            return route.fulfill({ response: earlier });
          }
          await held;
          if (reason === "manual retry" && reads === 2)
            return route.fulfill({ response: earlier });
        }
        return route.continue();
      });
      try {
        await input.fill(title);
        await expect.poll(() => reads, { timeout: 7500 }).toBe(2);
        await expect(page.locator(".schedule-page")).toHaveAttribute(
          "inert",
          "",
        );
        await expect(input).toHaveValue(title);
      } finally {
        release();
      }
      if (staleAgain) {
        const retry = page.getByRole("button", {
          name: "Retry schedule refresh",
        });
        await expect(retry).toBeEnabled();
        await expect(page.locator(".schedule-page")).toHaveAttribute(
          "inert",
          "",
        );
        await expect(input).toHaveValue(title);
        expect(reads).toBe(2);
        if (reason === "newer event") {
          const remote = await browser.newPage({
            baseURL: e2eOrigin,
            storageState: await page.context().storageState(),
          });
          try {
            await updatePlannerEvent(remote);
          } finally {
            await remote.close();
          }
        } else if (reason === "newer policy") {
          await updateSchedulePolicies(page, { speakerAction: "block" });
        }
        await retry.click();
      }
      await expect(page.locator(".schedule-page")).not.toHaveAttribute(
        "inert",
        "",
      );
      await expect(
        page.getByRole("status").filter({ hasText: "Focused session" }),
      ).toContainText(title);
      await expect(input).toHaveValue(title);
      expect(reads).toBe(staleAgain ? 3 : 2);
    });
  }

  test("Back to a client-only planner search reloads after a failed refresh", async ({
    page,
  }) => {
    const path = "/admin/schedule?sourceQuery=AI";
    await waitForInterface(page, path);
    await createNextScheduleDraft(page);
    const notes = page.getByTestId("schedule-notes-editor").locator("textarea");
    await expect(notes).toBeEditable();
    const planner = page.getByRole("link", {
      name: "Schedule planner",
      exact: true,
    });
    await planner.click();
    await expect(page).toHaveURL("/admin/schedule");
    await expect(
      page
        .getByTestId("schedule-notes-editor")
        .getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    let reads = 0;
    await page.route("**/admin/schedule.data*", async (route) => {
      const request = route.request();
      if (
        request.method() === "GET" &&
        new URL(request.url()).searchParams.get("_routes") ===
          "routes/schedule-planner"
      ) {
        reads++;
        if (reads === 1) return route.abort("connectionreset");
      }
      return route.continue();
    });
    const text = "Unsaved correction across search history";
    await notes.fill(text);
    await planner.click();
    const retry = page.getByRole("button", { name: "Retry schedule refresh" });
    await expect(retry).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(path);
    await expect(retry).toBeHidden();
    await expect(notes).toHaveValue(text);
    await expect(notes).toBeEditable();
    expect(reads).toBeGreaterThanOrEqual(2);
    await page.goForward();
    await expect(page).toHaveURL("/admin/schedule");
    await expect(notes).toHaveValue(text);
  });

  test("Back restores a successfully loaded planner after a failed refresh", async ({
    page,
  }) => {
    const path = "/admin/schedule?session=demo-session-1";
    await waitForInterface(page, path);
    await createNextScheduleDraft(page);
    await page.getByRole("link", { name: "Clear focus" }).click();
    await expect(page).toHaveURL("/admin/schedule");
    const notes = page
      .getByTestId("schedule-notes-editor")
      .getByLabel("Schedule notes", { exact: true });
    await expect(notes).toBeEditable();
    let fail = true;
    await page.route("**/admin/schedule.data*", async (route) => {
      const r = route.request();
      if (r.method() === "POST") {
        const response = await route.fetch();
        await notes.fill("Correction retained across Back and Forward");
        return route.fulfill({ response });
      }
      if (
        fail &&
        new URL(r.url()).searchParams.get("_routes") ===
          "routes/schedule-planner"
      )
        return route.abort("connectionreset");
      return route.continue();
    });
    await notes.fill("Initial save");
    const retry = page.getByRole("button", { name: "Retry schedule refresh" });
    await expect(retry).toBeVisible({ timeout: 7500 });
    fail = false;
    await page.goBack();
    await expect(page).toHaveURL(path);
    await expect(notes).toHaveValue(
      "Correction retained across Back and Forward",
    );
    await expect(retry).toBeHidden();
    await page.goForward();
    await expect(page).toHaveURL("/admin/schedule");
    await expect(notes).toHaveValue(
      "Correction retained across Back and Forward",
    );
  });

  test("history navigation to an archived session reports a missing page", async ({
    page,
    browser,
  }) => {
    const title = "Archive this previously focused session";
    await addUnscheduledSession(page, title);
    const path = `/admin/schedule?session=${new URL(page.url()).searchParams.get("session")}`;
    await waitForInterface(page, path);
    await page.getByRole("link", { name: "Clear focus" }).click();
    await expect(page).toHaveURL("/admin/schedule");
    const remote = await browser.newPage({
      baseURL: e2eOrigin,
      storageState: await page.context().storageState(),
    });
    try {
      await archiveUnscheduledSession(remote, title);
    } finally {
      await remote.close();
    }
    await page.goBack();
    await expect(page).toHaveURL(path);
    await expect(
      page.getByRole("heading", { name: "Page not found" }),
    ).toBeVisible({ timeout: 4000 });
    await expect(page.getByText("Linked session unavailable")).toBeHidden();
    await page.goForward();
    await expect(page).toHaveURL("/admin/schedule");
    await expect(page.getByTestId("schedule-notes-editor")).toBeVisible();
  });

  async function openTwoSessionEditors(page: Page) {
    await addUnscheduledSession(page, "An additional unscheduled session");
    await waitForInterface(page, "/admin/schedule");
    await createNextScheduleDraft(page);
    const editor = page.getByTestId("session-content-editor");
    const field = editor.getByLabel("Title");
    await expect(field).toBeEditable();
    const sources = page.locator(".schedule-session-source");
    const first = sources.first();
    const second = sources.nth(1);
    const initial = await first.locator("strong").innerText();
    const other = await second.locator("strong").innerText();
    await first.click();
    await expect(field).toHaveValue(initial);
    await expect(
      editor.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    return { editor, field, sources, first, second, initial, other };
  }

  test("restoring a background session keeps its edits on reselection", async ({
    page,
    context,
  }) => {
    const { editor, field, first, second, initial, other } =
      await openTwoSessionEditors(page);
    const remote = await context.newPage();
    await waitForInterface(remote, "/admin/schedule");
    await remote.locator(".schedule-session-source").first().click();
    const remoteTitle = remote
      .getByTestId("session-content-editor")
      .getByLabel("Title");
    await expect(remoteTitle).toHaveValue(initial);
    await expect(
      remote.getByText("Checking recovery…", { exact: true }),
    ).toHaveCount(0);
    await context.setOffline(true);
    const copy = "Title restored in the background";
    await remoteTitle.fill(copy);
    await expect.poll(() => readStoredDrafts(page)).toContain(copy);
    await expect(
      editor.getByRole("button", { name: "Restore local edits" }),
    ).toBeVisible();
    await field.fill("Other edits before switching sessions");
    await second.click();
    await expect(field).toHaveValue(other);
    const background = page.getByRole("region", {
      name: `Recover edits for ${initial}`,
    });
    await background
      .getByRole("button", { name: "Restore local edits" })
      .click();
    await expect(background.getByText(copy, { exact: true })).toBeVisible({
      timeout: 3000,
    });
    await expect(field).toHaveValue(other);
    await first.click();
    await expect(field).toHaveValue(copy);
    await expect(
      editor.getByRole("button", { name: "Restore local edits" }),
    ).toBeHidden();
    await remote.close();
    await context.setOffline(false);
    await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
      timeout: 7500,
    });
    await page.reload();
    await page
      .locator(".schedule-session-source")
      .filter({ hasText: copy })
      .click();
    await expect(field).toHaveValue(copy);
  });

  test("autosave preserves the focused schedule card and room board scroll", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1550, height: 620 });
    await waitForInterface(page, "/admin/schedule");
    await createNextScheduleDraft(page);
    await expect(page.getByText(/Version \d+ · Draft/)).toBeVisible();
    await waitForInterface(page, "/admin/schedule?session=demo-session-3");
    const board = page.locator(".schedule-room-scroll");
    const card = board.locator("#schedule-session-demo-session-3");
    await expect(card).toBeFocused();
    const top = await board.evaluate((element) => element.scrollTop);
    expect(top).toBeGreaterThan(0);
    const editor = page.getByTestId("schedule-notes-editor");
    const notes = editor.getByLabel("Schedule notes", { exact: true });
    await notes.fill("Do not scroll the operator back to the first time slot");
    await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
      timeout: 7500,
    });
    await expect(notes).toBeFocused();
    expect(await board.evaluate((element) => element.scrollTop)).toBe(top);
    expect(
      await card.evaluate((element) => {
        const scroll = element
          .closest(".schedule-room-scroll")!
          .getBoundingClientRect();
        const bounds = element.getBoundingClientRect();
        return bounds.bottom > scroll.top && bounds.top < scroll.bottom;
      }),
    ).toBe(true);
  });

  for (const outcome of ["rejection", "delivery warning"] as const) {
    test(`a background session keeps a ${outcome} visible after switching`, async ({
      page,
    }) => {
      const { editor, field, sources, second, initial, other } =
        await openTwoSessionEditors(page);
      const rejected = outcome === "rejection";
      const sent = rejected ? "" : "Saved session awaiting a delivery result";
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const statuses: number[] = [];
      await page.route("**/admin/schedule.data*", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        const response = await route.fetch();
        statuses.push(response.status());
        if (statuses.length === 1) {
          await held;
          if (!rejected)
            return route.fulfill({
              response,
              status: 207,
              body: withDeliveryWarning(await response.text()),
            });
        }
        await route.fulfill({ response });
      });
      try {
        await field.fill(sent);
        await expect
          .poll(() => statuses, { timeout: 8000 })
          .toEqual([rejected ? 422 : 200]);
        await second.click();
        await expect(field).toHaveValue(other);
      } finally {
        release();
      }
      const title = rejected ? initial : sent;
      const result = page.getByRole("region", {
        name: `${rejected ? "Recover edits" : "Save result"} for ${title}`,
        exact: true,
      });
      const text = rejected
        ? "Save rejected"
        : "Test-only follow-up delivery failed.";
      await expect(result.getByText(text, { exact: true })).toBeVisible({
        timeout: 4000,
      });
      await expect(editor.getByText(text, { exact: true })).toBeHidden();
      await expect(field).toHaveValue(other);
      if (!rejected) {
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        await result.getByRole("button", { name: "Dismiss warning" }).click();
        await expect(result).toBeHidden();
        expect(statuses).toEqual([200]);
        return;
      }
      await expect.poll(() => countDraftCopies(page)).toBe(1);
      await sources.filter({ hasText: initial }).click();
      await expect(field).toHaveValue(sent);
      await expect(
        editor.getByRole("alert").getByText("Save rejected", { exact: true }),
      ).toBeVisible();
      await field.fill("Corrected after background rejection");
      await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
        timeout: 7500,
      });
      expect(statuses).toEqual([422, 200]);
      await expect.poll(() => countDraftCopies(page)).toBe(0);
    });
  }

  for (const failure of [false, true]) {
    test(`a reverted background session retires its rejected copy ${failure ? "after a cleanup retry" : "on rejection"}`, async ({
      page,
    }) => {
      const { editor, field, first, second, initial, other } =
        await openTwoSessionEditors(page);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let pending = false;
      await page.route("**/admin/schedule.data*", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        pending = true;
        await held;
        await route.fulfill({
          status: 422,
          contentType: "text/x-script",
          headers: { "X-Remix-Response": "yes" },
          body: failedScheduleSave(
            "save-session-content",
            "Schedule save rejected",
            false,
          ),
        });
      });
      try {
        await field.fill("Title abandoned while saving");
        await expect.poll(() => pending, { timeout: 7500 }).toBe(true);
        await field.fill(initial);
        await second.click();
        await expect(field).toHaveValue(other);
        if (failure) await failNextDraftDelete(page);
      } finally {
        release();
      }
      if (failure) {
        const retry = page.getByRole("button", { name: "Retry recovery" });
        await expect(retry).toBeVisible({ timeout: 3500 });
        await retry.click();
        await expect(retry).toBeHidden();
      }
      await expect
        .poll(() => countDraftCopies(page), { timeout: 3500 })
        .toBe(0);
      await expect(field).toHaveValue(other);
      await first.click();
      await expect(field).toHaveValue(initial);
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      await expect(
        editor.getByRole("button", { name: "Restore local edits" }),
      ).toBeHidden();
    });
  }
  test("a background session keeps cleanup retry until the acknowledged copy is gone", async ({
    page,
  }) => {
    const { editor, field, sources, second, other } =
      await openTwoSessionEditors(page);
    const committed = "Committed session pending local cleanup";
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let saved = false;
    await page.route(
      "**/admin/schedule.data*",
      async (route) => {
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        saved = true;
        await held;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    try {
      await field.fill(committed);
      await expect.poll(() => saved, { timeout: 7500 }).toBe(true);
      await expect.poll(() => readStoredDrafts(page)).toContain(committed);
      await second.click();
      await expect(field).toHaveValue(other);
      await failNextDraftDelete(page);
    } finally {
      release();
    }
    const background = page.getByRole("region", {
      name: `Recover edits for ${committed}`,
    });
    await expect(
      background.getByText(/previous browser copy could not be removed/),
    ).toBeVisible({ timeout: 4500 });
    await expect.poll(() => countDraftCopies(page)).toBe(1);
    await background.getByRole("button", { name: "Retry recovery" }).click();
    await expect.poll(() => countDraftCopies(page)).toBe(0);
    await expect(background).toBeHidden();
    await expect(field).toHaveValue(other);
    await sources.filter({ hasText: committed }).click();
    await expect(field).toHaveValue(committed);
    await expect(
      editor.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await expect(
      editor.getByRole("button", { name: "Restore local edits" }),
    ).toBeHidden();
  });

  test("a background session rebases a saved correction before closing", async ({
    page,
  }) => {
    const { editor, field, sources, second, other } =
      await openTwoSessionEditors(page);
    const sent = "Title committed on the server";
    const correction = "Later title retained in this browser";
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let acknowledged = false;
    await page.route(
      "**/admin/schedule.data*",
      async (route) => {
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        acknowledged = true;
        await held;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const revision = async () =>
      JSON.parse(await readStoredDrafts(page))[0]?.serverRevision;
    let before: string;
    try {
      await field.fill(sent);
      await expect.poll(() => acknowledged, { timeout: 7500 }).toBe(true);
      await field.fill(correction);
      await expect.poll(() => readStoredDrafts(page)).toContain(correction);
      before = await revision();
      expect(before).toBeTruthy();
      await second.click();
      await expect(field).toHaveValue(other);
    } finally {
      release();
    }
    const source = sources.filter({ hasText: sent });
    await expect(source).toBeVisible();
    await expect.poll(revision, { timeout: 3500 }).not.toBe(before);
    await expect.poll(() => readStoredDrafts(page)).toContain(correction);
    await expect(
      page.getByRole("region", { name: /^Recover edits for/ }),
    ).toBeHidden();
    await source.click();
    await editor.getByRole("button", { name: "Restore local edits" }).click();
    await expect(field).toHaveValue(correction);
    await expect(
      editor.getByRole("button", { name: "Save my version" }),
    ).toBeHidden();
    await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
      timeout: 7500,
    });
    await page.reload();
    await sources.filter({ hasText: correction }).click();
    await expect(field).toHaveValue(correction);
  });

  test("a background session keeps its recovery copy after a superseded acknowledgement", async ({
    page,
    browser,
  }) => {
    const { editor, field, sources, second, other } =
      await openTwoSessionEditors(page);
    const history = await editor
      .getByRole("link", { name: "Review history" })
      .getAttribute("href");
    const id = history?.split("/").at(-1);
    expect(id).toBeTruthy();
    const local = "Original title awaiting acknowledgement";
    const latest = "Title saved by a second administrator";
    let release!: () => void;
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    let committed!: () => void;
    const saved = new Promise<void>((resolve) => {
      committed = resolve;
    });
    await page.route(
      "**/admin/schedule.data*",
      async (route) => {
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        committed();
        await resume;
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    const remote = await browser.newPage({
      baseURL: e2eOrigin,
      storageState: await page.context().storageState(),
    });
    try {
      await field.fill(local);
      await saved;
      await second.click();
      await expect(field).toHaveValue(other);
      await waitForInterface(remote, `/admin/schedule?session=${id}`);
      const remoteEditor = remote.getByTestId("session-content-editor");
      await expect(remoteEditor.getByLabel("Title")).toHaveValue(local);
      await expect(
        remoteEditor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const remoteSave = remote.waitForResponse(
        (r) =>
          r.url().includes("/admin/schedule.data") &&
          r.request().method() === "POST",
      );
      await remoteEditor.getByLabel("Title").fill(latest);
      expect((await remoteSave).status()).toBe(200);
      await expect(
        remoteEditor.getByText("Saved", { exact: true }),
      ).toBeVisible({ timeout: 10000 });
    } finally {
      await remote.close();
      release();
    }
    await expect(sources.filter({ hasText: latest })).toBeVisible();
    await expect(field).toHaveValue(other);
    await page.reload();
    await sources.filter({ hasText: latest }).click();
    await expect(field).toHaveValue(latest);
    const restore = editor.getByRole("button", { name: "Restore local edits" });
    await expect(restore).toBeEnabled({ timeout: 3000 });
    await restore.click();
    await expect(field).toHaveValue(local);
    await expect(
      editor.getByRole("button", { name: "Save my version" }),
    ).toBeEnabled();
  });

  for (const correct of [false, true]) {
    test(`switching sessions preserves the retry key ${correct ? "with a correction" : "without a correction"}`, async ({
      page,
    }) => {
      const { editor, field, sources, first, second, initial, other } =
        await openTwoSessionEditors(page);
      const requests: string[] = [];
      await page.route("**/admin/schedule.data*", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        requests.push(route.request().postData() ?? "");
        if (requests.length > 1) return route.continue();
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        await route.abort("connectionreset");
      });
      const submitted = "Acknowledgement lost while switching";
      const finalTitle = correct ? initial : submitted;
      await field.fill(submitted);
      const retry = editor.getByRole("button", { name: "Retry the same save" });
      await expect(retry).toBeVisible({ timeout: 10000 });
      if (correct) await field.fill(initial);
      await expect
        .poll(
          async () =>
            JSON.parse(await readStoredDrafts(page))[0]?.payload.title,
        )
        .toBe(finalTitle);
      await second.click();
      await expect(field).toHaveValue(other);
      await expect(
        page.getByText("Save unconfirmed. Select this session again to retry."),
      ).toBeVisible();
      await first.click();
      await expect(retry).toBeEnabled({ timeout: 2500 });
      await expect(field).toHaveValue(finalTitle);
      expect(requests).toHaveLength(1);
      await retry.click();
      if (correct) {
        await expect(confirmDialog(page)).toContainText(initial);
        await acceptConfirm(page);
      }
      await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
        timeout: 10000,
      });
      expect(requests[1]).toBe(requests[0]);
      expect(requests).toHaveLength(correct ? 3 : 2);
      if (correct) {
        const correction = new URLSearchParams(requests[2]);
        expect(correction.get("title")).toBe(initial);
        expect(correction.get("idempotencyKey")).not.toBe(
          new URLSearchParams(requests[0]).get("idempotencyKey"),
        );
      }
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await page.reload();
      await sources.filter({ hasText: finalTitle }).click();
      await expect(field).toHaveValue(finalTitle);
    });
  }

  test("switching sessions lets an issued browser write finish", async ({
    page,
  }) => {
    const { editor, field, sources, first, second, other } =
      await openTwoSessionEditors(page);
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 2000));
    const updated = "Pending title before switching sessions";
    await page.evaluate(delayNextRecoveryOpen);
    await field.fill(updated);
    await page.clock.fastForward(700);
    await expect(
      editor.getByText("Saving recovery…", { exact: true }),
    ).toBeVisible();
    await second.click();
    await expect(field).toHaveValue(other);
    await page.evaluate(() =>
      window.dispatchEvent(new Event("resume-recovery")),
    );
    await expect
      .poll(() => readStoredDrafts(page), { timeout: 3000 })
      .toContain(updated);
    await expect(field).toHaveValue(other);
    await first.click();
    await editor.getByRole("button", { name: "Restore local edits" }).click();
    await expect(field).toHaveValue(updated);
    await page.clock.resume();
    await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
      timeout: 10000,
    });
    await page.reload();
    await sources.filter({ hasText: updated }).click();
    await expect(field).toHaveValue(updated);
  });

  for (const timing of [
    "notes refresh",
    "save",
    "concurrent revision",
    "placement refresh",
    "unresolved copy",
    "discard copy",
  ]) {
    test(`an archived session preserves unsaved content during ${timing}`, async ({
      page,
      browser,
    }) => {
      test.slow();
      const title = "Session awaiting an archive decision";
      await addUnscheduledSession(page, title);
      const path = `/admin/schedule?session=${new URL(page.url()).searchParams.get("session")}`;
      await waitForInterface(page, path);
      await createNextScheduleDraft(page);
      const editor = page.getByTestId("session-content-editor");
      const field = editor.getByLabel("Title");
      await expect(field).toBeEditable();
      await expect(field).toHaveValue(title);
      const notes = page.getByTestId("schedule-notes-editor");
      const next = "Content to export after archive";
      const pendingCopy =
        timing === "unresolved copy" || timing === "discard copy";
      const placementRefresh = timing === "placement refresh" || pendingCopy;
      if (pendingCopy) {
        await expect(
          editor.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        await page.clock.install();
        await page.clock.pauseAt(new Date(Date.now() + 2000));
        await field.fill(next);
        await page.clock.fastForward(700);
        await expect(
          editor.getByText("Saved locally", { exact: true }),
        ).toBeVisible();
        await page.reload();
        await page.clock.resume();
        await expect(
          editor.getByRole("button", { name: "Restore local edits" }),
        ).toBeEnabled();
      }
      const remote = await browser.newPage({
        baseURL: e2eOrigin,
        storageState: await page.context().storageState(),
      });
      try {
        if (timing !== "save") {
          await waitForInterface(remote, path);
          const other = remote.getByTestId("schedule-notes-editor");
          await expect(
            other.getByText("Checking recovery…", { exact: true }),
          ).toBeHidden();
          await other
            .getByLabel("Schedule notes")
            .fill("Revised by another administrator");
          await expect(other.getByText("Saved", { exact: true })).toBeVisible({
            timeout: 10000,
          });
        }
        if (timing === "notes refresh") {
          await notes
            .getByLabel("Schedule notes")
            .fill("Notes awaiting comparison");
          await expect(
            notes.getByRole("button", { name: "Load server notes" }),
          ).toBeEnabled({ timeout: 10000 });
        }
        await archiveUnscheduledSession(remote, title);
      } finally {
        await remote.close();
      }
      const placement = page
        .locator("form")
        .filter({ has: page.locator('input[name="intent"][value="place"]') });
      if (placementRefresh) {
        await page
          .getByText("Place or move with form", { exact: true })
          .click();
        await placement
          .getByRole("combobox", { name: /^Start ·/ })
          .selectOption({ index: 0 });
      }
      if (timing === "notes refresh" || timing === "placement refresh") {
        await page.clock.install();
        await page.clock.pauseAt(new Date(Date.now() + 2000));
      }
      if (!pendingCopy) await field.fill(next);
      if (placementRefresh) {
        const refresh = page.waitForResponse(
          (r) =>
            r.request().method() === "GET" &&
            r.url().includes("/admin/schedule.data"),
        );
        await page
          .getByRole("button", { name: "Place session", exact: true })
          .click();
        expect((await refresh).status()).toBe(200);
        if (!pendingCopy) await page.clock.resume();
        await expect(
          page.getByText("Linked session unavailable"),
        ).toBeVisible();
        expect((await page.request.get(path)).status()).toBe(404);
        // No second click should be needed to activate the displayed option.
        await expect(
          placement.getByRole("button", {
            name: /^(Place session|Move or resize session)$/,
          }),
        ).toBeEnabled({ timeout: 3000 });
        const selected = placement.locator(
          'select[name="sessionId"] option:checked',
        );
        await expect(field).toBeEditable();
        await expect(selected).toContainText(`${await field.inputValue()} · `);
        await expect(field).not.toHaveValue(title);
      } else if (timing === "notes refresh") {
        await notes.getByRole("button", { name: "Load server notes" }).click();
        await expect(confirmDialog(page)).toBeVisible();
        await dismissConfirm(page);
        await page.clock.resume();
      }
      const recovery = page.getByRole("region", {
        name: `Recover edits for ${title}`,
      });
      if (placementRefresh) {
        const source = page.locator(".schedule-session-source").first();
        const other = await source.locator("strong").innerText();
        await source.click();
        await expect(field).toHaveValue(other, { timeout: 3000 });
        await expect(field).toBeEditable();
        await expect(page.getByTestId("session-content-preview")).toContainText(
          other,
        );
        await expect(
          editor.getByRole("link", { name: "Review history" }),
        ).not.toHaveAttribute(
          "href",
          `/admin/content/sessions/${new URL(page.url()).searchParams.get("session")}`,
        );
        if (pendingCopy) {
          await expect(
            page.getByRole("button", { name: "Restore local edits" }),
          ).toBeEnabled({ timeout: 2000 });
          if (timing === "discard copy") {
            await recovery
              .getByRole("button", { name: "Discard recovery copy" })
              .click();
            await expect(recovery).toBeHidden();
            await expect.poll(() => countDraftCopies(page)).toBe(0);
            await expect(field).toHaveValue(other);
            return;
          }
          await recovery
            .getByRole("button", { name: "Restore local edits" })
            .click();
        }
        await expect(recovery).toContainText(next);
        await expect(
          recovery.getByRole("link", { name: "Review history" }),
        ).toHaveCount(0);
        const download = page.waitForEvent("download");
        await recovery
          .getByRole("button", { name: "Export local edits" })
          .click();
        expect(
          JSON.parse(await readFile(await (await download).path(), "utf8"))
            .title,
        ).toBe(next);
        await expect(field).toHaveValue(other);
        return;
      }
      if (timing !== "notes refresh") {
        await expect(page.getByText("Linked session unavailable")).toBeVisible({
          timeout: 10000,
        });
        await expect(
          page.locator(".schedule-session-source").filter({ hasText: title }),
        ).toHaveCount(0);
        await expect(
          recovery.getByRole("link", { name: /Open current planner/ }),
        ).toBeVisible();
        await expect(
          recovery.getByRole("button", { name: "Retry the same save" }),
        ).toHaveCount(0);
      }
      await expect(recovery).toContainText(next);
      await expect.poll(() => readStoredDrafts(page)).toContain(next);
      const download = page.waitForEvent("download");
      await recovery
        .getByRole("button", { name: "Export local edits" })
        .click();
      expect(
        JSON.parse(await readFile(await (await download).path(), "utf8")).title,
      ).toBe(next);
    });
  }

  test("a blocking duration conflict permits a corrected session save", async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/schedule?session=demo-session-1");
    await createNextScheduleDraft(page);
    await updateSchedulePolicies(page, { speakerAction: "block" });
    await page.reload();
    await page.locator("body[data-hydrated=true]").waitFor();
    const editor = page.getByTestId("session-content-editor");
    const duration = editor.getByLabel("Duration (minutes)");
    const title = editor.getByLabel("Title", { exact: true });
    await expect(duration).toBeEditable();
    await expect(
      editor.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    const original = await duration.inputValue();
    const conflict = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes("/admin/schedule.data"),
    );
    await duration.fill("480");
    expect((await conflict).status()).toBe(409);
    await expect(
      editor.getByRole("alert").getByText("Save rejected"),
    ).toBeVisible();
    await expect(
      editor.getByRole("button", { name: "Retry the same save" }),
    ).toHaveCount(0);
    await duration.fill(original);
    await title.fill("Corrected after a blocking conflict");
    await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
      timeout: 10000,
    });
    await page.reload();
    await expect(title).toHaveValue("Corrected after a blocking conflict");
    await expect(duration).toHaveValue(original);
  });

  async function checkTrackRetry(
    page: Page,
    earlier: string,
    current: string | null,
  ) {
    await waitForInterface(page, "/admin/schedule?session=demo-session-1");
    await createNextScheduleDraft(page);
    const editor = page.getByTestId("session-content-editor");
    const track = editor.getByLabel("Track");
    await expect(track).toBeEnabled();
    const labels = await track.locator("option").allTextContents();
    expect(new Set(labels).size).toBe(labels.length);
    await expect(
      editor.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    let posts = 0;
    await page.route("**/admin/schedule.data*", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      posts++;
      if (posts !== 1) return route.continue();
      await track.selectOption(current ? { label: current } : "");
      await route.fulfill({
        status: 503,
        contentType: "text/x-script",
        headers: { "X-Remix-Response": "yes" },
        body: failedScheduleSave("save-session-content", "Save interrupted"),
      });
    });
    const preview = page.getByTestId("session-content-preview");
    await preview.getByRole("button", { name: "Session detail" }).click();
    const detailTrack = preview
      .locator("div")
      .filter({ has: page.locator("dt", { hasText: /^Track$/ }) })
      .last()
      .locator("dd");
    await track.selectOption({ label: earlier });
    await expect(detailTrack).toHaveText(earlier);
    await editor.getByRole("button", { name: "Retry the same save" }).click();
    await expect(detailTrack).toHaveText(current ?? "No track (unassigned)");
    const dialog = confirmDialog(page);
    await expect(dialog).toContainText(`Earlier save — Track “${earlier}”`);
    await expect(dialog).toContainText(
      `Current edit — ${current ? `Track “${current}”` : "No track (unassigned)"}`,
    );
    await dismissConfirm(page);
    expect(posts).toBe(1);
  }

  test("a retry distinguishes imported tracks sharing a name", async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/operations?panel=imports");
    await page.getByLabel("Record type").selectOption("tracks");
    await page.getByLabel("CSV file").setInputFiles({
      name: "tracks.csv",
      mimeType: "text/csv",
      buffer: Buffer.from(
        [
          "slug,name,colour,position,exclusive,public",
          "community-east,Community,,50,false,true",
          "community-west,Community,,51,false,true",
          "community-extra,Community (community-east),,52,false,true",
          "named-unassigned,No track (unassigned),,53,false,true",
        ].join("\n"),
      ),
    });
    await page.getByRole("button", { name: "Preview import" }).click();
    await page.getByRole("button", { name: "Confirm import" }).click();
    await acceptConfirm(page);
    await expectStatus(page, /Imported 4 tracks records/);
    await checkTrackRetry(
      page,
      "Community — community-east",
      "Community (community-east) — community-extra",
    );
  });

  test("a retry distinguishes an assigned track named No track from no assignment", async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/event");
    await openRecordPanel(page, "Programme tracks");
    const name = page.getByLabel("New track");
    await name.fill("No track");
    await name.press("Enter");
    await page.getByRole("button", { name: "Save event" }).click();
    await expect(
      page.getByText("Event settings saved.", { exact: true }),
    ).toBeVisible();
    await checkTrackRetry(page, "No track", null);
  });

  for (const timing of ["before", "after"]) {
    test(`a title corrected ${timing} validation rejection saves the new edit`, async ({
      page,
    }) => {
      await waitForInterface(page, "/admin/schedule?session=demo-session-1");
      await createNextScheduleDraft(page);
      const editor = page.getByTestId("session-content-editor");
      const field = editor.getByLabel("Title", { exact: true });
      await expect(field).toBeEditable();
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const corrected = "Corrected session title";
      const submissions: URLSearchParams[] = [];
      await page.route("**/admin/schedule.data*", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        submissions.push(new URLSearchParams(route.request().postData() ?? ""));
        if (submissions.length > 1) return route.continue();
        const response = await route.fetch();
        expect(response.status()).toBe(422);
        if (timing === "before") await field.fill(corrected);
        await route.fulfill({ response });
      });
      await field.fill("");
      if (timing === "after") {
        await expect(
          editor.getByRole("alert").getByText("Save rejected"),
        ).toBeVisible({ timeout: 8000 });
        await expect(
          editor.getByRole("button", { name: "Retry the same save" }),
        ).toHaveCount(0);
        await field.fill(corrected);
      }
      await expect.poll(() => submissions.length, { timeout: 10000 }).toBe(2);
      expect(submissions[1].get("title")).toBe(corrected);
      expect(submissions[1].get("idempotencyKey")).not.toBe(
        submissions[0].get("idempotencyKey"),
      );
      await expect(editor.getByText("Saved", { exact: true })).toBeVisible();
      await page.reload();
      await expect(field).toHaveValue(corrected);
    });
  }

  for (const [editorId, label, overwrite] of [
    ["schedule-notes-editor", "Schedule notes", "Save my notes"],
    ["session-content-editor", "Title", "Save my version"],
  ] as const) {
    test(`a ${label} overwrite reconciles the other editor's earlier autosave`, async ({
      page,
    }) => {
      await waitForInterface(page, "/admin/schedule?session=demo-session-1");
      await createNextScheduleDraft(page);
      const notes = page.getByTestId("schedule-notes-editor");
      const session = page.getByTestId("session-content-editor");
      const first = label === "Title" ? notes : session;
      const second = page.getByTestId(editorId);
      const firstInput = first.getByLabel(
        label === "Title" ? "Schedule notes" : "Title",
        { exact: true },
      );
      const secondInput = second.getByLabel(label, { exact: true });
      await expect(firstInput).toBeEditable();
      await expect(secondInput).toBeEditable();
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toHaveCount(0);
      // The second editor starts typing after the first local write but
      // before the server acknowledgement refreshes the schedule revision.
      await firstInput.fill("First editor change");
      await expect(
        first.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      await secondInput.fill("Second editor change");
      const resolve = second.getByRole("button", { name: overwrite });
      await expect(resolve).toBeVisible({ timeout: 9000 });
      await expect(first.getByText("Saved", { exact: true })).toBeVisible();
      await resolve.click();
      await acceptConfirm(page);
      await expect(second.getByText("Saved", { exact: true })).toBeVisible({
        timeout: 8000,
      });
      await expect(resolve).toBeHidden();
      await secondInput.fill("Next edit after overwrite");
      await expect(second.getByText("Saved", { exact: true })).toBeVisible({
        timeout: 8000,
      });
      await page.reload();
      await expect(firstInput).toHaveValue("First editor change");
      await expect(secondInput).toHaveValue("Next edit after overwrite");
    });

    test(`a parent refresh failure cannot discard the next ${label} correction`, async ({
      page,
    }) => {
      const path = "/admin/schedule?session=demo-session-1";
      await waitForInterface(page, path);
      await createNextScheduleDraft(page);
      const editor = page.getByTestId(editorId);
      const input = editor.getByLabel(label, { exact: true });
      await expect(input).toBeEditable();
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      let saves = 0;
      const correction = "Correction during the first successful save";
      await page.route("**/admin/schedule.data*", async (route) => {
        const r = route.request();
        if (r.method() === "GET") {
          const routes = new URL(r.url()).searchParams
            .get("_routes")
            ?.split(",");
          if (
            routes?.includes("root") ||
            routes?.includes("routes/admin-layout")
          )
            return route.abort("connectionreset");
          return route.continue();
        }
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        if (++saves === 1) await input.fill(correction);
        await route.fulfill({ response });
      });
      await input.fill("Earlier content being saved");
      await expect.poll(() => saves, { timeout: 7500 }).toBe(2);
      await expect(editor.getByText("Saved", { exact: true })).toBeVisible();
      await page.reload();
      await expect(input).toHaveValue(correction);
      await expect.poll(() => readStoredDrafts(page)).not.toContain(correction);
    });

    async function createConflict(
      page: Page,
      browser: Browser,
      path = "/admin/schedule?session=demo-session-1",
    ) {
      await waitForInterface(page, path);
      await createNextScheduleDraft(page);
      const editor = page.getByTestId(editorId);
      const input = editor.getByLabel(label, { exact: true });
      await expect(input).toBeEditable();
      const other = await browser.newPage({
        storageState: await page.context().storageState(),
        baseURL: e2eOrigin,
      });
      try {
        await waitForInterface(other, path);
        const remote = other.getByTestId(editorId);
        await expect(
          remote.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        await remote
          .getByLabel(label, { exact: true })
          .fill("A newer server version");
        await expect(remote.getByText("Saved", { exact: true })).toBeVisible({
          timeout: 10000,
        });
      } finally {
        await other.close();
      }
      await input.fill("Keep my local version");
      const button = editor.getByRole("button", { name: overwrite });
      await expect(button).toBeVisible({ timeout: 10000 });
      expect(await countDraftCopies(page)).toBe(1);

      return { editor, input, button };
    }

    for (const leave of editorId === "session-content-editor"
      ? ["hide panel", "switch session", "hide during overwrite"]
      : ["hide panel"]) {
      test(`leaving a pending ${label} comparison cancels it on ${leave}`, async ({
        page,
        browser,
      }) => {
        const switchSession = leave === "switch session";
        const alternate = "Another session for comparison";
        if (switchSession) await addUnscheduledSession(page, alternate);
        const { editor, input, button } = await createConflict(page, browser);
        const load = editor.getByRole("button", { name: /Load server/ });
        const compare = leave === "hide during overwrite" ? button : load;
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        let waiting = false;
        let cancelled = false;
        page.on("requestfailed", (request) => {
          if (new URL(request.url()).pathname === "/admin/schedule/editor")
            cancelled = true;
        });
        await page.route(
          "**/admin/schedule/editor?*",
          async (route) => {
            const response = await route.fetch();
            waiting = true;
            await held;
            await route.fulfill({ response });
          },
          { times: 1 },
        );
        try {
          await compare.click();
          await expect.poll(() => waiting).toBe(true);
          if (switchSession) {
            await page
              .locator(".schedule-session-source")
              .filter({ hasText: alternate })
              .click();
            await expect(input).toHaveValue(alternate);
          } else {
            await page.getByRole("button", { name: "Hide panel" }).click();
            await expect(
              page.locator(".schedule-inspector-toggle"),
            ).toBeFocused();
          }
        } finally {
          release();
        }
        await expect.poll(() => cancelled, { timeout: 3000 }).toBe(true);
        await expect(confirmDialog(page)).toBeHidden();
        if (switchSession)
          await page.locator("#schedule-session-demo-session-1").click();
        else await page.locator(".schedule-inspector-toggle").click();
        await expect(input).toHaveValue("Keep my local version");
        await expect(compare).toBeEnabled();
        await expect(confirmDialog(page)).toBeHidden();
        expect(await countDraftCopies(page)).toBe(1);
        await compare.click();
        await expect(confirmDialog(page)).toContainText(
          "A newer server version",
        );
        await dismissConfirm(page);
        await expect(compare).toBeFocused();
      });
    }

    test(`a ${label} comparison survives a client-only source filter change`, async ({
      page,
      browser,
    }) => {
      const { editor, input } = await createConflict(
        page,
        browser,
        "/admin/schedule?session=demo-session-1&sourceQuery=AI",
      );
      const load = editor.getByRole("button", { name: /Load server/ });
      await page.getByText("Place or move with form", { exact: true }).click();
      const filter = page.getByLabel("Find session");
      await expect(filter).toBeVisible();
      let release!: () => void;
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      let reads = 0;
      await page.route("**/admin/schedule/editor?*", async (route) => {
        reads++;
        const response = await route.fetch();
        await resume;
        await route.fulfill({ response });
      });
      try {
        await load.click();
        await expect.poll(() => reads).toBe(1);
        await filter.fill("panel");
        await expect(page).toHaveURL(/sourceQuery=panel/);
      } finally {
        release();
      }
      await expect(confirmDialog(page)).toContainText(
        "A newer server version",
        { timeout: 3500 },
      );
      await dismissConfirm(page);
      await expect(input).toHaveValue("Keep my local version");
      await expect(filter).toHaveValue("panel");
      expect(await countDraftCopies(page)).toBe(1);
      expect(reads).toBe(1);
    });

    test(`a ${label} comparison preserves an unavailable conflict link`, async ({
      page,
      browser,
    }) => {
      const path = "/admin/schedule?session=demo-session-1&conflict=resolved";
      const { editor } = await createConflict(page, browser, path);
      const missing = page.getByText("Linked conflict unavailable");
      await expect(missing).toBeVisible();
      await editor.getByRole("button", { name: /Load server/ }).click();
      await expect(confirmDialog(page)).toBeVisible();
      await dismissConfirm(page);
      await expect(page).toHaveURL(path);
      await expect(missing).toBeVisible({ timeout: 3000 });
    });

    test(`an interrupted ${label} retry cannot commit as another administrator`, async ({
      page,
      context,
    }) => {
      const path = "/admin/schedule?session=demo-session-1";
      await waitForInterface(page, path);
      await createNextScheduleDraft(page);
      const editor = page.getByTestId(editorId);
      const field = editor.getByLabel(label, { exact: true });
      await expect(field).toBeEditable();
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const original = await field.inputValue();
      const requests: string[] = [];
      await page.route("**/admin/schedule.data*", async (route) => {
        if (route.request().method() === "POST") {
          requests.push(route.request().postData() ?? "");
          if (requests.length === 1) return route.abort("connectionreset");
        }
        return route.continue();
      });
      await field.fill("Save awaiting retry by original editor");
      const retry = editor.getByRole("button", { name: "Retry the same save" });
      await expect(retry).toBeVisible({ timeout: 7500 });
      const correction = "Later correction in original account";
      await field.fill(correction);
      await expect.poll(() => readStoredDrafts(page)).toContain(correction);
      await selectOwner(context);
      await retry.click();
      const response = page.waitForResponse(
        (r) =>
          r.request().method() === "POST" &&
          r.url().includes("/admin/schedule.data"),
      );
      await acceptConfirm(page);
      expect((await response).status()).toBe(409);
      expect(requests).toHaveLength(2);
      expect(requests[1]).toBe(requests[0]);
      const alert = page
        .getByRole("alert")
        .filter({ hasText: "Schedule workspace changed" });
      await expect(
        alert.getByRole("link", { name: /Open current planner/ }),
      ).toBeFocused();
      await expect(page.locator(".schedule-page")).toHaveAttribute("inert", "");
      await expect(field).toHaveValue(correction);
      const file = page.waitForEvent("download");
      await alert.getByRole("button", { name: /Export/ }).click();
      const payload = JSON.parse(
        await readFile(await (await file).path(), "utf8"),
      );
      expect(payload[label === "Title" ? "title" : "notes"]).toBe(correction);
      const other = await context.newPage();
      try {
        await waitForInterface(other, path);
        await expect(
          other.getByTestId(editorId).getByLabel(label, { exact: true }),
        ).toHaveValue(original);
      } finally {
        await other.close();
      }
      await expect.poll(() => readStoredDrafts(page)).toContain(correction);
    });

    test(`an account change detected by the ${label} editor pauses the whole planner`, async ({
      page,
      browser,
      context,
    }) => {
      const { editor } = await createConflict(page, browser);
      const other =
        label === "Title"
          ? page.getByTestId("schedule-notes-editor").locator("textarea")
          : page
              .getByTestId("session-content-editor")
              .getByLabel("Title", { exact: true });
      await expect(other).toBeEditable();
      const writes: string[] = [];
      page.on("request", (r) => {
        if (r.method() === "POST" && r.url().includes("/admin/schedule.data"))
          writes.push(r.url());
      });
      const correction = "Other editor still waiting to save";
      await selectOwner(context);
      await other.fill(correction);
      const read = page.waitForResponse("**/admin/schedule/editor?*");
      await editor.getByRole("button", { name: /Load server/ }).click();
      expect((await read).status()).toBe(409);
      const alert = page
        .getByRole("alert")
        .filter({ hasText: "Schedule workspace changed" });
      await expect(
        alert.getByRole("link", { name: /Open current planner/ }),
      ).toBeFocused({ timeout: 3000 });
      await expect(page.locator(".schedule-page")).toHaveAttribute("inert", "");
      await expect(other).toBeDisabled();
      await expect.poll(() => readStoredDrafts(page)).toContain(correction);
      for (const field of ["notes", "title"]) {
        const downloaded = page.waitForEvent("download");
        await alert
          .getByRole("button", {
            name:
              field === "notes"
                ? /Export schedule notes/
                : /Export session edits/,
          })
          .click();
        const value = JSON.parse(
          await readFile(await (await downloaded).path(), "utf8"),
        );
        expect(value[field]).toBe(
          (field === "title") === (label === "Title")
            ? "Keep my local version"
            : correction,
        );
      }
      // Wait past both the browser write and server autosave delays.
      await page.waitForTimeout(1700);
      expect(writes).toEqual([]);
    });

    for (const timing of [
      "before autosave",
      "during conflict acknowledgement",
    ]) {
      test(`replacing the schedule ${timing} preserves outstanding ${label}`, async ({
        page,
        browser,
      }) => {
        test.slow();
        const path = "/admin/schedule?session=demo-session-1";
        await waitForInterface(page, path);
        await createNextScheduleDraft(page);
        const editor = page.getByTestId(editorId);
        const input = editor.getByLabel(label, { exact: true });
        await expect(input).toBeEditable();
        const preview = page.getByTestId("session-content-preview");
        if (label === "Title") {
          await preview
            .getByRole("button", { name: "Calendar", exact: true })
            .click();
          await expect(
            preview.getByText(/View the exact calendar file/),
          ).toBeVisible();
        }
        const remote = await browser.newPage({
          baseURL: e2eOrigin,
          storageState: await page.context().storageState(),
        });
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        const statuses: number[] = [];
        const changed = "Outstanding edit from an earlier version";
        try {
          await waitForInterface(remote, path);
          await remote
            .getByRole("button", { name: "Publish schedule" })
            .click();
          await remote
            .getByRole("button", { name: "Confirm publication" })
            .click();
          await expect(
            remote.getByRole("button", {
              name: "Edit next version",
              exact: true,
            }),
          ).toBeVisible();
          await page.route("**/admin/schedule.data*", async (route) => {
            if (route.request().method() !== "POST") return route.continue();
            const response = await route.fetch();
            statuses.push(response.status());
            await held;
            await route.fulfill({ response });
          });
          if (timing === "during conflict acknowledgement") {
            await input.fill(changed);
            await expect
              .poll(() => statuses, { timeout: 10000 })
              .toEqual([409]);
          }
          await createNextScheduleDraft(remote);
          await expect(
            remote.getByRole("button", { name: "Publish schedule" }),
          ).toBeVisible();
          if (timing === "before autosave") await input.fill(changed);
        } finally {
          release();
          await remote.close();
        }
        await expect.poll(() => statuses, { timeout: 10000 }).toEqual([409]);
        await expect(
          editor.getByRole("link", { name: /Open current planner/ }),
        ).toBeVisible();
        if (label === "Title")
          await expect(preview).toBeHidden({ timeout: 2000 });
        await expect(input).toHaveValue(changed);
        await expect(input).toBeDisabled();
        await expect(
          editor.getByRole("button", { name: /Export local/ }),
        ).toBeEnabled();
        await expect(
          editor.getByRole("button", { name: /Retry the same save/ }),
        ).toBeHidden();
        await expect.poll(() => readStoredDrafts(page)).toContain(changed);
        expect(statuses).toEqual([409]);
      });
    }

    test(`a replacement schedule offers a fresh planner and preserves local ${label}`, async ({
      page,
      browser,
    }) => {
      test.slow();
      const { editor, input, button } = await createConflict(page, browser);
      const remote = await browser.newPage({
        storageState: await page.context().storageState(),
        baseURL: e2eOrigin,
      });
      try {
        await waitForInterface(
          remote,
          "/admin/schedule?session=demo-session-1",
        );
        if (label === "Title") {
          // A new session title must be approved before publication.
          await remote
            .getByTestId(editorId)
            .getByRole("link", { name: "Review history" })
            .click();
          await remote.getByLabel("Next status").selectOption("approved");
          await remote
            .getByRole("checkbox", { name: /apply this exact status/i })
            .check();
          await remote.getByRole("button", { name: "Change status" }).click();
          await expect(
            remote.getByText("Content updated", { exact: true }),
          ).toBeVisible();
          await remote.getByRole("link", { name: "Open schedule" }).click();
        }
        await remote.getByRole("button", { name: "Publish schedule" }).click();
        const confirm = remote
          .getByRole("dialog", { name: "Publish schedule" })
          .getByRole("button", { name: "Confirm publication" });
        await expect(confirm).toBeEnabled();
        await confirm.click();
        await createNextScheduleDraft(remote);
        await expect(
          remote.getByRole("button", { name: "Publish schedule" }),
        ).toBeVisible();
      } finally {
        await remote.close();
      }
      const load = editor.getByRole("button", { name: /Load server/ });
      const response = page.waitForResponse((r) =>
        r.url().includes("/admin/schedule/editor?"),
      );
      await load.click();
      expect((await response).status()).toBe(409);
      const current = editor.getByRole("link", {
        name: /Open current planner/,
      });
      await expect(current).toBeFocused();
      await expect(editor.getByText(/Try again/)).toBeHidden();
      await expect(load).toBeHidden();
      await expect(button).toBeHidden();
      await expect(input).toHaveValue("Keep my local version");
      const download = page.waitForEvent("download");
      await editor.getByRole("button", { name: /Export local/ }).click();
      expect((await download).suggestedFilename()).toMatch(/recovery.*\.json$/);
      const popup = page.waitForEvent("popup");
      await current.click();
      const planner = await popup;
      try {
        await expect(planner).toHaveURL("/admin/schedule");
        await expect(
          planner.getByRole("button", { name: "Publish schedule" }),
        ).toBeVisible();
        await expect(input).toHaveValue("Keep my local version");
        await expect
          .poll(() => readStoredDrafts(page))
          .toContain("Keep my local version");
      } finally {
        await planner.close();
      }
    });

    test(`a superseded ${label} overwrite keeps the confirmation and keyboard focus`, async ({
      page,
      browser,
    }) => {
      const { button, input } = await createConflict(page, browser);
      // Refresh both editors so the other one can make a new change.
      await page.getByRole("button", { name: "Publish schedule" }).click();
      const preview = page.getByRole("dialog", { name: "Publish schedule" });
      await expect(preview).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(preview).toBeHidden();
      const other = page.getByTestId(
        label === "Title" ? "schedule-notes-editor" : "session-content-editor",
      );
      const otherField = other.getByLabel(
        label === "Title" ? "Schedule notes" : "Title",
        { exact: true },
      );
      await otherField.fill("Changed while comparing versions");
      await button.click();
      const dialog = confirmDialog(page);
      const accept = dialog.getByRole("button", { name: "Save my changes" });
      await expect(accept).toBeEnabled();
      await expect(other.getByText("Saved", { exact: true })).toBeVisible({
        timeout: 10000,
      });
      await expect(dialog).toContainText("The server changed again");
      await expect(accept).toBeDisabled();
      await page.keyboard.press("Escape");
      await expect(dialog).toBeHidden();
      await expect(button).toBeFocused();
      await expect(input).toHaveValue("Keep my local version");
      await button.click();
      await expect(accept).toBeEnabled();
      await acceptConfirm(page);
      await expect(button).toBeHidden();
      await page.reload();
      await expect(input).toHaveValue("Keep my local version");
      await expect(otherField).toHaveValue("Changed while comparing versions");
    });

    if (editorId === "schedule-notes-editor") {
      test("an editor comparison keeps the conflict policies and revision together", async ({
        page,
        browser,
      }) => {
        const { editor } = await createConflict(page, browser);
        const validation = page.locator("#schedule-validation");
        const speaker = validation.locator('select[name="speakerAction"]');
        const turnaround = validation.locator(
          'input[name="minimumTurnaroundMinutes"]',
        );
        const revision = validation.locator('input[name="revision"]');
        const before = Number(await revision.inputValue());
        const updated =
          (await speaker.inputValue()) === "block" ? "warn" : "block";
        await updateSchedulePolicies(page, {
          speakerAction: updated,
          minimumTurnaroundMinutes: "23",
        });
        seedLinkedWarning();
        await editor.getByRole("button", { name: /Load server/ }).click();
        await dismissConfirm(page);
        await validation
          .getByText("Conflict policies", { exact: true })
          .click();
        await expect(revision).toHaveValue(String(before + 1));
        await expect(speaker).toHaveValue(updated, { timeout: 2000 });
        await expect(turnaround).toHaveValue("23");
        await turnaround.fill("17");
        const request = page.waitForRequest(
          (r) =>
            r.method() === "POST" && r.url().includes("/admin/schedule.data"),
        );
        await validation.getByRole("button", { name: "Save policies" }).click();
        const submitted = new URLSearchParams((await request).postData() ?? "");
        expect(submitted.get("revision")).toBe(String(before + 1));
        expect(submitted.get("speakerAction")).toBe(updated);
        await expect(revision).toHaveValue(String(before + 2));
      });

      test("an incoming draft with older event settings requires a fresh read", async ({
        page,
        browser,
      }) => {
        await updatePlannerEvent(page);
        await waitForInterface(page, "/admin/schedule");
        const remote = await browser.newPage({
          baseURL: e2eOrigin,
          storageState: await page.context().storageState(),
        });
        try {
          await waitForInterface(remote, "/admin/schedule");
          await createNextScheduleDraft(remote);
          await expect(remote.getByText(/Version \d+ · Draft/)).toBeVisible();
        } finally {
          await remote.close();
        }
        let attempts = 0;
        await page.route("**/admin/schedule.data*", async (route) => {
          if (
            route.request().method() !== "GET" ||
            new URL(route.request().url()).searchParams.get("_routes") !==
              "routes/schedule-planner"
          )
            return route.continue();
          attempts++;
          if (attempts === 1) return sendPlannerRead(route, "older event");
          if (attempts === 2) return route.abort("connectionreset");
          await route.continue();
        });
        await page
          .getByRole("link", { name: "Schedule planner", exact: true })
          .first()
          .click();
        const retry = page.getByRole("button", {
          name: "Retry schedule refresh",
        });
        await expect.poll(() => attempts, { timeout: 3500 }).toBe(2);
        await expect(retry).toBeEnabled();
        await expect(page.locator(".schedule-page")).toHaveAttribute(
          "inert",
          "",
        );
        await expect(page.getByText(/Version \d+ · Published/)).toBeVisible();
        await retry.click();
        await expect(retry).toBeHidden();
        await expect(page.getByText(/Version \d+ · Draft/)).toBeVisible();
      });
      for (const source of ["loader", "comparison"]) {
        test(`a mixed ${source} read pauses the planner until all revisions catch up`, async ({
          page,
          browser,
        }) => {
          test.slow();
          await updatePlannerEvent(page);
          const { editor, input } = await createConflict(
            page,
            browser,
            "/admin/schedule",
          );
          let mixed = false;
          let attempts = 0;
          // Simulate the event query reading an older snapshot before a
          // concurrent save. Keep the actual later schedule revision.
          if (source === "comparison") {
            await page.route(
              "**/admin/schedule/editor?*",
              async (route) => {
                const response = await route.fetch();
                const data = await response.json();
                expect(data.event.revision).toBeGreaterThan(1);
                data.event.revision = 1;
                mixed = true;
                await route.fulfill({ response, json: data });
              },
              { times: 1 },
            );
          }
          await page.route("**/admin/schedule.data*", async (route) => {
            if (
              route.request().method() !== "GET" ||
              new URL(route.request().url()).searchParams.get("_routes") !==
                "routes/schedule-planner"
            )
              return route.continue();
            if (!mixed) {
              mixed = true;
              return sendPlannerRead(route, "older event");
            }
            attempts++;
            // The first retry sees an even newer schedule but the old
            // settings. The next one must catch up with both observations.
            if (source === "loader" && attempts === 1)
              return sendPlannerRead(route, "older event and newer schedule");
            if (attempts === 1) return route.abort("connectionreset");
            await route.continue();
          });
          if (source === "loader")
            await page
              .getByRole("link", { name: "Schedule planner", exact: true })
              .first()
              .click();
          else
            await editor.getByRole("button", { name: /Load server/ }).click();
          await expect.poll(() => mixed).toBe(true);
          await expect.poll(() => attempts, { timeout: 3500 }).toBe(1);
          const retry = page.getByRole("button", {
            name: "Retry schedule refresh",
          });
          await expect(retry).toBeEnabled();
          await expect(page.locator(".schedule-page")).toHaveAttribute(
            "inert",
            "",
          );
          await expect(confirmDialog(page)).toBeHidden();
          await retry.click();
          if (source === "loader") {
            await expect.poll(() => attempts).toBe(2);
            await expect(retry).toBeEnabled({ timeout: 3000 });
            await expect(retry).toBeFocused({ timeout: 3000 });
            await expect(page.locator(".schedule-page")).toHaveAttribute(
              "inert",
              "",
            );
            // Advance the actual schedule to the revision seen by the retry.
            const remote = await browser.newPage({
              baseURL: e2eOrigin,
              storageState: await page.context().storageState(),
            });
            try {
              await waitForInterface(remote, "/admin/schedule");
              const notes = remote.getByTestId(editorId);
              await notes
                .getByLabel(label, { exact: true })
                .fill("A later server version");
              await expect(
                notes.getByText("Saved", { exact: true }),
              ).toBeVisible({ timeout: 10000 });
            } finally {
              await remote.close();
            }
            await retry.click();
          }
          await expect(retry).toBeHidden();
          await expect(input).toHaveValue("Keep my local version");
          await editor.getByRole("button", { name: /Load server/ }).click();
          await expect(confirmDialog(page)).toContainText(
            source === "loader"
              ? "A later server version"
              : "A newer server version",
          );
          await dismissConfirm(page);
          expect(attempts).toBe(source === "loader" ? 3 : 2);
        });
      }

      for (const timing of ["before", "after"]) {
        test(`an editor read retires a delayed move when publication occurs ${timing} the request`, async ({
          page,
          browser,
        }) => {
          const { editor } = await createConflict(page, browser);
          await page
            .getByText("Place or move with form", { exact: true })
            .click();
          const placement = page.locator("form").filter({
            has: page.locator('input[name="intent"][value="place"]'),
          });
          const slot = page
            .locator("[data-starts-at]")
            .filter({ has: page.locator("#schedule-session-demo-session-1") });
          const original = await slot.getAttribute("data-starts-at");
          if (!original) throw new Error("Missing session slot");
          const remote = await browser.newPage({
            storageState: await page.context().storageState(),
            baseURL: e2eOrigin,
          });
          async function publish() {
            await waitForInterface(remote, "/admin/schedule");
            await remote
              .getByRole("button", { name: "Publish schedule" })
              .click();
            await remote
              .getByRole("button", { name: "Confirm publication" })
              .click();
            await expect(
              remote.getByRole("button", {
                name: "Edit next version",
                exact: true,
              }),
            ).toBeVisible();
          }
          let release!: () => void;
          let respond!: (status: number) => void;
          const held = new Promise<void>((resolve) => {
            release = resolve;
          });
          const rejected = new Promise<number>((resolve) => {
            respond = resolve;
          });
          await page.route("**/admin/schedule.data*", async (route) => {
            if (!route.request().postData()?.includes("intent=place"))
              return route.continue();
            const response = await route.fetch();
            respond(response.status());
            await held;
            await route.fulfill({ response });
          });
          try {
            if (timing === "before") await publish();
            await placement
              .getByRole("combobox", { name: /^Start ·/ })
              .selectOption({ index: 0 });
            await placement
              .getByRole("button", { name: "Move or resize session" })
              .click();
            expect(await rejected).toBe(409);
            await expect(slot).not.toHaveAttribute("data-starts-at", original);
            if (timing === "after") await publish();
            await editor
              .getByRole("button", { name: "Load server notes" })
              .click();
            await dismissConfirm(page);
            await expect(page.locator(".schedule-page-version")).toHaveText(
              "Version 2 · Published",
            );
            await expect(slot).toHaveAttribute("data-starts-at", original);
          } finally {
            release();
            await remote.close();
          }
          await expect(
            page.getByText(/The schedule changed after this page loaded/),
          ).toBeVisible();
          await expect(slot).toHaveAttribute("data-starts-at", original);
        });
      }

      test("clearing session focus survives a newer editor read during navigation", async ({
        page,
        browser,
      }) => {
        const { editor, input } = await createConflict(
          page,
          browser,
          "/admin/schedule?session=demo-session-1&filter=draft",
        );
        const focus = page.getByRole("link", { name: "Clear focus" });
        const filter = page.getByRole("link", { name: "Clear filter" });
        await expect(filter).toBeVisible();
        let release!: () => void;
        const resume = new Promise<void>((resolve) => {
          release = resolve;
        });
        let signalRead!: () => void;
        const read = new Promise<void>((resolve) => {
          signalRead = resolve;
        });
        await page.route(
          "**/admin/schedule.data*",
          async (route) => {
            const response = await route.fetch();
            expect(response.ok()).toBe(true);
            signalRead();
            await resume;
            await route.fulfill({ response });
          },
          { times: 1 },
        );
        const remote = await browser.newPage({
          storageState: await page.context().storageState(),
          baseURL: e2eOrigin,
        });
        try {
          await focus.click();
          await read;
          await waitForInterface(remote, "/admin/schedule");
          const notes = remote.getByTestId(editorId);
          await expect(
            notes.getByText("Checking recovery…", { exact: true }),
          ).toBeHidden();
          await notes
            .getByLabel(label, { exact: true })
            .fill("Newest notes during navigation");
          await expect(notes.getByText("Saved", { exact: true })).toBeVisible({
            timeout: 10000,
          });
          await editor
            .getByRole("button", { name: "Load server notes" })
            .click();
          await expect(confirmDialog(page)).toContainText(
            "Newest notes during navigation",
          );
          await acceptConfirm(page);
          await expect(input).toHaveValue("Newest notes during navigation");
        } finally {
          release();
          await remote.close();
        }
        await expect(page).toHaveURL(/\/admin\/schedule$/);
        await expect(focus).toBeHidden();
        await expect(filter).toBeHidden();
        await expect(input).toHaveValue("Newest notes during navigation");
      });

      test("clearing session focus cancels an outstanding schedule editor refresh", async ({
        page,
        browser,
      }) => {
        const { editor, input } = await createConflict(page, browser);
        const load = editor.getByRole("button", { name: "Load server notes" });
        let release!: () => void;
        const resume = new Promise<void>((resolve) => {
          release = resolve;
        });
        await page.route(
          "**/admin/schedule/editor?*",
          async (route) => {
            const response = await route.fetch();
            await resume;
            await route.fulfill({ response });
          },
          { times: 1 },
        );
        const request = page.waitForRequest("**/admin/schedule/editor?*");
        await load.click();
        await request;
        const focus = page.getByRole("link", { name: "Clear focus" });
        try {
          await focus.click();
          await expect(page).toHaveURL(/\/admin\/schedule$/);
          await expect(focus).toBeHidden();
        } finally {
          release();
        }
        await expect(load).toBeEnabled();
        await expect(confirmDialog(page)).toBeHidden();
        await expect(focus).toBeHidden();
        await expect(input).toHaveValue("Keep my local version");
        expect(await countDraftCopies(page)).toBe(1);
        await load.click();
        await dismissConfirm(page);
        await expect(focus).toBeHidden();
      });

      for (const pending of ["notes comparison", "auto-placement preview"]) {
        test(`the planner stays current after archival during delayed ${pending}`, async ({
          page,
          browser,
        }) => {
          test.slow();
          const title = "Independent session change";
          const compare = pending === "notes comparison";
          await addUnscheduledSession(page, title);
          if (compare) {
            const { editor } = await createConflict(
              page,
              browser,
              "/admin/schedule",
            );
            // First read brings the planner to the current notes revision.
            await editor.getByRole("button", { name: /Load server/ }).click();
            await dismissConfirm(page);
          } else {
            await waitForInterface(page, "/admin/schedule");
            await createNextScheduleDraft(page);
            // Install the preview delay only after the draft POST has
            // completed. The session is visible on the published board too.
            await expect(
              page.getByRole("button", {
                name: "Auto-place unscheduled sessions",
              }),
            ).toBeEnabled();
          }
          const source = page
            .locator(".schedule-session-source")
            .filter({ hasText: title });
          await expect(source).toBeVisible();
          let release!: () => void;
          const held = new Promise<void>((resolve) => {
            release = resolve;
          });
          let waiting = false;
          await page.route(
            compare ? "**/admin/schedule/editor?*" : "**/admin/schedule.data*",
            async (route) => {
              if (!compare && route.request().method() !== "POST")
                return route.continue();
              const response = await route.fetch();
              expect(response.ok()).toBe(true);
              waiting = true;
              await held;
              await route.fulfill({ response });
            },
          );
          const remote = await browser.newPage({
            baseURL: e2eOrigin,
            storageState: await page.context().storageState(),
          });
          try {
            if (compare)
              await page
                .getByTestId("schedule-notes-editor")
                .getByRole("button", { name: /Load server/ })
                .click();
            else
              await page
                .getByRole("button", {
                  name: "Auto-place unscheduled sessions",
                })
                .click();
            await expect.poll(() => waiting).toBe(true);
            await archiveUnscheduledSession(remote, title);
            if (compare) {
              await page
                .getByRole("link", { name: "Schedule planner", exact: true })
                .first()
                .click();
              await expect(source).toHaveCount(0);
            }
          } finally {
            release();
            await remote.close();
          }
          if (compare) {
            const notes = page.getByTestId("schedule-notes-editor");
            await expect(
              notes.getByText(
                /The planner changed while the comparison was loading/,
              ),
            ).toBeVisible();
            await expect(confirmDialog(page)).toBeHidden();
            await notes.getByRole("button", { name: /Load server/ }).click();
            await expect(confirmDialog(page)).toBeVisible();
            await dismissConfirm(page);
            await expect(source).toHaveCount(0, { timeout: 3000 });
          } else {
            const preview = page.getByRole("dialog", {
              name: "Preview auto-placement",
            });
            await expect(preview).toBeVisible();
            await expect(source).toHaveCount(0);
            await expect(
              preview.getByRole("button", { name: /^Apply [0-9]+ selected/ }),
            ).toBeDisabled({ timeout: 3000 });
            await expect(preview.getByRole("status")).toContainText(
              "Prepare a new auto-placement preview",
            );
            await preview.getByRole("button", { name: "Cancel" }).click();
          }
        });
      }

      for (const pending of ["publication", "auto-placement"]) {
        test(`loading remotely published notes freezes the whole planner during ${pending} preview`, async ({
          page,
          browser,
        }) => {
          await addUnscheduledSession(
            page,
            "Ready for placement before publication",
          );
          const { editor, button } = await createConflict(page, browser);
          const autoPlace = page.getByRole("button", {
            name: "Auto-place unscheduled sessions",
          });
          await expect(autoPlace).toBeEnabled();
          // Hold the real draft loader response until the independent read
          // has already discovered the remote publication.
          let release!: () => void;
          const resume = new Promise<void>((resolve) => {
            release = resolve;
          });
          let signalRead!: () => void;
          const draftRead = new Promise<void>((resolve) => {
            signalRead = resolve;
          });
          await page.route(
            "**/admin/schedule.data*",
            async (route) => {
              const response = await route.fetch();
              expect(response.ok()).toBe(true);
              signalRead();
              await resume;
              await route.fulfill({ response });
            },
            { times: 1 },
          );
          if (pending === "auto-placement") await autoPlace.click();
          else
            await page
              .getByRole("button", { name: "Publish schedule" })
              .click();
          await draftRead;
          const remote = await browser.newPage({
            storageState: await page.context().storageState(),
            baseURL: e2eOrigin,
          });
          try {
            await waitForInterface(remote, "/admin/schedule");
            await remote
              .getByRole("button", { name: "Publish schedule" })
              .click();
            const preview = remote.getByRole("dialog", {
              name: "Publish schedule",
            });
            await preview
              .getByRole("button", { name: "Confirm publication" })
              .click();
            await expect(
              remote.getByRole("button", {
                name: "Edit next version",
                exact: true,
              }),
            ).toBeVisible();
          } finally {
            await remote.close();
          }
          await editor.getByRole("button", { name: /Load server/ }).click();
          await acceptConfirm(page);
          await expect(button).toBeHidden();
          const notes = editor.getByRole("textbox", {
            name: /^Schedule notes\. Read-only\./,
          });
          await expect(notes).toHaveValue("A newer server version");
          await expect(notes).toBeDisabled();
          await expect(autoPlace).toBeHidden();
          await expect(
            page
              .getByTestId("session-content-editor")
              .getByLabel("Title", { exact: true }),
          ).toBeDisabled();
          await expect(
            page.getByRole("button", {
              name: "Edit next version",
              exact: true,
            }),
          ).toBeVisible();
          await expect.poll(() => countDraftCopies(page)).toBe(0);
          const delayed = page.waitForResponse("**/admin/schedule.data*");
          release();
          await (await delayed).finished();
          if (pending === "auto-placement") {
            const preview = page.getByRole("dialog", {
              name: "Preview auto-placement",
            });
            await expect(preview).toBeVisible();
            await expect(
              preview.getByRole("button", { name: /^Apply [0-9]+ selected/ }),
            ).toBeDisabled();
            await expect(preview.getByRole("status")).toContainText("frozen");
            await preview.getByRole("button", { name: "Cancel" }).click();
            await expect(
              page.getByRole("button", {
                name: "Edit next version",
                exact: true,
              }),
            ).toBeFocused();
          }
          await page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              ),
          );
          await expect(notes).toBeDisabled();
          await expect(autoPlace).toBeHidden();
          await expect(
            page.getByRole("dialog", { name: "Publish schedule" }),
          ).toBeHidden();
        });
      }
    }

    if (editorId === "session-content-editor") {
      for (const identical of [true, false]) {
        test(`session overwrite discloses lost approval with ${identical ? "identical" : "different"} fields`, async ({
          page,
          browser,
        }) => {
          const { editor, input, button } = await createConflict(page, browser);
          if (identical) await input.fill("A newer server version");
          const remote = await browser.newPage({
            baseURL: e2eOrigin,
            storageState: await page.context().storageState(),
          });
          try {
            await waitForInterface(
              remote,
              "/admin/schedule?session=demo-session-1",
            );
            await remote
              .getByTestId("session-content-editor")
              .getByRole("link", { name: "Review history" })
              .click();
            await remote.getByLabel("Next status").selectOption("approved");
            await remote
              .getByRole("checkbox", { name: /apply this exact status/i })
              .check();
            await remote.getByRole("button", { name: "Change status" }).click();
            await expect(
              remote.getByText("Content updated", { exact: true }),
            ).toBeVisible();
          } finally {
            await remote.close();
          }
          await button.click();
          const dialog = confirmDialog(page);
          await expect(dialog).toContainText("Approved", { timeout: 3000 });
          await expect(dialog).toContainText("Draft");
          await expect(dialog).toContainText(/removes approval/i);
          await expect(dialog).not.toContainText("fields already match");
          if (identical) {
            await dismissConfirm(page);
            await expect(editor.getByLabel("Approved status")).toBeVisible();
          } else {
            await acceptConfirm(page);
            await expect(
              editor.getByText("Saved", { exact: true }),
            ).toBeVisible({ timeout: 7500 });
            await expect(editor.getByLabel("Draft status")).toBeVisible();
          }
        });
      }

      for (const delayed of [false, true])
        for (const compare of ["Load server version", "Save my version"]) {
          test(`the server comparison uses refreshed track and format labels for ${delayed ? "delayed " : ""}${compare}`, async ({
            page,
            browser,
          }) => {
            const { editor } = await createConflict(page, browser);
            const track = editor.getByRole("combobox", {
              name: "Track",
              exact: true,
            });
            const format = editor.getByRole("combobox", {
              name: "Format",
              exact: true,
            });
            const selectedFormat = await format
              .locator("option:checked")
              .innerText();
            const localTrack = await track
              .locator("option:not(:checked):not([value=''])")
              .first()
              .innerText();
            await track.selectOption({ label: localTrack });
            await format.selectOption({
              label: await format
                .locator("option:not(:checked)")
                .first()
                .innerText(),
            });
            const trigger = editor.getByRole("button", { name: compare });
            async function refreshPlanner() {
              await page
                .getByRole("button", { name: "Publish schedule" })
                .click();
              const preview = page.getByRole("dialog", {
                name: "Publish schedule",
              });
              await expect(preview).toBeVisible();
              await page.keyboard.press("Escape");
              await expect(preview).toBeHidden();
            }
            let release!: () => void;
            if (delayed) {
              await refreshPlanner();
              let waiting = false;
              const held = new Promise<void>((resolve) => {
                release = resolve;
              });
              await page.route(
                "**/admin/schedule/editor?*",
                async (route) => {
                  const response = await route.fetch();
                  expect(response.ok()).toBe(true);
                  waiting = true;
                  await held;
                  await route.fulfill({ response });
                },
                { times: 1 },
              );
              await trigger.click();
              await expect.poll(() => waiting).toBe(true);
            }
            const other = await browser.newPage({
              baseURL: e2eOrigin,
              storageState: await page.context().storageState(),
            });
            try {
              await waitForInterface(other, "/admin/event");
              await openRecordPanel(other, "Programme tracks");
              await other
                .getByRole("textbox", {
                  name: `${localTrack} track name`,
                  exact: true,
                })
                .fill("Renamed track");
              await openRecordPanel(other, "Session formats and durations");
              await other
                .getByRole("textbox", {
                  name: `${selectedFormat} format label`,
                  exact: true,
                })
                .fill("Revised format");
              await other.getByRole("button", { name: "Save event" }).click();
              await expect(
                other.getByText("Event settings saved.", { exact: true }),
              ).toBeVisible();
            } finally {
              await other.close();
            }
            if (delayed) {
              try {
                await refreshPlanner();
                await expect(track.locator("option:checked")).toHaveText(
                  "Renamed track",
                );
              } finally {
                release();
              }
              await expect(
                editor.getByText(
                  /The planner changed while the comparison was loading/,
                ),
              ).toBeVisible({ timeout: 3000 });
              await expect(confirmDialog(page)).toBeHidden();
              expect(await countDraftCopies(page)).toBe(1);
            }
            await trigger.click();
            await expect(confirmDialog(page)).toContainText(
              "Server version — Revised format",
            );
            await expect(confirmDialog(page)).toContainText(
              "Your edit — Track “Renamed track”",
            );
            await dismissConfirm(page);
            await expect(trigger).toBeFocused();
            await expect(track.locator("option:checked")).toHaveText(
              "Renamed track",
            );
          });
        }

      test("a session overwrite rechecks the event after the comparison opens", async ({
        page,
        browser,
      }) => {
        const { editor, input, button } = await createConflict(page, browser);
        await button.click();
        await expect(confirmDialog(page)).toBeVisible();
        runLocalFixtureCommand([
          "d1",
          "execute",
          "program-cue-db",
          "--command",
          "UPDATE events SET revision=revision+1 WHERE id='evt-foe-2025';",
        ]);
        const post = page.waitForResponse(
          (response) =>
            response.request().method() === "POST" &&
            new URL(response.url()).pathname === "/admin/schedule.data",
        );
        await acceptConfirm(page);
        expect((await post).status()).toBe(409);
        await expect(input).toHaveValue("Keep my local version");
        await expect(button).toBeEnabled();
        await button.click();
        await acceptConfirm(page);
        await expect(editor.getByText("Saved", { exact: true })).toBeVisible();
      });

      test("a removed format stays selected until corrected after a session comparison", async ({
        page,
        browser,
      }) => {
        runLocalFixtureCommand([
          "d1",
          "execute",
          "program-cue-db",
          "--command",
          `UPDATE events SET session_formats_json=json_insert(session_formats_json,'$[#]',json_object('key','meetup','label','Meetup','defaultDurationMinutes',45,'position',20)), revision=revision+1 WHERE id='evt-foe-2025';`,
        ]);
        const { editor, input, button } = await createConflict(page, browser);
        const format = editor.getByRole("combobox", {
          name: "Format",
          exact: true,
        });
        const original = await format.inputValue();
        await format.selectOption("meetup");
        runLocalFixtureCommand([
          "d1",
          "execute",
          "program-cue-db",
          "--command",
          `UPDATE events SET session_formats_json=json_remove(session_formats_json,'$[#-1]'),revision=revision+1 WHERE id='evt-foe-2025';`,
        ]);
        await button.click();
        await expect(confirmDialog(page)).toContainText("meetup (unavailable)");
        await dismissConfirm(page);
        await expect(format).toHaveValue("meetup");
        await expect(format.locator("option:checked")).toHaveJSProperty(
          "disabled",
          true,
        );
        await expect(format.locator("option:checked")).toHaveText(
          /meetup.*unavailable/i,
        );
        await format.selectOption(original);
        await expect(input).toHaveValue("Keep my local version");
        await button.click();
        await acceptConfirm(page);
        await expect(editor.getByText("Saved", { exact: true })).toBeVisible();
        await page.reload();
        await expect(format).toHaveValue(original);
        await expect(input).toHaveValue("Keep my local version");
      });

      test("a removed room resource can be deselected after a fresh session comparison", async ({
        page,
        browser,
      }) => {
        runLocalFixtureCommand([
          "d1",
          "execute",
          "program-cue-db",
          "--command",
          `UPDATE rooms SET resources_json=json_insert(resources_json,'$[#]', 'Temporary display') WHERE event_id='evt-foe-2025';`,
        ]);
        const { editor, input, button } = await createConflict(page, browser);
        await editor
          .getByRole("checkbox", { name: "Temporary display" })
          .check();
        runLocalFixtureCommand([
          "d1",
          "execute",
          "program-cue-db",
          "--command",
          `UPDATE rooms SET resources_json=json_remove(resources_json,'$[#-1]') WHERE event_id='evt-foe-2025' AND json_extract(resources_json,'$[#-1]')='Temporary display';`,
        ]);
        await button.click();
        await dismissConfirm(page);
        const unavailable = editor.getByRole("checkbox", {
          name: /Temporary display.*unavailable/i,
        });
        await expect(unavailable).toBeChecked();
        await unavailable.press("Space");
        await expect(unavailable).toHaveCount(0);
        await expect(input).toHaveValue("Keep my local version");
        await button.click();
        await acceptConfirm(page);
        await expect(editor.getByText("Saved", { exact: true })).toBeVisible();
      });

      test("a failed comparison preserves focus moved to another control", async ({
        page,
        browser,
      }) => {
        const { editor, button } = await createConflict(page, browser);
        let release!: () => void;
        const held = new Promise<void>((resolve) => {
          release = resolve;
        });
        await page.route(
          "**/admin/schedule/editor?*",
          async (route) => {
            await held;
            await route.abort("connectionreset");
          },
          { times: 1 },
        );
        const other = page
          .getByRole("link", { name: "Schedule planner", exact: true })
          .first();
        try {
          await button.focus();
          await page.keyboard.press("Enter");
          await expect(button).toBeDisabled();
          await other.focus();
          await expect(other).toBeFocused();
        } finally {
          release();
        }
        await expect(
          editor.getByText(/Could not load the current server version/),
        ).toBeVisible();
        await expect(button).toBeEnabled();
        await expect(other).toBeFocused();
      });

      test("a session overwrite waits for a verified comparison after a failed read", async ({
        page,
        browser,
      }) => {
        const { editor, input, button } = await createConflict(page, browser);
        await page.route(
          "**/admin/schedule/editor?*",
          (route) => route.abort("connectionreset"),
          { times: 1 },
        );
        const writes: string[] = [];
        page.on("request", (r) => {
          if (r.method() === "POST" && r.url().includes("/admin/schedule.data"))
            writes.push(r.url());
        });
        await button.focus();
        await page.keyboard.press("Enter");
        await expect(
          editor.getByText(/Could not load the current server version/),
        ).toBeVisible({ timeout: 2500 });
        await expect(button).toBeFocused({ timeout: 2000 });
        await expect(confirmDialog(page)).toBeHidden();
        await expect(input).toHaveValue("Keep my local version");
        await expect.poll(() => countDraftCopies(page)).toBe(1);
        expect(writes).toEqual([]);
        await button.click();
        await expect(confirmDialog(page)).toContainText(
          "Server version — A newer server version",
        );
        await acceptConfirm(page);
        await expect(editor.getByText("Saved", { exact: true })).toBeVisible();
        expect(writes).toHaveLength(1);
        await expect.poll(() => countDraftCopies(page)).toBe(0);
      });
    }

    test(`a blocked ${label} autosave retries secure ID generation`, async ({
      page,
    }) => {
      await waitForInterface(page, "/admin/schedule?session=demo-session-1");
      await createNextScheduleDraft(page);
      const editor = page.getByTestId(editorId);
      const field = editor.getByLabel(label, { exact: true });
      await expect(field).toBeEditable();
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      await page.evaluate(() => {
        Object.defineProperty(crypto, "randomUUID", {
          configurable: true,
          value: () => {
            throw new Error("Cannot generate UUID");
          },
        });
      });
      let writes = 0;
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          request.url().includes("/admin/schedule.data")
        )
          writes++;
      });
      await field.fill("Retry after secure ID failure");
      await expect(
        editor.getByText(/Secure editor save identifiers are unavailable/),
      ).toBeVisible({ timeout: 8000 });
      await expect(
        editor.getByText("Autosave paused", { exact: true }),
      ).toBeVisible();
      await expect(
        editor.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      expect(writes).toBe(0);
      await page.evaluate(() => Reflect.deleteProperty(crypto, "randomUUID"));
      await editor.getByRole("button", { name: "Retry save ID" }).click();
      await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
        timeout: 8000,
      });
      expect(writes).toBe(1);
      await page.reload();
      await expect(field).toHaveValue("Retry after secure ID failure");
    });

    test(`retrying an earlier ${label} save preserves a later stale restore`, async ({
      page,
      browser,
      context,
    }) => {
      const { editor, input, button } = await createConflict(page, browser);
      const [copy] = JSON.parse(await readStoredDrafts(page));
      const restore = editor.getByRole("button", {
        name: "Restore local edits",
      });
      await page.reload();
      await restore.click();
      const writes: string[] = [];
      await page.route("**/admin/schedule.data*", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        writes.push(route.request().postData() ?? "");
        if (writes.length > 1) return route.continue();
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        await route.abort("connectionreset");
      });
      await button.click();
      await acceptConfirm(page);
      const retry = editor.getByRole("button", { name: "Retry the same save" });
      await expect(retry).toBeEnabled();
      const other = await context.newPage();
      const later = "Different edit based on the older version";
      try {
        await waitForInterface(other, page.url());
        const remote = other.getByTestId(editorId);
        await remote
          .getByRole("button", { name: "Restore local edits" })
          .click();
        await expect(
          remote.getByRole("button", { name: "Discard recovery copy" }),
        ).toBeHidden();
        await remote.getByLabel(label, { exact: true }).fill(later);
        await expect(
          remote.getByText("Saved locally", { exact: true }),
        ).toBeVisible();
        await restore.click();
        await expect(input).toHaveValue(later);
      } finally {
        await other.close();
      }
      await retry.click();
      await expect(confirmDialog(page)).toContainText(later);
      await acceptConfirm(page);
      await expect(retry).toBeHidden();
      await expect(button).toBeEnabled();
      await expect(input).toHaveValue(later);
      const [restored] = JSON.parse(await readStoredDrafts(page));
      expect(restored.serverRevision).toBe(copy.serverRevision);
      await button.click();
      await expect(confirmDialog(page)).toContainText(
        "Server version — Keep my local version",
      );
      await expect(confirmDialog(page)).toContainText(`Your edit — ${later}`);
      expect(writes).toHaveLength(2);
      expect(writes[1]).toBe(writes[0]);
      await acceptConfirm(page);
      await expect(editor.getByText("Saved", { exact: true })).toBeVisible();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await page.reload();
      await expect(input).toHaveValue(later);
    });

    test(`restoring stale ${label} without secure save IDs keeps export and load available`, async ({
      page,
      browser,
    }) => {
      const { editor, input, button } = await createConflict(page, browser);
      const errors: Error[] = [];
      page.on("pageerror", (error) => errors.push(error));
      await page.addInitScript(() =>
        Object.defineProperty(crypto, "randomUUID", { value: undefined }),
      );
      await page.reload();
      await editor.getByRole("button", { name: "Restore local edits" }).click();
      await expect(button).toBeDisabled();
      await expect(
        editor.getByText(/Secure editor save identifiers are unavailable/),
      ).toBeVisible();
      await expect(
        editor.getByRole("button", { name: /^Export local/ }),
      ).toBeEnabled();
      await editor.getByRole("button", { name: /Load server/ }).click();
      await acceptConfirm(page);
      await expect(input).toHaveValue("A newer server version");
      await expect(button).toBeHidden();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      expect(errors).toEqual([]);
    });

    test(`restoring stale ${label} keeps the old revision until an explicit overwrite`, async ({
      page,
      browser,
    }) => {
      const { editor, input, button } = await createConflict(page, browser);
      const [copy] = JSON.parse(await readStoredDrafts(page));
      const writes: string[] = [];
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          request.url().includes("/admin/schedule.data")
        )
          writes.push(request.postData() ?? "");
      });
      const restore = editor.getByRole("button", {
        name: "Restore local edits",
      });
      await page.reload();
      await expect(input).toHaveValue("A newer server version");
      await restore.click();
      await expect(input).toHaveValue("Keep my local version");
      await expect(button).toBeEnabled();
      await input.fill("Updated local version");
      await expect(
        editor.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      const [updated] = JSON.parse(await readStoredDrafts(page));
      expect(updated.serverRevision).toBe(copy.serverRevision);
      await page.reload();
      await expect(input).toHaveValue("A newer server version");
      await restore.click();
      await expect(input).toHaveValue("Updated local version");
      await expect(button).toBeEnabled();
      if (editorId === "session-content-editor") {
        await editor
          .getByLabel(/Public description/)
          .fill("An additional local description");
        await expect(
          editor.getByText("Saved locally", { exact: true }),
        ).toBeVisible();
      }
      expect(writes).toEqual([]);
      await button.click();
      const confirmation = confirmDialog(page);
      await expect(confirmation).toContainText(
        "Server version — A newer server version",
      );
      await expect(confirmation).toContainText(
        "Your edit — Updated local version",
      );
      if (editorId === "session-content-editor") {
        await expect(confirmation).toContainText("Description");
        await expect(confirmation).toContainText(
          "Your edit — An additional local description",
        );
      }
      await dismissConfirm(page);
      await expect(button).toBeFocused();
      expect(writes).toEqual([]);
      expect(await countDraftCopies(page)).toBe(1);
      await button.click();
      await acceptConfirm(page);
      await expect(editor.getByText("Saved", { exact: true })).toBeVisible();
      expect(writes).toHaveLength(1);
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await page.reload();
      await expect(input).toHaveValue("Updated local version");
    });

    test(`an interrupted ${label} overwrite keeps load and export available`, async ({
      page,
      browser,
    }) => {
      const { editor, input, button } = await createConflict(page, browser);
      await page.route("**/admin/schedule.data*", (route) =>
        route.request().method() === "POST"
          ? route.abort("connectionreset")
          : route.continue(),
      );
      await button.click();
      await acceptConfirm(page);
      await expect(
        editor.getByRole("button", { name: "Retry the same save" }),
      ).toBeEnabled();
      await expect(button).toBeDisabled();
      await expect(
        editor.getByRole("button", { name: /^Export local/ }),
      ).toBeEnabled();
      await expect(input).toHaveValue("Keep my local version");
      expect(await countDraftCopies(page)).toBe(1);
      await editor.getByRole("button", { name: /Load server/ }).click();
      await acceptConfirm(page);
      await expect(input).toHaveValue("A newer server version");
      await expect(button).toBeHidden();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
    });

    test(`loading the server ${label} pauses a pending overwrite replay during comparison`, async ({
      page,
      browser,
    }) => {
      const { editor, input, button } = await createConflict(page, browser);
      let writes = 0;
      await page.route("**/admin/schedule.data*", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        writes++;
        if (writes === 1) return route.abort("connectionreset");
        await route.continue();
      });
      await button.click();
      await acceptConfirm(page);
      const retry = editor.getByRole("button", { name: "Retry the same save" });
      await expect(retry).toBeEnabled();
      // Returning to the submitted edit normally schedules a replay.
      await page.clock.install();
      await page.clock.pauseAt(new Date(Date.now() + 2000));
      await input.fill("Temporary edit");
      await input.fill("Keep my local version");
      await page.clock.fastForward(700);
      await expect(
        editor.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      await editor.getByRole("button", { name: /Load server/ }).click();
      await expect(confirmDialog(page)).toContainText(
        "Server version — A newer server version",
      );
      await page.clock.runFor(2500);
      await expect(confirmDialog(page)).toBeVisible();
      expect(writes).toBe(1);
      await acceptConfirm(page);
      await page.clock.resume();
      await expect(input).toHaveValue("A newer server version");
      await expect(retry).toBeHidden();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await page.reload();
      await expect(input).toHaveValue("A newer server version");
      expect(writes).toBe(1);
    });

    test(`loading the server ${label} verifies an overwrite after its response is lost`, async ({
      page,
      browser,
    }) => {
      const { editor, input, button } = await createConflict(page, browser);
      await page.route(
        "**/admin/schedule.data*",
        async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          const response = await route.fetch();
          expect(response.ok()).toBe(true);
          await route.abort("connectionreset");
        },
        { times: 1 },
      );
      await button.click();
      await acceptConfirm(page);
      const retry = editor.getByRole("button", { name: "Retry the same save" });
      await expect(retry).toBeEnabled();
      // Keep a distinct unsaved edit so we can tell all three versions apart.
      await input.fill("Unsubmitted correction");
      await expect(
        editor.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      const load = editor.getByRole("button", { name: /Load server/ });
      await page.route(
        "**/admin/schedule/editor?*",
        (route) => route.abort("connectionreset"),
        { times: 1 },
      );
      await load.focus();
      await page.keyboard.press("Enter");
      await expect(
        editor.getByText(/Could not load the current server version/),
      ).toBeVisible();
      await expect(load).toBeFocused({ timeout: 2000 });
      await expect(retry).toBeEnabled();
      await expect(input).toHaveValue("Unsubmitted correction");
      expect(await countDraftCopies(page)).toBe(1);
      await load.click();
      await expect(confirmDialog(page)).toContainText(
        "Server version — Keep my local version",
      );
      await expect(confirmDialog(page)).toContainText(
        "Your edit — Unsubmitted correction",
      );
      await dismissConfirm(page);
      await expect(load).toBeFocused();
      await expect(input).toHaveValue("Unsubmitted correction");
      expect(await countDraftCopies(page)).toBe(1);
      await load.click();
      await acceptConfirm(page);
      await expect(input).toHaveValue("Keep my local version");
      await expect(load).toBeHidden();
      await expect(retry).toBeHidden();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await input.fill("Edit after refresh");
      await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
        timeout: 8000,
      });
      await page.reload();
      await expect(input).toHaveValue("Edit after refresh");
    });

    for (const timing of ["during comparison", "during confirmation"]) {
      test(`loading the server ${label} settles this editor's local write ${timing}`, async ({
        page,
        browser,
      }) => {
        const { editor, input, button } = await createConflict(page, browser);
        await page.clock.install();
        await page.clock.pauseAt(new Date(Date.now() + 2000));
        const latest = "Correction immediately before comparison";
        await input.fill(latest);
        await editor.getByRole("button", { name: /Load server/ }).click();
        await expect(confirmDialog(page)).toContainText(
          `Your edit — ${latest}`,
        );
        if (timing === "during confirmation") {
          const pending = await holdNextDraftWrite(page);
          try {
            await page.clock.fastForward(700);
            await expect
              .poll(() => pending.evaluate((state) => state.started))
              .toBe(true);
            await acceptConfirm(page);
          } finally {
            await pending.evaluate((state) => {
              state.release = true;
            });
          }
        } else {
          await page.clock.fastForward(700);
          await expect.poll(() => readStoredDrafts(page)).toContain(latest);
          await acceptConfirm(page);
        }
        await page.clock.resume();
        await expect(input).toHaveValue("A newer server version");
        await expect(button).toBeHidden();
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        await page.reload();
        await expect(input).toHaveValue("A newer server version");
        await expect(
          editor.getByRole("button", { name: "Restore local edits" }),
        ).toHaveCount(0);
      });
    }

    test(`loading the server ${label} keeps the conflict until recovery deletion succeeds`, async ({
      page,
      browser,
    }) => {
      const { editor, input, button } = await createConflict(page, browser);
      // An earlier deep link can name a conflict that a remote save has
      // since resolved or replaced. It must not block reading this editor.
      await page.evaluate(() => {
        const url = new URL(location.href);
        url.searchParams.set("conflict", "resolved-conflict");
        history.replaceState(history.state, "", url);
      });
      const load = editor.getByRole("button", { name: /Load server/ });
      await failNextDraftDelete(page);
      await load.click();
      await acceptConfirm(page);
      await expect(
        editor.getByRole("button", { name: "Retry recovery" }),
      ).toBeVisible();
      await expect(input).toHaveValue("Keep my local version");
      await expect(button).toBeVisible();
      expect(await countDraftCopies(page)).toBe(1);
      await load.click();
      await acceptConfirm(page);
      await expect(input).toHaveValue("A newer server version");
      await expect(button).toBeHidden();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      if (editorId === "session-content-editor") {
        await expect(
          page.getByText("A newer server version", { exact: true }).first(),
        ).toBeVisible();
        const preview = page.getByTestId("session-content-preview");
        await preview
          .getByRole("button", { name: "Calendar", exact: true })
          .click();
        await preview.getByText(/View the exact calendar file/).click();
        await expect(preview.locator("pre")).toContainText(
          "SUMMARY:A newer server version",
        );
      }
    });

    for (const announced of [false, true]) {
      test(`loading the server ${label} preserves ${announced ? "an announced" : "a silent"} replacement copy from another tab`, async ({
        page,
        browser,
        context,
      }) => {
        const { editor, input, button } = await createConflict(page, browser);
        const other = await context.newPage();
        await waitForInterface(other, page.url());
        const remote = other.getByTestId(editorId);
        if (!announced)
          await other.evaluate(() => {
            BroadcastChannel.prototype.postMessage = () => {};
          });
        await page.clock.install();
        await page.clock.pauseAt(new Date(Date.now() + 2000));
        const load = editor.getByRole("button", { name: /Load server/ });
        if (announced) {
          await load.click();
          await expect(confirmDialog(page)).toBeVisible();
        }
        await remote
          .getByRole("button", { name: "Restore local edits" })
          .click();
        await expect(
          remote.getByRole("button", { name: "Discard recovery copy" }),
        ).toBeHidden();
        await remote
          .getByLabel(label, { exact: true })
          .fill("Replacement saved in another tab");
        await page.clock.fastForward(700);
        await expect(
          remote.getByText("Saved locally", { exact: true }),
        ).toBeVisible();
        const restore = editor.getByRole("button", {
          name: "Restore local edits",
        });
        if (announced) {
          await expect(
            editor.getByText("Restore local edits", { exact: true }),
          ).toBeVisible();
          await dismissConfirm(page);
          await page.clock.runFor(100);
          await expect(restore).toBeVisible();
          await expect(load).toBeDisabled({ timeout: 2000 });
          await expect(editor).toBeFocused();
        } else {
          await load.click();
          await acceptConfirm(page);
          await expect(
            editor.getByText(/The browser copy changed/),
          ).toBeVisible();
        }
        await expect(input).toHaveValue("Keep my local version");
        await expect(button).toBeVisible();
        expect(await countDraftCopies(page)).toBe(1);
        await other.close();
        if (announced) {
          await restore.click();
          await expect(input).toHaveValue("Replacement saved in another tab");
          await expect(load).toBeEnabled();
        }
      });
    }
    for (const scenario of [
      "direct",
      "retry",
      "retry after editing",
      "retry after returning",
    ]) {
      const retry = scenario !== "direct";
      const continued = scenario === "retry after editing";
      const latest = continued
        ? "More edits during overwrite"
        : "Keep my local version";
      test(`schedule overwrite ${retry ? `${scenario} ` : ""}clears the acknowledged ${label} copy`, async ({
        page,
        browser,
        context,
      }) => {
        const { editor, input, button } = await createConflict(page, browser);
        if (!retry) {
          await context.setOffline(true);
          await expect(button).toBeDisabled();
          await expect(button).toBeVisible();
          await context.setOffline(false);
          await expect(button).toBeEnabled();
        }
        const requests: string[] = [];
        if (retry) {
          await page.route("**/admin/schedule.data*", async (route) => {
            if (route.request().method() !== "POST") return route.continue();
            const body = route.request().postData() ?? "";
            requests.push(body);
            if (requests.length > 1) return route.continue();
            const response = await route.fetch();
            expect(response.status()).toBe(200);
            if (continued) await input.fill(latest);
            // The overwrite committed. Simulate only the failed acknowledgement.
            const intent = new URLSearchParams(body).get("intent");
            await route.fulfill({
              response,
              status: 503,
              body: failedScheduleSave(intent, "Acknowledgement unavailable"),
            });
          });
        }
        await button.click();
        await acceptConfirm(page);
        if (retry) {
          const retryButton = editor.getByRole("button", {
            name: "Retry the same save",
          });
          if (scenario === "retry after returning") {
            await expect(retryButton).toBeVisible();
            await input.fill("Temporary edit");
            await input.fill(latest);
          } else {
            await retryButton.click();
            if (continued) {
              const dialog = confirmDialog(page);
              await expect(dialog).toContainText("Keep my local version");
              await expect(dialog).toContainText(latest);
              await dismissConfirm(page);
              await expect(retryButton).toBeFocused();
              expect(requests).toHaveLength(1);
              await retryButton.click();
              const confirm = dialog.getByRole("button", {
                name: "Retry earlier save",
              });
              await context.setOffline(true);
              await expect(
                editor.getByText("Offline", { exact: true }).first(),
              ).toBeVisible();
              await expect.soft(confirm).toBeDisabled({ timeout: 1500 });
              await page.keyboard.press("Escape");
              await expect(dialog).toBeHidden();
              await expect(input).toBeFocused();
              expect(requests).toHaveLength(1);
              await context.setOffline(false);
              await retryButton.click();
              await dismissConfirm(page);
              await expect(retryButton).toBeFocused();
              await retryButton.click();
              await expect(confirm).toBeEnabled();
              await confirm.press("Enter");
              await expect(dialog).toBeHidden();
              await expect.soft(input).toBeFocused({ timeout: 1500 });
            }
          }
          await expect.poll(() => requests.length).toBe(2);
          expect(requests[1]).toBe(requests[0]);
          if (continued) {
            await expect
              .poll(() => requests.length, { timeout: 10000 })
              .toBe(3);
            const next = new URLSearchParams(requests[2]);
            expect(next.get(label === "Title" ? "title" : "notes")).toBe(
              latest,
            );
            expect(next.get("idempotencyKey")).not.toBe(
              new URLSearchParams(requests[0]).get("idempotencyKey"),
            );
          }
        }
        await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
          timeout: 10000,
        });
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        if (continued) await expect(input).toBeFocused();
        await page.reload();
        await expect(input).toHaveValue(latest);
        await expect(
          editor.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        await expect(
          editor.getByRole("button", { name: "Discard recovery copy" }),
        ).toHaveCount(0);
      });
    }
  }
  for (const removed of [false, true]) {
    test(`schedule verification retry ${removed ? "resaves a removed copy" : "recognises the identical saved copy"}`, async ({
      page,
    }) => {
      await waitForInterface(page, "/admin/schedule?session=demo-session-1");
      await createNextScheduleDraft(page);
      const editor = page.getByTestId("schedule-notes-editor");
      await expect(editor.getByLabel("Schedule notes")).toBeEditable();
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      await editor.getByLabel("Schedule notes").fill("Unchanged local text");
      await expect(
        editor.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      await failNextDraftOpen(page);
      await expect(editor.getByText("Draft storage unavailable")).toBeVisible();
      if (removed) {
        const other = await page.context().newPage();
        await waitForInterface(other, page.url());
        await other
          .getByRole("button", { name: "Discard recovery copy" })
          .click();
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        await other.close();
      }
      await editor.getByRole("button", { name: "Retry recovery" }).click();
      await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
        timeout: 10000,
      });
      await expect(
        editor.getByRole("button", { name: "Discard recovery copy" }),
      ).toHaveCount(0);
    });
  }
  for (const writer of ["this editor", "another tab"]) {
    test(`cleanup retry checks newer schedule notes written by ${writer}`, async ({
      page,
      context,
    }) => {
      await waitForInterface(page, "/admin/schedule");
      await createNextScheduleDraft(page);
      const editor = page.getByTestId("schedule-notes-editor");
      const field = editor.getByLabel("Schedule notes");
      await expect(field).toBeEditable();
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      await failNextDraftDelete(page);
      await field.fill("Acknowledged copy awaiting deletion");
      const retry = editor.getByRole("button", { name: "Retry recovery" });
      await expect(retry).toBeVisible({ timeout: 9000 });
      const other = await context.newPage();
      await waitForInterface(other, page.url());
      const remote = other.getByTestId("schedule-notes-editor");
      await remote
        .getByRole("button", { name: "Discard recovery copy" })
        .click();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await page.clock.install();
      await page.clock.pauseAt(new Date(Date.now() + 2000));
      const newer = "Notes entered after the original copy was removed";
      if (writer === "another tab")
        await other.evaluate(() => {
          BroadcastChannel.prototype.postMessage = () => {};
        });
      await (writer === "this editor"
        ? field
        : remote.getByLabel("Schedule notes")
      ).fill(newer);
      await page.clock.fastForward(700);
      await expect.poll(() => readStoredDrafts(page)).toContain(newer);
      await other.close();
      await retry.click();
      await expect(retry).toBeHidden();
      const restore = editor.getByRole("button", {
        name: "Restore local edits",
      });
      if (writer === "another tab") {
        await expect(restore).toBeEnabled();
        await expect(field).toHaveValue("Acknowledged copy awaiting deletion");
        await restore.click();
        await expect(field).toHaveValue(newer);
      }
      await page.clock.resume();
      await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
        timeout: 5500,
      });
      await expect(restore).toBeHidden();
      await page.reload();
      await expect(field).toHaveValue(newer);
    });
  }

  for (const outcome of ["cleanup failure", "delivery warning"] as const) {
    test(`notes keep a ${outcome} when the save refresh finds a successor schedule`, async ({
      page,
      browser,
    }) => {
      const path = "/admin/schedule";
      await waitForInterface(page, path);
      await createNextScheduleDraft(page);
      const editor = page.getByTestId("schedule-notes-editor");
      const field = editor.locator("textarea");
      await expect(field).toBeEditable();
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let saved = false;
      const warning = outcome === "delivery warning";
      await page.route(
        "**/admin/schedule.data*",
        async (route) => {
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          saved = true;
          await held;
          if (warning)
            return route.fulfill({
              response,
              status: 207,
              body: withDeliveryWarning(await response.text()),
            });
          await route.fulfill({ response });
        },
        { times: 1 },
      );
      const remote = await browser.newPage({
        baseURL: e2eOrigin,
        storageState: await page.context().storageState(),
      });
      const text = "Notes saved before the next schedule was created";
      try {
        await field.fill(text);
        await expect.poll(() => saved, { timeout: 7500 }).toBe(true);
        await waitForInterface(remote, path);
        await remote.getByRole("button", { name: "Publish schedule" }).click();
        await remote
          .getByRole("button", { name: "Confirm publication" })
          .click();
        await createNextScheduleDraft(remote);
        await expect(
          remote.getByRole("button", { name: "Publish schedule" }),
        ).toBeVisible();
        if (!warning) await failNextDraftDelete(page);
      } finally {
        await remote.close();
        release();
      }
      const message = editor.getByText(
        warning
          ? /Test-only follow-up delivery failed/
          : /previous browser copy could not be removed/,
      );
      await expect(message).toBeVisible({ timeout: 4500 });
      await expect(field).toHaveValue(text);
      await expect(field).toBeDisabled();
      await editor
        .getByRole("button", {
          name: warning ? "Dismiss warning" : "Retry recovery",
        })
        .click();
      await expect(message).toBeHidden();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await expect(field).toBeEditable();
    });
  }

  test("retry removes an acknowledged schedule copy after a failed deletion", async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/schedule?session=demo-session-1");
    await createNextScheduleDraft(page);
    const editor = page.getByTestId("schedule-notes-editor");
    const field = editor.getByLabel("Schedule notes");
    await expect(field).toBeEditable();
    await expect(
      editor.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await failNextDraftDelete(page);
    await field.fill("Acknowledged schedule copy");
    const warning = editor.getByText(
      /previous browser copy could not be removed/,
    );
    await expect(warning).toBeVisible({ timeout: 9000 });
    await expect(
      editor.getByRole("button", { name: "Restore local edits" }),
    ).toHaveCount(0);
    await editor.getByRole("button", { name: "Retry recovery" }).click();
    await expect(warning).toBeHidden();
    await expect.poll(() => countDraftCopies(page)).toBe(0);
    await page.reload();
    await expect(field).toHaveValue("Acknowledged schedule copy");
  });

  for (const [editorId, label, intent, name] of [
    ["schedule-notes-editor", "Schedule notes", "save-schedule-notes", "notes"],
    ["session-content-editor", "Title", "save-session-content", "title"],
  ] as const) {
    test(`later ${label} autosaves preserve each distinct delivery warning until dismissed`, async ({
      page,
    }) => {
      await waitForInterface(page, "/admin/schedule?session=demo-session-1");
      await createNextScheduleDraft(page);
      const editor = page.getByTestId(editorId);
      const field = editor.getByLabel(label, { exact: true });
      await expect(field).toBeEditable();
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      let writes = 0;
      const warnings = [
        "Test-only follow-up delivery failed.",
        "Test-only calendar delivery failed.",
      ];
      await page.route("**/admin/schedule.data*", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        writes++;
        if (writes === 2) return route.fulfill({ response });
        const body = withDeliveryWarning(await response.text()).replace(
          warnings[0],
          warnings[writes === 1 ? 0 : 1],
        );
        return route.fulfill({ response, body, status: 207 });
      });
      const first = editor.getByText(warnings[0], { exact: true });
      const second = editor.getByText(warnings[1], { exact: true });
      for (let n = 1; n <= 4; n++) {
        await field.fill(`Version ${n} of ${label}`);
        await expect.poll(() => writes, { timeout: 7500 }).toBe(n);
        await expect(editor.getByText("Saved", { exact: true })).toBeVisible();
        await expect(first).toBeVisible();
        if (n >= 3) await expect(second).toBeVisible();
      }
      const dismiss = editor.getByRole("button", { name: "Dismiss warning" });
      await expect(dismiss).toHaveCount(2);
      await dismiss.first().click();
      await expect(first).toBeHidden();
      await expect(second).toBeVisible();
      await dismiss.click();
      await expect(second).toBeHidden();
      expect(writes).toBe(4);
    });

    test(`a superseded acknowledgement preserves a pending ${label} correction`, async ({
      page,
      browser,
    }) => {
      const path = "/admin/schedule?session=demo-session-1";
      await waitForInterface(page, path);
      await createNextScheduleDraft(page);
      const editor = page.getByTestId(editorId);
      const field = editor.getByLabel(label, { exact: true });
      await expect(field).toBeEditable();
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const original = await field.inputValue();
      let release!: () => void;
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      let committed!: () => void;
      const saved = new Promise<void>((resolve) => {
        committed = resolve;
      });
      await page.route(
        "**/admin/schedule.data*",
        async (route) => {
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          committed();
          await resume;
          await route.fulfill({
            response,
            status: 207,
            body: withDeliveryWarning(await response.text()),
          });
        },
        { times: 1 },
      );
      const remote = await browser.newPage({
        baseURL: e2eOrigin,
        storageState: await page.context().storageState(),
      });
      try {
        await field.fill("Unwanted committed edit");
        await saved;
        await field.fill(original);
        await expect
          .poll(
            async () =>
              JSON.parse(await readStoredDrafts(page))[0]?.payload[name],
          )
          .toBe(original);
        await waitForInterface(remote, path);
        const other = remote.getByTestId(editorId);
        const otherField = other.getByLabel(label, { exact: true });
        await expect(otherField).toHaveValue("Unwanted committed edit");
        await expect(
          other.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        await otherField.fill("Saved by another administrator");
        await expect(other.getByText("Saved", { exact: true })).toBeVisible({
          timeout: 10000,
        });
        await page.getByRole("button", { name: "Publish schedule" }).click();
        const preview = page.getByRole("dialog", { name: "Publish schedule" });
        await expect(preview).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(preview).toBeHidden();
      } finally {
        await remote.close();
        release();
      }
      const overwrite = editor.getByRole("button", { name: /^Save my / });
      await expect(overwrite).toBeEnabled();
      await expect(
        editor.getByText("Test-only follow-up delivery failed."),
      ).toBeVisible({ timeout: 3000 });
      await expect(field).toHaveValue(original);
      expect(await countDraftCopies(page)).toBe(1);
      await page.reload();
      await expect(field).toHaveValue("Saved by another administrator");
      await editor.getByRole("button", { name: "Restore local edits" }).click();
      await expect(field).toHaveValue(original);
      await expect(overwrite).toBeEnabled();
    });

    for (const replaced of [false, true]) {
      test(`a restored ${label} matching the baseline ${replaced ? "cannot discard a replacement" : "can be dismissed explicitly"}`, async ({
        page,
        context,
      }) => {
        const path = "/admin/schedule?session=demo-session-1";
        await waitForInterface(page, path);
        await createNextScheduleDraft(page);
        const editor = page.getByTestId(editorId);
        const field = editor.getByLabel(label, { exact: true });
        await expect(field).toBeEditable();
        await expect(
          editor.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        const original = await field.inputValue();
        await page.route(
          "**/admin/schedule.data*",
          (route) => route.abort("connectionreset"),
          { times: 1 },
        );
        await field.fill("Unconfirmed server change");
        await expect(
          editor.getByRole("button", { name: "Retry the same save" }),
        ).toBeVisible({ timeout: 7500 });
        await field.fill(original);
        await expect
          .poll(
            async () =>
              JSON.parse(await readStoredDrafts(page))[0]?.payload[name],
          )
          .toBe(original);
        await page.reload();
        const restore = editor.getByRole("button", {
          name: "Restore local edits",
        });
        await restore.click();
        await expect(restore).toBeHidden();
        await expect(field).toHaveValue(original);
        await expect(
          editor.getByText("Restored draft", { exact: true }),
        ).toBeVisible();
        await expect.poll(() => countDraftCopies(page)).toBe(1);
        const discard = editor.getByRole("button", {
          name: "Discard recovery copy",
        });
        await expect(discard).toBeVisible({ timeout: 2500 });
        if (replaced) {
          const other = await context.newPage();
          await waitForInterface(other, path);
          const remote = other.getByTestId(editorId);
          await other.evaluate(() => {
            BroadcastChannel.prototype.postMessage = () => {};
          });
          await context.setOffline(true);
          await remote
            .getByRole("button", { name: "Discard recovery copy" })
            .click();
          await expect.poll(() => countDraftCopies(page)).toBe(0);
          const replacement = "Replacement from the other tab";
          await remote.getByLabel(label, { exact: true }).fill(replacement);
          await expect
            .poll(() => readStoredDrafts(page))
            .toContain(replacement);
          await other.close();
          await discard.click();
          await expect(
            editor.getByRole("button", { name: "Retry recovery" }),
          ).toBeVisible();
          await expect
            .poll(() => readStoredDrafts(page))
            .toContain(replacement);
          await expect(field).toHaveValue(original);
          return;
        }
        await discard.click();
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        await expect(discard).toBeHidden();
        await expect(field).toHaveValue(original);
        await page.reload();
        await expect(field).toHaveValue(original);
        await expect(restore).toBeHidden();
      });
    }

    test(`another tab cannot delete a pending ${label} correction equal to the baseline`, async ({
      page,
      context,
    }) => {
      const path = "/admin/schedule?session=demo-session-1";
      await waitForInterface(page, path);
      await createNextScheduleDraft(page);
      const editor = page.getByTestId(editorId);
      const field = editor.getByLabel(label, { exact: true });
      await expect(field).toBeEditable();
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const original = await field.inputValue();
      let release!: () => void;
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(
        "**/admin/schedule.data*",
        async (route) => {
          await resume;
          await route.continue();
        },
        { times: 1 },
      );
      const sent = page.waitForRequest(
        (request) =>
          request.method() === "POST" &&
          request.url().includes("/admin/schedule.data"),
      );
      await field.fill("Edit pending on the server");
      await sent;
      await field.fill(original);
      await expect
        .poll(
          async () =>
            JSON.parse(await readStoredDrafts(page))[0]?.payload[name],
        )
        .toBe(original);
      const tab = await context.newPage();
      try {
        await waitForInterface(tab, path);
        const second = tab.getByTestId(editorId);
        await expect(second.getByLabel(label, { exact: true })).toHaveValue(
          original,
        );
        await expect(
          second.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        expect(await countDraftCopies(tab)).toBe(1);
        await expect(
          second.getByRole("button", { name: "Restore local edits" }),
        ).toBeVisible();
      } finally {
        await tab.close();
        release();
      }
      await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
        timeout: 10000,
      });
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await page.reload();
      await expect(field).toHaveValue(original);
    });

    test(`remote publication restores focus to the locked ${label} panel after retry cancellation`, async ({
      page,
      browser,
    }) => {
      const path = "/admin/schedule?session=demo-session-1";
      await waitForInterface(page, path);
      await createNextScheduleDraft(page);
      const editor = page.getByTestId(editorId);
      const field = editor.getByLabel(label);
      await expect(field).toBeEditable();
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toHaveCount(0);
      await page.route(
        "**/admin/schedule.data*",
        (route) => route.abort("connectionreset"),
        { times: 1 },
      );
      await field.fill("Save awaiting retry");
      const retry = editor.getByRole("button", { name: "Retry the same save" });
      await expect(retry).toBeEnabled({ timeout: 10000 });
      await field.fill("Correction while awaiting retry");
      const remote = await browser.newPage({
        storageState: await page.context().storageState(),
        baseURL: e2eOrigin,
      });
      try {
        await waitForInterface(remote, path);
        await remote.getByRole("button", { name: "Publish schedule" }).click();
        await remote
          .getByRole("dialog", { name: "Publish schedule" })
          .getByRole("button", { name: "Confirm publication" })
          .click();
        await expect(
          remote.getByRole("button", {
            name: "Edit next version",
            exact: true,
          }),
        ).toBeVisible();
      } finally {
        await remote.close();
      }
      const other = page.getByTestId(
        label === "Title" ? "schedule-notes-editor" : "session-content-editor",
      );
      await other
        .getByLabel(label === "Title" ? "Schedule notes" : "Title", {
          exact: true,
        })
        .fill("Autosave discovers publication");
      await retry.click();
      const confirm = confirmDialog(page).getByRole("button", {
        name: "Retry earlier save",
      });
      await expect(confirm).toBeEnabled();
      await expect(confirm).toBeDisabled({ timeout: 10000 });
      await page.keyboard.press("Escape");
      await expect(confirmDialog(page)).toBeHidden();
      await expect(field).toBeDisabled();
      await expect(field).toHaveValue("Correction while awaiting retry");
      await expect(editor).toBeFocused();
    });

    test(`remote publication before ${label} autosave keeps the local edit available`, async ({
      page,
      browser,
    }) => {
      const path = "/admin/schedule?session=demo-session-1";
      await waitForInterface(page, path);
      await createNextScheduleDraft(page);
      const editor = page.getByTestId(editorId);
      const field = editor.getByLabel(label);
      await expect(field).toBeEditable();
      const original = await field.inputValue();
      const remote = await browser.newPage({
        storageState: await page.context().storageState(),
        baseURL: e2eOrigin,
      });
      try {
        await waitForInterface(remote, path);
        await remote.getByRole("button", { name: "Publish schedule" }).click();
        await remote
          .getByRole("dialog", { name: "Publish schedule" })
          .getByRole("button", { name: "Confirm publication" })
          .click();
        await expect(
          remote.getByRole("button", {
            name: "Edit next version",
            exact: true,
          }),
        ).toBeVisible();
      } finally {
        await remote.close();
      }
      const response = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().includes("/admin/schedule.data"),
      );
      // Simulate an obsolete focus and a connection lost immediately
      // after the 409. The latest edit is still in the local debounce.
      let offline = true;
      await page.route("**/admin/schedule.data*", async (route) => {
        if (route.request().method() === "POST") {
          const response = await route.fetch();
          await field.fill("Edit after remote publication");
          return route.fulfill({ response });
        }
        if (offline) return route.abort("connectionreset");
        const url = new URL(route.request().url());
        url.searchParams.set("conflict", "resolved-during-publication");
        const response = await route.fetch({ url: url.href });
        await route.fulfill({ response });
      });
      await field.fill("First edit awaiting the server response");
      expect((await response).status()).toBe(409);
      const retry = page.getByRole("button", {
        name: "Retry schedule refresh",
      });
      await expect(retry).toBeFocused();
      await expect
        .poll(() => readStoredDrafts(page))
        .toContain("Edit after remote publication");
      offline = false;
      await retry.click();
      await expect(page.getByText("Linked conflict unavailable")).toBeVisible();
      await expect(field).toBeDisabled();
      await expect(field).toHaveValue("Edit after remote publication");
      const exportButton = editor.getByRole("button", { name: /Export local/ });
      await expect(exportButton).toBeEnabled();
      await expect
        .poll(() => readStoredDrafts(page))
        .toContain("Edit after remote publication");
      await expect(
        page.getByRole("button", { name: "Edit next version", exact: true }),
      ).toBeVisible();
      await page.reload();
      await expect(field).toHaveValue(original);
      await editor.getByRole("button", { name: "Restore local edits" }).click();
      await expect(field).toHaveValue("Edit after remote publication");
      await expect(field).toBeDisabled();
      await expect(exportButton).toBeEnabled();
      await editor.getByRole("button", { name: /Load server/ }).click();
      await acceptConfirm(page);
      await expect(field).toHaveValue(original);
      await expect.poll(() => countDraftCopies(page)).toBe(0);
    });

    test(`loading the published ${label} resolves an outstanding local edit`, async ({
      page,
    }) => {
      await waitForInterface(page, "/admin/schedule?session=demo-session-1");
      await createNextScheduleDraft(page);
      const editor = page.getByTestId(editorId);
      const input = editor.getByLabel(label);
      await expect(input).toBeEditable();
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const original = await input.inputValue();
      await page.clock.install();
      await page.clock.pauseAt(new Date(Date.now() + 2000));
      await input.fill("Unpublished local edit");
      await page.clock.fastForward(700);
      await expect(
        editor.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Publish schedule" }).click();
      const preview = page.getByRole("dialog", { name: "Publish schedule" });
      await preview
        .getByRole("button", { name: "Confirm publication" })
        .click();
      await expect(preview).toBeHidden();
      await expect(input).toBeDisabled();
      await expect(input).toHaveValue("Unpublished local edit");
      const load = editor.getByRole("button", { name: /Load server/ });
      await expect(
        editor.getByRole("button", { name: /Save my/ }),
      ).toBeDisabled();
      expect(await countDraftCopies(page)).toBe(1);
      await load.click();
      await acceptConfirm(page);
      await expect(input).toHaveValue(original);
      await expect(load).toBeHidden();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
    });

    for (const outcome of [
      "clears its own conflict",
      "keeps a newer conflict",
      "keeps a newer conflict from revalidation",
      "loads server values",
    ]) {
      const newer = outcome.startsWith("keeps a newer conflict");
      const previewFirst =
        outcome !== "keeps a newer conflict from revalidation";
      test(`replaying a ${label} save ${previewFirst ? "after publication preview " : ""}${outcome}`, async ({
        page,
        context,
        browser,
      }) => {
        await waitForInterface(page, "/admin/schedule?session=demo-session-1");
        await createNextScheduleDraft(page);
        const editor = page.getByTestId(editorId);
        const input = editor.getByLabel(label, { exact: true });
        await expect(input).toBeEditable();
        await expect(
          editor.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        const writes: string[] = [];
        await page.route("**/admin/schedule.data*", async (route) => {
          const body = route.request().postData() ?? "";
          if (new URLSearchParams(body).get("intent") !== intent)
            return route.continue();
          writes.push(body);
          if (writes.length > 1) return route.continue();
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          await route.abort("connectionreset");
        });
        await input.fill("Committed before preview");
        const retry = editor.getByRole("button", {
          name: "Retry the same save",
        });
        await expect(retry).toBeVisible({ timeout: 8500 });
        if (newer) {
          const remote = await browser.newPage({
            baseURL: e2eOrigin,
            storageState: await context.storageState(),
          });
          try {
            await waitForInterface(remote, page.url());
            const other = remote.getByTestId(editorId);
            await expect(
              other.getByText("Checking recovery…", { exact: true }),
            ).toBeHidden();
            const field = other.getByLabel(label, { exact: true });
            await expect(field).toHaveValue("Committed before preview");
            await field.fill("Newer change in another browser");
            await expect(other.getByText("Saved", { exact: true })).toBeVisible(
              { timeout: 8500 },
            );
          } finally {
            await remote.close();
          }
        }
        const load = editor.getByRole("button", { name: /Load server/ });
        const overwrite = editor.getByRole("button", { name: /^Save my / });
        if (previewFirst) {
          await page.getByRole("button", { name: "Publish schedule" }).click();
          const preview = page.getByRole("dialog", {
            name: "Publish schedule",
          });
          await expect(preview).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(preview).toBeHidden();
          await expect(load).toBeVisible();
          await expect.soft(overwrite).toBeDisabled({ timeout: 1500 });
        }
        if (outcome === "loads server values") {
          await load.click();
          await acceptConfirm(page);
          await expect(load).toBeHidden();
          await expect(retry).toBeHidden();
          await expect(
            editor.getByText("Checking recovery…", { exact: true }),
          ).toBeHidden();
          await input.fill("Temporary edit after accepting the server version");
          await expect(
            editor.getByText("Saved locally", { exact: true }),
          ).toBeVisible();
          await input.fill("Committed before preview");
          await expect.poll(() => countDraftCopies(page)).toBe(0);
          expect(writes).toHaveLength(1);
          await page.reload();
          await expect(input).toHaveValue("Committed before preview");
          await expect(
            editor.getByText("Checking recovery…", { exact: true }),
          ).toBeHidden();
          await expect(
            editor.getByRole("button", { name: "Restore local edits" }),
          ).toHaveCount(0);
          return;
        }
        await retry.click();
        await expect.poll(() => writes.length).toBe(2);
        expect(writes[1]).toBe(writes[0]);
        await expect(retry).toBeHidden();
        if (newer) {
          await expect(load).toBeEnabled();
          await expect(input).toHaveValue("Committed before preview");
          await expect(overwrite).toBeEnabled();
          const reopened = await context.newPage();
          try {
            await waitForInterface(reopened, page.url());
            const reopenedEditor = reopened.getByTestId(editorId);
            await expect(
              reopenedEditor.getByLabel(label, { exact: true }),
            ).toHaveValue("Newer change in another browser");
            await expect(
              reopenedEditor.getByRole("button", {
                name: "Restore local edits",
              }),
            ).toBeVisible();
            expect(await readStoredDrafts(reopened)).toContain(
              "Committed before preview",
            );
          } finally {
            await reopened.close();
          }
          await load.click();
          await acceptConfirm(page);
          await expect(input).toHaveValue("Newer change in another browser");
          await expect(load).toBeHidden();
          await expect.poll(() => countDraftCopies(page)).toBe(0);
        } else {
          await expect(load).toBeHidden();
          await input.fill("Next edit after replay");
          await expect.poll(() => writes.length, { timeout: 8500 }).toBe(3);
          await expect(
            editor.getByText("Saved", { exact: true }),
          ).toBeVisible();
          await page.reload();
          await expect(input).toHaveValue("Next edit after replay");
        }
      });
    }
    for (const status of [408, 429]) {
      test(`HTTP ${status} during a ${label} save preserves the pending correction and retry key`, async ({
        page,
      }) => {
        await waitForInterface(page, "/admin/schedule?session=demo-session-1");
        await createNextScheduleDraft(page);
        const editor = page.getByTestId(editorId);
        const field = editor.getByLabel(label, { exact: true });
        await expect(field).toBeEditable();
        await expect(
          editor.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        const correction = "Edited while waiting for the response";
        const writes: string[] = [];
        await page.route("**/admin/schedule.data*", async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          writes.push(route.request().postData() ?? "");
          if (writes.length > 1) return route.continue();
          await field.fill(correction);
          await route.fulfill({
            status,
            contentType: "text/plain",
            body: "Try later",
          });
        });
        await field.fill("First edit");
        const retry = editor.getByRole("button", {
          name: "Retry the same save",
        });
        await expect(retry).toBeVisible({ timeout: 8500 });
        await expect(field).toHaveValue(correction);
        await expect.poll(() => readStoredDrafts(page)).toContain(correction);
        await retry.click();
        await expect(confirmDialog(page)).toContainText(correction);
        await acceptConfirm(page);
        await expect.poll(() => writes.length, { timeout: 10000 }).toBe(3);
        expect(writes[1]).toBe(writes[0]);
        const original = new URLSearchParams(writes[0]);
        const latest = new URLSearchParams(writes[2]);
        expect(latest.get(name)).toBe(correction);
        expect(latest.get("idempotencyKey")).not.toBe(
          original.get("idempotencyKey"),
        );
        await expect(editor.getByText("Saved", { exact: true })).toBeVisible();
        await page.reload();
        await expect(field).toHaveValue(correction);
      });
    }

    for (const [failure, status, body] of [
      ["an unconfirmed success", 200, null],
      ["an empty", 200, ""],
      ["an incomplete", 200, '[{"_1":2},"data",'],
      ["a 204", 204, ""],
      [
        "a framework error",
        500,
        `${JSON.stringify([{ _1: 2 }, "error", ["SanitizedError", 3, 4, -5], "Error", "Unexpected Server Error"])}\n`,
      ],
    ] as const) {
      test(`${failure} action response preserves the ${label} retry`, async ({
        page,
      }) => {
        await waitForInterface(page, "/admin/schedule?session=demo-session-1");
        await createNextScheduleDraft(page);
        const editor = page.getByTestId(editorId);
        const input = editor.getByLabel(label, { exact: true });
        await expect(input).toBeEditable();
        await expect(
          editor.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        const requests: string[] = [];
        await page.route("**/admin/schedule.data*", async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          requests.push(route.request().postData() ?? "");
          if (requests.length > 1) return route.continue();
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          const reply =
            body ??
            (await response.text()).replace('"committed"', '"missingCommit"');
          await route.fulfill({ response, status, body: reply });
        });
        await input.fill("Committed without a complete response");
        const retry = editor.getByRole("button", {
          name: "Retry the same save",
        });
        await expect(retry).toBeVisible({ timeout: 8500 });
        await expect
          .poll(() => readStoredDrafts(page))
          .toContain("Committed without a complete response");
        await retry.click();
        await expect(editor.getByText("Saved", { exact: true })).toBeVisible();
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        expect(requests).toHaveLength(2);
        expect(requests[1]).toBe(requests[0]);
        await page.reload();
        await expect(input).toHaveValue(
          "Committed without a complete response",
        );
      });
    }
    for (const timing of ["before", "after"]) {
      test(`reverting ${timing} an uncertain schedule save preserves the ${label} correction`, async ({
        page,
      }) => {
        await waitForInterface(page, "/admin/schedule?session=demo-session-1");
        await createNextScheduleDraft(page);
        const editor = page.getByTestId(editorId);
        const field = editor.getByLabel(label, { exact: true });
        await expect(field).toBeEditable();
        await expect(
          editor.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        const original = await field.inputValue();
        const requests: string[] = [];
        await page.route("**/admin/schedule.data*", async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          requests.push(route.request().postData() ?? "");
          if (requests.length > 1) return route.continue();
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          if (timing === "before") {
            await field.fill(original);
            // While the response is outstanding, a refresh must recover the
            // correction, even though it matches the last confirmed value.
            await expect
              .poll(
                async () => {
                  const copies = JSON.parse(await readStoredDrafts(page));
                  return copies[0]?.payload[name];
                },
                { timeout: 2500 },
              )
              .toBe(original);
          }
          // The server committed. Drop the actual response so React Router
          // receives a transport error rather than action data.
          await route.abort("connectionreset");
        });
        await field.fill("Unwanted committed edit");
        const retry = editor.getByRole("button", {
          name: "Retry the same save",
        });
        await expect(retry).toBeVisible({ timeout: 10000 });
        if (timing === "after") {
          await field.fill(original);
          // Return to the unconfirmed text, then correct it again before
          // its debounced replay starts.
          await field.fill("Unwanted committed edit");
          await field.fill(original);
        }
        await expect(
          editor.getByText("Saved locally", { exact: true }),
        ).toBeVisible();
        await expect(retry).toBeVisible();
        expect(await countDraftCopies(page)).toBe(1);
        await retry.click();
        await expect(confirmDialog(page)).toContainText(
          "Unwanted committed edit",
        );
        await acceptConfirm(page);
        await expect.poll(() => requests.length, { timeout: 10000 }).toBe(3);
        expect(requests[1]).toBe(requests[0]);
        expect(new URLSearchParams(requests[2]).get(name)).toBe(original);
        await expect(editor.getByText("Saved", { exact: true })).toBeVisible();
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        await page.reload();
        await expect(field).toHaveValue(original);
      });

      test(`reverting ${timing} a rejected schedule save retires the ${label} copy`, async ({
        page,
      }) => {
        await waitForInterface(page, "/admin/schedule?session=demo-session-1");
        await createNextScheduleDraft(page);
        const editor = page.getByTestId(editorId);
        const field = editor.getByLabel(label, { exact: true });
        await expect(field).toBeEditable();
        await expect(
          editor.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        const original = await field.inputValue();
        await page.route("**/admin/schedule.data*", async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          if (timing === "before") await field.fill(original);
          await route.fulfill({
            status: 422,
            contentType: "text/x-script",
            headers: { "X-Remix-Response": "yes" },
            body: failedScheduleSave(intent, "Schedule save rejected", false),
          });
        });
        const rejection = page.waitForResponse(
          (response) =>
            response.request().method() === "POST" &&
            response.url().includes("/admin/schedule.data"),
        );
        await field.fill("Abandoned after rejection");
        expect((await rejection).status()).toBe(422);
        if (timing === "after") {
          await expect(
            editor.getByText("Schedule save rejected"),
          ).toBeVisible();
          expect(await countDraftCopies(page)).toBe(1);
          await field.fill(original);
        }
        await expect(
          editor.getByText("Saved locally", { exact: true }),
        ).toHaveCount(0);
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        await page.reload();
        await expect(field).toHaveValue(original);
        await expect(
          editor.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        await expect(
          editor.getByRole("button", { name: "Restore local edits" }),
        ).toHaveCount(0);
      });
    }

    for (const outcome of [
      "saved locally",
      "local write failed",
      "reverted",
      "reverted after acknowledgement",
      "reverted restored copy",
      "cleanup during request",
    ]) {
      test(`continued editing during server autosave preserves the latest ${label} (${outcome})`, async ({
        page,
      }) => {
        if (outcome === "cleanup during request") {
          await page.context().addCookies([
            {
              url: e2eOrigin,
              name: "program_cue_cleanup_pending",
              value: "1",
            },
          ]);
        }
        await waitForInterface(page, "/admin/schedule?session=demo-session-1");
        await createNextScheduleDraft(page);
        const editor = page.getByTestId(editorId);
        const field = editor.getByLabel(label, { exact: true });
        await expect(field).toBeEditable();
        await expect(
          editor.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        const writes: string[] = [];
        let release!: () => void;
        const resume = new Promise<void>((resolve) => {
          release = resolve;
        });
        await page.route("**/admin/schedule.data*", async (route) => {
          const body = new URLSearchParams(route.request().postData() ?? "");
          if (body.get("intent") !== intent) return route.continue();
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          writes.push(body.get(name) ?? "");
          if (writes.length === 1) await resume;
          await route.fulfill({ response });
        });
        await field.fill("Save this first");
        if (outcome === "reverted restored copy") {
          await expect(
            editor.getByText("Saved locally", { exact: true }),
          ).toBeVisible();
          await page.reload();
          await editor
            .getByRole("button", { name: "Restore local edits" })
            .click();
        }
        try {
          await expect
            .poll(() => writes, { timeout: 10000 })
            .toEqual(["Save this first"]);
          if (outcome === "cleanup during request") {
            const cleanup = page.getByRole("button", {
              name: "Clear all local draft copies",
            });
            await cleanup.click();
            await acceptConfirm(page);
            await expect(cleanup).toHaveCount(0);
            expect(await countDraftCopies(page)).toBe(0);
          }
          if (outcome === "local write failed") await failNextDraftOpen(page);
          await field.fill("Keep editing during the request");
          if (outcome === "local write failed") {
            await expect(
              editor.getByText("Draft storage unavailable"),
            ).toBeVisible();
          } else if (outcome !== "reverted restored copy") {
            await expect(
              editor.getByText("Saved locally", { exact: true }),
            ).toBeVisible();
          }
          if (outcome === "reverted") await field.fill("Save this first");
        } finally {
          release();
        }
        if (outcome === "local write failed") {
          await expect(
            editor.getByText("Autosave paused", { exact: true }),
          ).toBeVisible();
          await editor.getByRole("button", { name: "Retry recovery" }).click();
        }
        if (outcome === "reverted after acknowledgement") {
          // Wait for the later edit to be written against the new revision,
          // then undo it before the second server debounce.
          await expect(
            editor.getByText("Saving recovery…", { exact: true }),
          ).toBeVisible();
          await expect(
            editor.getByText("Saved locally", { exact: true }),
          ).toBeVisible();
          await field.fill("Save this first");
          await expect(
            editor.getByText("Saved locally", { exact: true }),
          ).toHaveCount(0);
        }
        if (outcome === "reverted restored copy") {
          await expect(
            editor.getByText("Saving recovery…", { exact: true }),
          ).toBeVisible();
          // Let the acknowledged revision render before reverting, while
          // the replacement is still inside the 500 ms local debounce.
          await page.waitForTimeout(220);
          await field.fill("Save this first");
        }
        const expected = outcome.startsWith("reverted")
          ? ["Save this first"]
          : ["Save this first", "Keep editing during the request"];
        await expect.poll(() => writes, { timeout: 10000 }).toEqual(expected);
        if (
          outcome !== "reverted after acknowledgement" &&
          outcome !== "reverted restored copy"
        )
          await expect(
            editor.getByText("Saved", { exact: true }),
          ).toBeVisible();
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        await expect(
          editor.getByText("Saving recovery…", { exact: true }),
        ).toBeHidden();
        await page.reload();
        await expect(field).toHaveValue(expected[expected.length - 1]);
        await expect(
          editor.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        await expect(
          editor.getByRole("button", { name: "Restore local edits" }),
        ).toHaveCount(0);
      });
    }
  }
  test("typing during a local write keeps schedule autosave current", async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/schedule?session=demo-session-1");
    await createNextScheduleDraft(page);
    const editor = page.getByTestId("schedule-notes-editor");
    const field = editor.getByLabel("Schedule notes");
    await expect(field).toBeEditable();
    await expect(
      editor.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    const write = await holdNextDraftWrite(page);
    await page.clock.install();
    await field.fill("First edit being stored");
    await expect.poll(() => write.evaluate((s) => s.started)).toBe(true);
    try {
      await field.fill("Keep the following edit");
      await page.clock.fastForward(700);
    } finally {
      await write.evaluate((s) => {
        s.release = true;
      });
    }
    await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
      timeout: 10000,
    });
    await expect.poll(() => countDraftCopies(page)).toBe(0);
    await page.reload();
    await expect(field).toHaveValue("Keep the following edit");
    await expect(
      editor.getByRole("button", { name: "Restore local edits" }),
    ).toHaveCount(0);
  });

  for (const choice of ["restore", "discard", "retry after timeout"]) {
    test(`unresolved notes remain available for ${choice} after starting a new version`, async ({
      page,
    }) => {
      await waitForInterface(page, "/admin/schedule");
      await createNextScheduleDraft(page);
      const editor = page.getByTestId("schedule-notes-editor");
      const input = editor.getByLabel("Schedule notes", { exact: true });
      await expect(input).toBeEditable();
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const saves: string[] = [];
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          request.postData()?.includes("intent=save-schedule-notes")
        )
          saves.push(request.postData() ?? "");
      });
      const notes = "Outstanding notes for version two";
      await page.clock.install();
      await page.clock.pauseAt(new Date(Date.now() + 2000));
      await input.fill(notes);
      await page.clock.fastForward(700);
      await expect(
        editor.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      await page.reload();
      await page.clock.resume();
      const restore = editor.getByRole("button", {
        name: "Restore local edits",
      });
      await expect(restore).toBeEnabled();
      await page.getByRole("button", { name: "Publish schedule" }).click();
      await page.getByRole("button", { name: "Confirm publication" }).click();
      await expect(
        page.getByRole("button", { name: "Edit next version", exact: true }),
      ).toBeVisible();
      await expect(restore).toBeEnabled();
      const retry = editor.getByRole("button", { name: "Retry recovery" });
      if (choice === "retry after timeout") {
        await page.addInitScript(() => {
          const open = indexedDB.open.bind(indexedDB);
          indexedDB.open = (name, version) =>
            name === "program-cue-draft-recovery"
              ? (new EventTarget() as IDBOpenDBRequest)
              : open(name, version);
          window.addEventListener(
            "resume-recovery",
            () => {
              indexedDB.open = open;
            },
            { once: true },
          );
        });
        await page.reload();
        await expect(
          editor.getByText(/Opening browser draft storage timed out/),
        ).toBeVisible({ timeout: 8000 });
        await page.evaluate(() =>
          window.dispatchEvent(new Event("resume-recovery")),
        );
      }
      await createNextScheduleDraft(page);
      await expect(
        page.getByRole("button", { name: "Publish schedule" }),
      ).toBeVisible();
      if (choice === "retry after timeout") {
        await expect(retry).toBeEnabled({ timeout: 2000 });
        await retry.click();
      }
      await expect(restore).toBeEnabled({ timeout: 2000 });
      if (choice !== "discard") {
        await restore.click();
        await expect(editor.locator("textarea")).toHaveValue(notes);
        await expect(
          editor.getByRole("link", { name: /Open current planner/ }),
        ).toBeVisible();
        const download = page.waitForEvent("download");
        await editor
          .getByRole("button", { name: "Export local notes" })
          .click();
        const file = await download;
        expect(JSON.parse(await readFile(await file.path(), "utf8"))).toEqual({
          notes,
        });
      } else {
        await editor
          .getByRole("button", { name: "Discard recovery copy" })
          .click();
        await expect(restore).toBeHidden();
        await expect(input).toBeEditable();
        await expect(input).not.toHaveValue(notes);
        await expect.poll(() => countDraftCopies(page)).toBe(0);
      }
      expect(saves).toEqual([]);
    });
  }

  test("a delayed notification during verification keeps schedule autosave running", async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/schedule?session=demo-session-1");
    await createNextScheduleDraft(page);
    const editor = page.getByTestId("schedule-notes-editor");
    await expect(editor.getByLabel("Schedule notes")).toBeEditable();
    await expect(
      editor.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 2000));
    const notes = "Send these notes once after verification";
    const requests: string[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        request.postData()?.includes("intent=save-schedule-notes")
      )
        requests.push(request.postData() ?? "");
    });
    await editor.getByLabel("Schedule notes").fill(notes);
    await page.clock.fastForward(700);
    await expect(
      editor.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    const [copy] = JSON.parse(await readStoredDrafts(page));
    await page.evaluate(delayNextRecoveryOpen);
    await page.clock.fastForward(1000);
    // Deliver an old notification after the server debounce has fired.
    // Wait for delivery before releasing the held verification read.
    await page.evaluate(async (key) => {
      const sender = new BroadcastChannel("program-cue-draft-recovery-v1");
      const observer = new BroadcastChannel(sender.name);
      await new Promise<void>((resolve) => {
        observer.onmessage = () => resolve();
        sender.postMessage({ type: "cleared", key });
      });
      observer.close();
      sender.close();
      window.dispatchEvent(new Event("resume-recovery"));
    }, copy.key);
    await page.clock.resume();
    await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
      timeout: 5000,
    });
    expect(requests).toHaveLength(1);
    await page.reload();
    await expect(editor.getByLabel("Schedule notes")).toHaveValue(notes);
  });

  test("schedule autosave requires approval for an identical replacement copy", async ({
    page,
    context,
  }) => {
    await waitForInterface(page, "/admin/schedule?session=demo-session-1");
    await createNextScheduleDraft(page);
    const editor = page.getByTestId("schedule-notes-editor");
    await expect(editor.getByLabel("Schedule notes")).toBeEditable();
    await expect(
      editor.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 2000));
    const text = "Identical local notes";
    const requests: string[] = [];
    context.on("request", (request) => {
      if (
        request.method() === "POST" &&
        request.postData()?.includes("intent=save-schedule-notes")
      )
        requests.push(request.postData() ?? "");
    });
    await editor.getByLabel("Schedule notes").fill(text);
    await page.clock.fastForward(700);
    await expect(
      editor.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    const other = await context.newPage();
    await waitForInterface(other, page.url());
    await other.evaluate(() => {
      BroadcastChannel.prototype.postMessage = () => {};
    });
    const remote = other.getByTestId("schedule-notes-editor");
    await remote.getByRole("button", { name: "Discard recovery copy" }).click();
    await expect.poll(() => countDraftCopies(page)).toBe(0);
    await remote.getByLabel("Schedule notes").fill(text);
    // Both tabs share this controlled clock. Finish only the local debounce.
    await page.clock.fastForward(700);
    await expect(
      remote.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    await other.close();
    await page.clock.fastForward(2000);
    const retry = editor.getByRole("button", { name: "Retry recovery" });
    await expect(retry).toBeVisible();
    expect(requests).toEqual([]);
    await retry.click();
    await expect(
      editor.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    await page.clock.resume();
    await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
      timeout: 10000,
    });
    expect(requests).toHaveLength(1);
    await expect.poll(() => countDraftCopies(page)).toBe(0);
  });

  test("opening a stored padded session title does not trigger an edit", async ({
    page,
  }) => {
    const path = "/admin/schedule?session=demo-session-1";
    await waitForInterface(page, path);
    await createNextScheduleDraft(page);
    const editor = page.getByTestId("session-content-editor");
    const title = editor.getByLabel("Title", { exact: true });
    await expect(title).toBeEditable();
    // Model an imported session whose persisted title retains whitespace.
    runLocalFixtureCommand([
      "d1",
      "execute",
      "program-cue-db",
      "--command",
      `UPDATE schedule_session_contents SET title='  Original padded title  ' WHERE event_id='evt-foe-2025' AND session_id='demo-session-1' AND schedule_version_id IN (SELECT id FROM schedule_versions WHERE status='draft' AND event_id='evt-foe-2025');
      UPDATE sessions SET title='  Original padded title  ' WHERE event_id='evt-foe-2025' AND id='demo-session-1';`,
    ]);
    const saves: string[] = [];
    page.on("request", (r) => {
      if (
        r.method() === "POST" &&
        r.postData()?.includes("intent=save-session-content")
      )
        saves.push(r.url());
    });
    await waitForInterface(page, path);
    await expect(title).toHaveValue("  Original padded title  ");
    await expect(
      editor.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await title.focus();
    await title.blur();
    await expect(title).toHaveValue("Original padded title");
    // Wait beyond both the local write and the server autosave debounce.
    await page.waitForTimeout(2000);
    expect(saves).toHaveLength(0);
    await expect(
      editor.getByRole("button", { name: "Retry recovery" }),
    ).toBeHidden();
    expect(await countDraftCopies(page)).toBe(0);
    await title.fill("An intentional edit");
    await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
      timeout: 7500,
    });
    expect(saves).toHaveLength(1);
  });

  for (const when of ["before", "after"]) {
    test(`trimming a title ${when} acknowledgement saves once`, async ({
      page,
    }) => {
      await waitForInterface(page, "/admin/schedule?session=demo-session-1");
      await createNextScheduleDraft(page);
      const editor = page.getByTestId("session-content-editor");
      const title = editor.getByLabel("Title", { exact: true });
      await expect(title).toBeEditable();
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const writes: string[] = [];
      await page.route("**/admin/schedule.data*", async (route) => {
        const body = route.request().postData() ?? "";
        if (new URLSearchParams(body).get("intent") !== "save-session-content")
          return route.continue();
        writes.push(body);
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        if (when === "before" && writes.length === 1) await title.blur();
        await route.fulfill({ response });
      });
      const saved = editor.getByText("Saved", { exact: true });
      await title.fill("  Confirmed title   ");
      if (when === "after") {
        await expect(saved).toBeVisible({ timeout: 8500 });
        await title.blur();
      }
      await expect(title).toHaveValue("Confirmed title");
      await expect(saved).toBeVisible({ timeout: 8500 });
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      expect(writes).toHaveLength(1);
      await page.reload();
      await expect(title).toHaveValue("Confirmed title");
    });
  }

  test("trimming a session title after cleanup does not restart autosave", async ({
    page,
    context,
  }) => {
    const path = "/admin/schedule?session=demo-session-1";
    await waitForInterface(page, path);
    await createNextScheduleDraft(page);
    const editor = page.getByTestId("session-content-editor");
    const title = editor.getByLabel("Title", { exact: true });
    await expect(title).toBeEditable();
    await expect(
      editor.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await context.addCookies([
      { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
    ]);
    const other = await context.newPage();
    await waitForInterface(other, "/sponsor");
    const writes: string[] = [];
    page.on("request", (request) => {
      if (
        request.method() === "POST" &&
        new URLSearchParams(request.postData() ?? "").get("intent") ===
          "save-session-content"
      )
        writes.push(request.postData() ?? "");
    });
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 2000));
    await title.fill("Before cleanup   ");
    await page.clock.fastForward(650);
    const local = editor.getByText("Saved locally", { exact: true });
    await expect(local).toBeVisible();
    await other
      .getByRole("button", { name: "Clear all local draft copies" })
      .click();
    await acceptConfirm(other);
    await expect(local).toBeHidden();
    await title.blur();
    await expect(title).toHaveValue("Before cleanup");
    await page.clock.fastForward(800);
    expect(await countDraftCopies(page)).toBe(0);
    await page.clock.fastForward(1800);
    expect(writes).toEqual([]);
    await page.clock.resume();
    await title.fill("Intentional new edit");
    await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
      timeout: 8500,
    });
    expect(writes).toHaveLength(1);
  });

  for (const unavailable of ["writer", "channel"]) {
    test(`recovery retry reinitializes the draft ${unavailable} before autosave`, async ({
      page,
    }) => {
      const path = "/admin/schedule?session=demo-session-1";
      await waitForInterface(page, path);
      await createNextScheduleDraft(page);
      const editor = page.getByTestId("schedule-notes-editor");
      const notes = editor.getByLabel("Schedule notes");
      await expect(notes).toBeEditable();
      await expect(
        editor.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      await page.addInitScript((unavailable) => {
        const target = unavailable === "writer" ? crypto : window;
        const key =
          unavailable === "writer" ? "randomUUID" : "BroadcastChannel";
        const original = Object.getOwnPropertyDescriptor(target, key);
        Object.defineProperty(target, key, {
          configurable: true,
          value: undefined,
        });
        window.addEventListener(
          "restore-writer",
          () => {
            if (original) Object.defineProperty(target, key, original);
            else Reflect.deleteProperty(target, key);
          },
          { once: true },
        );
      }, unavailable);
      await page.reload();
      const retry = editor.getByRole("button", { name: "Retry recovery" });
      await retry.click();
      await page.evaluate(() =>
        window.dispatchEvent(new Event("restore-writer")),
      );
      await expect(retry).toBeVisible();
      await retry.click();
      await expect(retry).toBeHidden();
      const edit = "Recovered schedule notes";
      await notes.fill(edit);
      await expect.poll(() => readStoredDrafts(page)).toContain(edit);
      await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
        timeout: 10000,
      });
      await page.reload();
      await expect(notes).toHaveValue(edit);
    });
  }

  test("stalled recovery offers a retry before schedule autosave", async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/schedule?session=demo-session-1");
    await createNextScheduleDraft(page);
    const notes = page.getByTestId("schedule-notes-editor");
    await expect(notes.getByLabel("Schedule notes")).toBeEditable();
    await expect(
      notes.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await page.evaluate(() => {
      const open = indexedDB.open.bind(indexedDB);
      indexedDB.open = () => {
        indexedDB.open = open;
        return new EventTarget() as IDBOpenDBRequest;
      };
    });
    await notes.getByLabel("Schedule notes").fill("Edit with stalled recovery");
    await expect(
      notes.getByText(/Opening browser draft storage timed out/),
    ).toBeVisible({ timeout: 8000 });
    await expect(notes.getByText("Autosave paused")).toBeVisible();
    await notes.getByRole("button", { name: "Retry recovery" }).click();
    await expect(notes.getByText("Saved", { exact: true })).toBeVisible({
      timeout: 10000,
    });
    await page.reload();
    await expect(notes.getByLabel("Schedule notes")).toHaveValue(
      "Edit with stalled recovery",
    );
  });

  for (const boundary of ["reconnect", "discard", "server debounce"] as const) {
    test(`schedule recovery rechecks missed cleanup at ${boundary}`, async ({
      page,
      context,
    }) => {
      const path = "/admin/schedule?session=demo-session-1";
      await waitForInterface(page, path);
      await createNextScheduleDraft(page);
      const notes = page.getByTestId("schedule-notes-editor");
      await expect(notes.getByLabel("Schedule notes")).toBeEditable();
      await expect(
        notes.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      await context.addCookies([
        { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
      ]);
      const other = await context.newPage();
      await waitForInterface(other, "/sponsor");
      await other.evaluate(() => {
        BroadcastChannel.prototype.postMessage = () => {};
      });

      const writes: string[] = [];
      context.on("request", (request) => {
        if (request.method() !== "POST") return;
        const form = new URLSearchParams(request.postData() ?? "");
        if (form.get("intent") === "save-schedule-notes")
          writes.push(form.get("notes") ?? "");
      });
      if (boundary === "server debounce") {
        await page.clock.install();
        await page.clock.pauseAt(new Date(Date.now() + 2000));
      } else {
        await context.setOffline(true);
      }
      await notes.getByLabel("Schedule notes").fill("Private schedule text");
      if (boundary === "server debounce") {
        await page.clock.fastForward(700);
        await expect(
          notes.getByText("Saved locally", { exact: true }),
        ).toBeVisible();
      }
      await expect.poll(() => countDraftCopies(page)).toBe(1);
      let active = page;
      if (boundary === "discard") {
        await page.close();
        await context.setOffline(false);
        active = await context.newPage();
        await waitForInterface(active, path);
        const prompt = active.getByTestId("schedule-notes-editor");
        await expect(
          prompt.getByRole("button", { name: "Discard recovery copy" }),
        ).toBeVisible();
        await prompt
          .getByLabel("Schedule notes")
          .fill("Different unsaved notes");
      }
      const cleanup = other.getByRole("button", {
        name: "Clear all local draft copies",
      });
      await cleanup.click();
      await acceptConfirm(other);
      await expect(cleanup).toHaveCount(0);
      const editor = active.getByTestId("schedule-notes-editor");
      if (boundary !== "server debounce") await active.clock.install();
      if (boundary === "reconnect") await context.setOffline(false);
      if (boundary === "discard")
        await editor
          .getByRole("button", { name: "Discard recovery copy" })
          .click();
      if (boundary === "server debounce") await active.clock.fastForward(2000);
      await expect(
        editor.getByRole("button", { name: "Retry recovery" }),
      ).toBeVisible();
      await expect(
        editor.getByText("Saved locally", { exact: true }),
      ).toHaveCount(0);
      await active.clock.fastForward(2000);
      expect(await countDraftCopies(active)).toBe(0);
      expect(writes).toEqual([]);
    });
  }

  test("schedule reconnect enforces the one-day limit on older copies", async ({
    page,
    context,
  }) => {
    const path = "/admin/schedule?session=demo-session-1";
    await waitForInterface(page, path);
    await createNextScheduleDraft(page);
    const editor = page.getByTestId("schedule-notes-editor");
    await expect(editor.getByLabel("Schedule notes")).toBeEditable();
    await expect(
      editor.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await context.setOffline(true);
    await editor
      .getByLabel("Schedule notes")
      .fill("Notes saved under the former policy");
    await expect.poll(() => countDraftCopies(page)).toBe(1);
    await page.evaluate(
      () =>
        new Promise<void>((resolve, reject) => {
          const open = indexedDB.open("program-cue-draft-recovery", 3);
          open.onerror = () => reject(open.error);
          open.onsuccess = () => {
            const db = open.result;
            const tx = db.transaction("snapshots", "readwrite");
            const store = tx.objectStore("snapshots");
            const read = store.getAll();
            read.onsuccess = () => {
              const savedAt = Date.now() - 23 * 60 * 60 * 1000;
              store.put({
                ...read.result[0],
                savedAt,
                expiresAt: savedAt + 7 * 86400000,
              });
            };
            tx.oncomplete = () => resolve();
            tx.onabort = () => reject(tx.error);
            db.close();
          };
        }),
    );
    await page.close();
    await context.setOffline(false);
    const active = await context.newPage();
    await waitForInterface(active, path);
    const notes = active.getByTestId("schedule-notes-editor");
    const restore = notes.getByRole("button", { name: "Restore local edits" });
    await expect(restore).toBeVisible();
    await context.setOffline(true);
    await active.clock.install();
    await restore.click();
    await expect(notes.getByText("Restored draft")).toBeVisible();
    const writes: string[] = [];
    active.on("request", (req) => {
      if (
        req.method() === "POST" &&
        req.postData()?.includes("intent=save-schedule-notes")
      )
        writes.push(req.postData() ?? "");
    });
    await active.clock.fastForward(2 * 60 * 60 * 1000);
    await context.setOffline(false);
    await expect(
      notes.getByRole("button", { name: "Retry recovery" }),
    ).toBeVisible();
    await active.clock.fastForward(2000);
    expect(writes).toEqual([]);
  });

  for (const action of [
    "local cleanup",
    "discarding a reviewed copy",
    "a failed discard retry",
  ]) {
    test(`${action} keeps schedule autosave paused until a new edit`, async ({
      page,
      context,
    }) => {
      const path = "/admin/schedule?session=demo-session-1";
      await waitForInterface(page, path);
      await createNextScheduleDraft(page);
      const notes = page.getByTestId("schedule-notes-editor");
      await expect(notes.getByLabel("Schedule notes")).toBeEditable();
      await expect(
        notes.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      await context.setOffline(true);
      await notes.getByLabel("Schedule notes").fill("Offline notes to clear");
      await expect.poll(() => countDraftCopies(page)).toBe(1);
      await page.close();
      await context.setOffline(false);
      await context.addCookies([
        { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
      ]);
      const active = await context.newPage();
      await waitForInterface(active, path);
      const editor = active.getByTestId("schedule-notes-editor");
      const restore = editor.getByRole("button", {
        name: "Restore local edits",
      });
      await expect(restore).toBeVisible();
      const writes: string[] = [];
      active.on("request", (request) => {
        if (request.method() !== "POST") return;
        const form = new URLSearchParams(request.postData() ?? "");
        if (form.get("intent") === "save-schedule-notes")
          writes.push(form.get("notes") ?? "");
      });
      const field = editor.getByLabel("Schedule notes");
      await active.clock.install();
      const retryDiscard = action === "a failed discard retry";
      await field.fill(
        retryDiscard ? "Offline notes to clear" : "Private unsaved text",
      );
      if (retryDiscard) {
        await failNextDraftOpen(active);
        await editor
          .getByRole("button", { name: "Discard recovery copy" })
          .click();
        await expect(
          editor.getByText("Draft storage unavailable"),
        ).toBeVisible();
        await editor.getByRole("button", { name: "Retry recovery" }).click();
        await expect(restore).toBeVisible();
        await active.clock.fastForward(2500);
        expect(writes).toEqual([]);
      }
      if (action === "local cleanup") {
        await active
          .getByRole("button", { name: "Clear all local draft copies" })
          .click();
        await acceptConfirm(active);
      } else {
        await editor
          .getByRole("button", { name: "Discard recovery copy" })
          .click();
      }
      await expect(restore).toBeHidden();
      await expect(editor.getByText("Autosave paused")).toBeVisible();
      await active.clock.fastForward(2500);
      expect(writes).toEqual([]);
      expect(await countDraftCopies(active)).toBe(0);
      await field.fill("New notes to save");
      await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
        timeout: 10000,
      });
      expect(writes).toEqual(["New notes to save"]);
      await active.reload();
      await expect(field).toHaveValue("New notes to save");
    });
  }

  test("autosaves revisioned session content and explicitly restores offline schedule notes", async ({
    page,
    context,
  }) => {
    test.slow();
    const title = `Recovery-safe session ${crypto.randomUUID().slice(0, 8)}`;
    const description = "A saved description rendered by the isolated preview.";
    const notes =
      "Restore these draft-only production notes after reconnecting.";
    await waitForInterface(page, "/admin/schedule?session=demo-session-1");
    await createNextScheduleDraft(page);
    await expect(page.getByText(/Version \d+ · Draft/)).toBeVisible();

    const editor = page.getByTestId("session-content-editor");
    await expect(editor.getByLabel("Title")).toHaveValue(
      "The Future of Attendee Engagement",
    );
    await editor.getByLabel("Title").fill(title);
    await editor.getByLabel("Public description").fill(description);
    await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
      timeout: 10_000,
    });

    const preview = page.getByTestId("session-content-preview");
    await expect(preview.getByRole("heading", { name: title })).toBeVisible();
    await preview.getByRole("button", { name: "Mobile" }).click();
    await expect(
      preview.locator("[data-preview-viewport='mobile']"),
    ).toBeVisible();
    await preview.getByRole("button", { name: "Session detail" }).click();
    await expect(preview.getByText(description, { exact: true })).toBeVisible();
    await preview.getByRole("button", { name: "Calendar" }).click();
    await preview
      .getByText("View the exact calendar file speakers will receive", {
        exact: true,
      })
      .click();
    await expect(preview.locator("pre")).toContainText(`SUMMARY:${title}`);

    const publicProgramme = await page.request.get(
      "/api/v1/public/events/future-of-events-2027/programme",
    );
    expect(publicProgramme.ok()).toBeTruthy();
    expect(JSON.stringify(await publicProgramme.json())).not.toContain(title);

    const notesEditor = page.getByTestId("schedule-notes-editor");
    await context.setOffline(true);
    await notesEditor.getByLabel("Schedule notes").fill(notes);
    await expect(
      notesEditor.getByText("Offline", { exact: true }).first(),
    ).toBeVisible();
    await page.waitForTimeout(750);

    await context.setOffline(false);
    await waitForInterface(page, "/admin/schedule?session=demo-session-1");
    const restoredNotesEditor = page.getByTestId("schedule-notes-editor");
    await restoredNotesEditor
      .getByRole("button", { name: "Restore local edits" })
      .click();
    await expect(restoredNotesEditor.getByLabel("Schedule notes")).toHaveValue(
      notes,
    );
    await expect(
      restoredNotesEditor.getByText("Saved", { exact: true }),
    ).toBeVisible({ timeout: 10_000 });

    await waitForInterface(page, "/admin/schedule?session=demo-session-1");
    await expect(
      page.getByTestId("schedule-notes-editor").getByLabel("Schedule notes"),
    ).toHaveValue(notes);
    await expect(
      page.getByTestId("session-content-editor").getByLabel("Title"),
    ).toHaveValue(title);
  });

  test("reviews, approves and restores attributed session content", async ({
    page,
  }) => {
    test.slow();
    const approvedTitle = `Approved content ${crypto.randomUUID().slice(0, 8)}`;
    await waitForInterface(page, "/admin/schedule?session=demo-session-1");
    await createNextScheduleDraft(page);
    const editor = page.getByTestId("session-content-editor");
    const title = editor.getByLabel("Title");
    const checking = editor.getByText("Checking recovery…", { exact: true });
    await expect(title).toBeEditable();
    await expect(checking).toBeHidden();
    await title.fill(approvedTitle);
    await editor
      .getByLabel("Public description")
      .fill("An exact description that is ready for programme approval.");
    await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
      timeout: 10_000,
    });

    await editor.getByRole("link", { name: "Review history" }).click();
    await expect(
      page.getByRole("heading", { name: approvedTitle }),
    ).toBeVisible();
    await page.getByLabel("Next status").selectOption("approved");
    await page
      .getByRole("checkbox", { name: /apply this exact status/i })
      .check();
    await page.getByRole("button", { name: "Change status" }).click();
    await expect(
      page.getByText("Content updated", { exact: true }),
    ).toBeVisible();
    await expect(page.getByLabel("Approved status").first()).toBeVisible();

    await page.getByRole("link", { name: "Open schedule" }).click();
    await expect(title).toHaveValue(approvedTitle);
    await expect(checking).toBeHidden();
    await title.fill("Edited content returns to draft");
    await expect(editor.getByText("Saved", { exact: true })).toBeVisible({
      timeout: 10_000,
    });
    await editor.getByRole("link", { name: "Review history" }).click();
    await expect(page.getByLabel("Draft status").first()).toBeVisible();
    await expect(
      page.getByText("Title:", { exact: true }).first(),
    ).toBeVisible();

    const approvedRevision = page
      .locator("li.card", { hasText: approvedTitle })
      .filter({ has: page.getByLabel("Approved status") });
    await approvedRevision.getByText("Restore this revision").click();
    await approvedRevision
      .getByRole("checkbox", { name: /restore exactly this title/i })
      .check();
    await approvedRevision
      .getByRole("button", { name: "Restore as new draft" })
      .click();
    await expect(
      page.getByText(
        "The selected revision was restored as a new draft revision.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(
      page.getByRole("heading", { name: approvedTitle }),
    ).toBeVisible();
  });

  test("loads retained file versions only when their disclosure opens", async ({
    page,
    request,
  }) => {
    const fixture = await request.post("/demo/fixtures/golden-path", {
      form: {
        intent: "seed_task_evidence",
        confirm: "seed-golden-path-browser-fixture",
      },
      headers: { origin: e2eOrigin },
    });
    expect(fixture.ok(), await fixture.text()).toBeTruthy();

    await waitForInterface(page, "/admin/content");
    const library = page.getByRole("region", { name: "Central files library" });
    await expect(
      library.getByRole("link", { name: "Open task thread" }).first(),
    ).toHaveAttribute("href", /\/admin\/tasks\?task=/);
    const disclosure = library.locator("details").first();
    await expect(disclosure).not.toHaveAttribute("open", "");
    await expect(disclosure.locator("li")).toHaveCount(0);

    const historyResponse = page.waitForResponse((response) =>
      new URL(response.url()).pathname.includes("/versions"),
    );
    await disclosure.locator("summary").click();
    expect((await historyResponse).ok()).toBeTruthy();
    await expect(disclosure.locator("li").first()).toContainText(
      /v\d+ · .*latest/,
    );
  });

  test("configures resources and commits a pointer resize through the authoritative schedule", async ({
    page,
  }) => {
    test.slow();
    await waitForInterface(page, "/admin/event");
    await openRecordPanel(page, "Rooms and capacities");
    const resourceInputs = page.getByLabel(/^New resource for /);
    const resourceCount = await resourceInputs.count();
    expect(resourceCount).toBeGreaterThan(0);
    for (let index = 0; index < resourceCount; index += 1) {
      await resourceInputs.nth(index).fill("livestream crew");
      await page
        .getByRole("button", { name: "Add resource" })
        .nth(index)
        .click();
    }
    await page.getByRole("button", { name: "Save event" }).click();
    await expectStatus(page, "Event settings saved");

    await waitForInterface(page, "/admin/schedule");
    await createNextScheduleDraft(page);
    await expect(page.getByText(/Version \d+ · Draft/)).toBeVisible();
    await page.getByText("Session required resources", { exact: true }).click();
    await page
      .getByRole("checkbox", { name: /livestream crew/i })
      .first()
      .check();
    await page.getByRole("button", { name: "Save required resources" }).click();
    await expectStatus(page, "Session requirements updated");

    await page.getByRole("button", { name: "Day", pressed: false }).click();
    const calendar = page.getByRole("region", {
      name: "day schedule calendar",
    });
    const event = calendar.getByRole("button", {
      name: /The Future of Attendee Engagement.*Main Stage/,
    });
    await event.hover();
    const eventBox = await event.locator("..").boundingBox();
    expect(eventBox).not.toBeNull();
    const scheduleReloads: string[] = [];
    page.on("request", (request) => {
      const url = new URL(request.url());
      const revalidatedRoutes = url.searchParams.get("_routes");
      if (
        request.method() === "GET" &&
        (url.pathname === "/admin/schedule" ||
          (url.pathname === "/admin/schedule.data" &&
            (revalidatedRoutes === null ||
              revalidatedRoutes
                .split(",")
                .includes("routes/schedule-planner"))))
      ) {
        scheduleReloads.push(url.href);
      }
    });
    let releasePlacement = () => {};
    const placementGate = new Promise<void>((resolve) => {
      releasePlacement = resolve;
    });
    await page.route("**/admin/schedule.data*", async (route) => {
      const request = route.request();
      if (
        request.method() === "POST" &&
        request.postData()?.includes("intent=place")
      ) {
        await placementGate;
      }
      await route.continue();
    });
    const resizeRequest = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/admin/schedule.data",
    );
    const handle = event.locator(".schedule-end-resizer");
    await handle.scrollIntoViewIfNeeded();
    const box = await handle.boundingBox();
    if (!box) throw new Error("Schedule resize handle is unavailable");
    const x = box.x + box.width / 2;
    const y = box.y + box.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y - 28, { steps: 8 });
    await page.mouse.up();
    try {
      await expect(page.getByText("Saving schedule change…")).toBeVisible();
      await expect
        .poll(async () => (await event.locator("..").boundingBox())?.height)
        .not.toBe(eventBox!.height);
    } finally {
      releasePlacement();
    }
    expect((await resizeRequest).ok()).toBeTruthy();
    await expectStatus(page, "Session placed");
    expect(scheduleReloads).toEqual([]);
    const savedHeight = (await event.locator("..").boundingBox())!.height;
    const verification = await page.context().newPage();
    try {
      await waitForInterface(verification, "/admin/schedule");
      const day = verification.getByRole("button", {
        name: "Day",
        pressed: false,
      });
      if (await day.isVisible()) await day.click();
      const savedEvent = verification
        .getByRole("region", { name: "day schedule calendar" })
        .getByRole("button", {
          name: /The Future of Attendee Engagement.*Main Stage/,
        });
      await expect
        .poll(
          async () => (await savedEvent.locator("..").boundingBox())?.height,
        )
        .toBe(savedHeight);
    } finally {
      await verification.close();
    }
    const undo = page.getByRole("button", { name: "Undo" });
    await expect(undo).toBeVisible();
    await undo.click();
    await expectStatus(page, "Schedule change undone");
  });

  test("previews and confirms deterministic auto-placement without publishing", async ({
    page,
  }) => {
    test.slow();
    const unique = Date.now();
    const titles = [
      `Auto-place first ${unique}`,
      `Auto-place second ${unique}`,
    ];

    for (const title of titles) {
      await addUnscheduledSession(page, title);
    }

    await waitForInterface(page, "/admin/schedule");
    await createNextScheduleDraft(page);
    await expect(page.getByText(/Version \d+ · Draft/)).toBeVisible();

    const autoPlace = page.getByRole("button", {
      name: "Auto-place unscheduled sessions",
    });
    await expect(autoPlace).toBeEnabled();
    const scenarioName = `First-fit comparison ${unique}`;
    await page.getByLabel("Scenario name").fill(scenarioName);
    await page.getByRole("button", { name: "Review proposed plan" }).click();
    const scenarioPreview = page.getByRole("dialog", {
      name: `Save scenario · ${scenarioName}`,
    });
    await expect(
      scenarioPreview.getByTestId("auto-placement-proposal"),
    ).toHaveCount(2);
    await scenarioPreview.getByLabel(titles[1]).uncheck();
    await scenarioPreview
      .getByRole("button", { name: "Save 1 selected placement" })
      .click();
    await expectStatus(page, /Scenario .* saved/);
    const scenario = page.locator(".schedule-scenario-card").filter({
      hasText: scenarioName,
    });
    await expect(scenario).toContainText("Ready to compare");
    await expect(scenario).toContainText("Selected moves");
    await expect(scenario).toContainText("Warnings");
    await scenario.getByRole("button", { name: "Review saved plan" }).click();
    const savedPreview = page.getByRole("dialog", {
      name: `Scenario · ${scenarioName}`,
    });
    await expect(
      savedPreview.getByTestId("auto-placement-proposal"),
    ).toHaveCount(2);
    for (const title of titles) {
      await expect(
        savedPreview.getByText(title, { exact: true }),
      ).toBeVisible();
    }
    await expect(savedPreview.getByLabel(titles[1])).not.toBeChecked();
    await savedPreview
      .getByRole("button", { name: "Apply 1 selected placement" })
      .click();
    await expect(savedPreview).toBeHidden();
    await expectStatus(page, /Auto-place applied 1 placement/);
    await expect(
      page.getByText(/1 deselected proposal remains unscheduled/),
    ).toBeVisible();
    await expect(scenario).toContainText("Needs refresh");
    await expect(
      page.locator(".schedule-entry-draggable").filter({ hasText: titles[0] }),
    ).toHaveCount(1);
    await expect(
      page.locator(".schedule-entry-draggable").filter({ hasText: titles[1] }),
    ).toHaveCount(0);

    await autoPlace.click();
    const preview = page.getByRole("dialog", {
      name: "Preview auto-placement",
    });
    await expect(preview).toBeVisible();
    await expect(
      preview.getByRole("heading", { name: "Proposed placements" }),
    ).toBeVisible();
    await expect(preview.getByTestId("auto-placement-proposal")).toHaveCount(1);
    await expect(preview.getByText(titles[1], { exact: true })).toBeVisible();
    await preview.getByLabel(titles[1]).uncheck();
    await expect(
      preview.getByRole("button", { name: "Apply 0 selected placements" }),
    ).toBeDisabled();
    await preview.getByLabel(titles[1]).check();
    await expect(
      preview.getByRole("button", { name: "Apply 1 selected placement" }),
    ).toBeEnabled();
    await preview
      .getByRole("button", { name: "Apply 1 selected placement" })
      .click();

    await expectStatus(page, /Auto-place applied 1 placement/);
    await expect(autoPlace).toBeDisabled();
    await expect(
      page.getByRole("heading", { name: "Schedule planner", exact: true }),
    ).toBeFocused();
    await expect(
      page.locator(".schedule-entry-draggable").filter({ hasText: titles[0] }),
    ).toBeVisible();
    await expect(
      page.locator(".schedule-entry-draggable").filter({ hasText: titles[1] }),
    ).toBeVisible();
    await expect(page.getByText(/draft.*not published/i)).toBeVisible();
    await expect(scenario).toContainText("Needs refresh");
    await expect(
      page.locator(".schedule-entry-draggable").filter({ hasText: titles[0] }),
    ).toHaveCount(1);
    await expect(
      page.locator(".schedule-entry-draggable").filter({ hasText: titles[1] }),
    ).toHaveCount(1);

    const publicProgramme = await page.request.get(
      "/api/v1/public/events/future-of-events-2027/programme",
    );
    expect(publicProgramme.ok()).toBeTruthy();
    const publicProgrammeBody = JSON.stringify(await publicProgramme.json());
    expect(publicProgrammeBody).not.toContain(titles[0]);
    expect(publicProgrammeBody).not.toContain(titles[1]);

    await waitForInterface(page, "/admin/schedule");
    await expect(page.getByText(/Version \d+ · Draft/)).toBeVisible();
    await expect(
      page.locator(".schedule-entry-draggable").filter({ hasText: titles[0] }),
    ).toHaveCount(1);
    await expect(
      page.locator(".schedule-entry-draggable").filter({ hasText: titles[1] }),
    ).toHaveCount(1);
  });

  test("explains why an unpublished speaker blocks auto-placement", async ({
    page,
  }) => {
    const unique = Date.now();
    const title = `Auto-place blocked ${unique}`;
    await waitForInterface(page, "/admin/sessions/new");
    const directSession = page.locator("form").filter({
      has: page.getByRole("button", {
        name: "Add session",
        exact: true,
      }),
    });
    await directSession.getByLabel("Session title").fill(title);
    await directSession.getByLabel("Track").selectOption({ index: 1 });
    await directSession
      .getByLabel("Speaker 1 name")
      .fill(`Unpublished Speaker ${unique}`);
    await directSession
      .getByLabel("Email", { exact: true })
      .fill(`auto-place-blocked-${unique}@example.com`);
    await directSession.getByRole("button", { name: "Add session" }).click();

    await expect(page).toHaveURL(/\/admin\/schedule\?session=[^&]+&created=1/u);
    await createNextScheduleDraft(page);
    const readiness = page.getByTestId("auto-placement-readiness");
    await expect(readiness).toContainText(
      "No unscheduled session currently meets the placement rules",
    );
    await expect(readiness).toContainText(title);
    await expect(readiness).toContainText(
      "One or more linked speakers are not published for this event.",
    );
    await expect(
      page.getByRole("button", { name: "Auto-place unscheduled sessions" }),
    ).toBeDisabled();
  });
});

test("schedule contains its room grid and explains mobile scrolling", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 412, height: 915 });
  await waitForInterface(page, "/admin/schedule");

  await expect(
    page.getByText("Scroll sideways to see every room"),
  ).toBeVisible();
  const roomGrid = page.getByRole("region", {
    name: /room schedule\. Scroll horizontally/i,
  });
  await expect(roomGrid).toBeVisible();
  const gridWidth = await roomGrid.evaluate((element) => ({
    client: element.clientWidth,
    scroll: element.scrollWidth,
  }));
  expect(gridWidth.scroll).toBeGreaterThan(gridWidth.client);
  const documentOverflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(documentOverflow).toBeLessThanOrEqual(1);

  await page.evaluate(() => document.fonts.ready);
  const publicProgramme = page.getByRole("link", {
    name: "Open public programme",
  });
  for (const width of [320, 360, 375, 393, 412]) {
    await page.setViewportSize({ width, height: 915 });
    await expect(publicProgramme).toBeInViewport();
    const linkBounds = (await publicProgramme.boundingBox())!;
    const iconBounds = (await publicProgramme.locator("svg").boundingBox())!;
    expect(iconBounds.width).toBeGreaterThanOrEqual(14);
    expect(iconBounds.x).toBeGreaterThanOrEqual(linkBounds.x);
    expect(iconBounds.x + iconBounds.width).toBeLessThanOrEqual(
      linkBounds.x + linkBounds.width,
    );
    expect(
      await publicProgramme.evaluate(
        (element) => element.scrollWidth - element.clientWidth,
      ),
    ).toBeLessThanOrEqual(1);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    if (width === 320 || width === 393) {
      await page.screenshot({
        path: testInfo.outputPath(`schedule-actions-${width}.png`),
      });
    }
  }
  await page.waitForLoadState("networkidle");
});

test("laptop placement selection keeps the calendar wide and details explicit", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await waitForInterface(page, "/admin/schedule?session=demo-session-1");
  const inspector = page.getByTestId("schedule-inspector");
  await expect(inspector).toBeHidden();
  const canvas = page.locator(".schedule-canvas");
  expect((await canvas.boundingBox())!.width).toBeGreaterThan(700);
  await createNextScheduleDraft(page);
  await page.getByText("Place or move with form", { exact: true }).click();
  await page
    .getByRole("combobox", { name: "Session", exact: true })
    .selectOption({ index: 1 });
  await expect(inspector).toBeHidden();
  await page.locator(".schedule-inspector-toggle").click();
  await expect(inspector).toBeVisible();
  await expect(
    page.getByRole("heading", {
      name: "Notes and session content",
      exact: true,
    }),
  ).toBeFocused();
  await expect(
    inspector.getByText("Draft AI copy", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Hide panel" }).click();
  await expect(page.locator(".schedule-inspector-toggle")).toBeFocused();
  await page.getByRole("button", { name: "Create break", exact: true }).click();
  await expect(
    page.getByRole("dialog", { name: "Create break", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(
    page.getByRole("button", { name: "Create break", exact: true }),
  ).toBeFocused();
  const grid = page.locator(".schedule-room-scroll");
  await grid.evaluate((element) => {
    element.scrollTop = 400;
    element.scrollLeft = 250;
  });
  const gridBox = (await grid.boundingBox())!;
  const roomHeader = (await grid.locator(".header").nth(1).boundingBox())!;
  const timeAxis = (await grid.locator(".time").nth(10).boundingBox())!;
  expect(roomHeader.y).toBeGreaterThanOrEqual(gridBox.y);
  expect(roomHeader.y).toBeLessThan(gridBox.y + 60);
  expect(timeAxis.x).toBeGreaterThanOrEqual(gridBox.x);
  expect(timeAxis.x).toBeLessThan(gridBox.x + 75);
  await expect(page.locator(".schedule-day-tabs")).toBeInViewport();
});

for (const viewport of [
  { width: 375, height: 667 },
  { width: 412, height: 915 },
]) {
  test(`mobile schedule content remains reachable at ${viewport.width}×${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await waitForInterface(page, "/admin/schedule");
    const lastAgendaItem = page.locator(".schedule-agenda-item").last();
    await lastAgendaItem.scrollIntoViewIfNeeded();
    await expect(lastAgendaItem).toBeInViewport();
    const roomGrid = page.getByRole("region", {
      name: /room schedule\. Scroll horizontally/i,
    });
    expect(
      await roomGrid.evaluate((element) => element.clientHeight),
    ).toBeGreaterThan(300);
    await roomGrid.scrollIntoViewIfNeeded();
    await roomGrid.focus();
    await page.keyboard.press("PageDown");
    await expect
      .poll(() => roomGrid.evaluate((element) => element.scrollTop))
      .toBeGreaterThan(100);
    const gridBox = (await roomGrid.boundingBox())!;
    const headerBox = (await roomGrid
      .locator(".header")
      .first()
      .boundingBox())!;
    expect(headerBox.y).toBeGreaterThanOrEqual(gridBox.y);
    expect(headerBox.y).toBeLessThan(gridBox.y + 60);

    await page.getByRole("button", { name: "Track", exact: true }).click();
    const lastTrackItem = page
      .locator(".schedule-track-view .card")
      .last()
      .locator(":scope > :last-child");
    await lastTrackItem.scrollIntoViewIfNeeded();
    await expect(lastTrackItem).toBeInViewport();

    for (const name of ["Day", "Week"]) {
      await page.getByRole("button", { name, exact: true }).click();
      const calendar = page.getByRole("region", {
        name: `${name.toLowerCase()} schedule calendar`,
      });
      const frame = calendar.locator(".schedule-standard-scroll-frame");
      await expect
        .poll(() => frame.evaluate((element) => element.clientHeight))
        .toBeGreaterThan(250);
      await frame.scrollIntoViewIfNeeded();
      await expect(frame).toBeInViewport();
    }
  });
}

test("longer tablet tracks expose every placement with keyboard scrolling", async ({
  page,
}) => {
  test.slow();
  const titles = Array.from(
    { length: 7 },
    (_, index) =>
      `Tablet track session ${index + 1}: Practical ways to improve conference operations`,
  );
  for (const title of titles) {
    await waitForInterface(page, "/admin/sessions/new");
    const form = page.locator("form").filter({
      has: page.getByRole("button", {
        name: "Add session",
        exact: true,
      }),
    });
    await form.getByLabel("Session title").fill(title);
    await form.getByLabel("Track").selectOption({ index: 1 });
    await form.getByLabel("Duration (minutes)").fill("5");
    await form.getByLabel("Find existing speaker 1").fill("Priya");
    await form
      .getByRole("button", { name: /Priya Shah.*Already on this event roster/ })
      .click();
    await form
      .getByRole("button", { name: "Add session", exact: true })
      .click();
    await expect(page).toHaveURL(/\/admin\/schedule\?session=[^&]+&created=1/u);
  }
  await createNextScheduleDraft(page);
  await page.getByText("Place or move with form", { exact: true }).click();
  const placement = page.locator("form").filter({
    has: page.locator('input[name="intent"][value="place"]'),
  });
  const starts = await placement
    .getByRole("combobox", { name: /^Start ·/ })
    .locator("option")
    .evaluateAll((options) =>
      options.map((option) => (option as HTMLOptionElement).value),
    );
  for (const [index, title] of titles.entries()) {
    const sessionId = await placement
      .getByRole("combobox", { name: "Session", exact: true })
      .locator("option")
      .filter({ hasText: title })
      .evaluate((option) => (option as HTMLOptionElement).value);
    await placement
      .getByRole("combobox", { name: "Session", exact: true })
      .selectOption(sessionId);
    await placement
      .getByRole("combobox", { name: /^Start ·/ })
      .selectOption(starts[starts.length - 8 + index]);
    await placement
      .getByRole("button", { name: "Place session", exact: true })
      .click();
    await expect(
      placement.getByRole("button", {
        name: "Move or resize session",
        exact: true,
      }),
    ).toBeEnabled();
  }
  await page.setViewportSize({ width: 1024, height: 768 });
  await page.getByRole("button", { name: "Track", exact: true }).click();
  const trackView = page.getByRole("region", {
    name: "Track schedule",
    exact: true,
  });
  await expect
    .poll(() =>
      trackView.evaluate(
        (element) => element.scrollHeight - element.clientHeight,
      ),
    )
    .toBeGreaterThan(100);
  await trackView.scrollIntoViewIfNeeded();
  await trackView.focus();
  await page.keyboard.press("PageDown");
  await expect
    .poll(() => trackView.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(100);
  const lastPlacement = trackView.getByText(titles[titles.length - 1], {
    exact: false,
  });
  await lastPlacement.scrollIntoViewIfNeeded();
  await expect(lastPlacement).toBeInViewport();
});

test("creates a break from the toolbar and leaves it available for placement", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await waitForInterface(page, "/admin/schedule");
  await page.getByRole("button", { name: "Create break", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Create break",
    exact: true,
  });
  await dialog
    .getByRole("textbox", { name: "Label", exact: true })
    .fill("Planning coffee break");
  await dialog
    .getByRole("button", { name: "Create unscheduled break", exact: true })
    .click();
  await expect(dialog).toBeHidden();
  await expectStatus(page, "Break created and ready to place.");
  await expect(
    page
      .locator(".schedule-inbox-list")
      .getByText("Planning coffee break", { exact: true }),
  ).toBeVisible();
  await expect(page.getByTestId("schedule-inspector")).toBeHidden();
});

test("break creation shows validation inside the dialog and prevents duplicate pending submissions", async ({
  page,
}) => {
  await waitForInterface(page, "/admin/schedule");
  await page.getByRole("button", { name: "Create break", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Create break",
    exact: true,
  });
  await dialog.getByRole("textbox", { name: "Label", exact: true }).fill("   ");
  await dialog
    .getByRole("button", { name: "Create unscheduled break", exact: true })
    .click();
  await expect(dialog.getByRole("alert")).toContainText(
    "Break could not be created",
  );
  let releaseCreation = () => {};
  const gate = new Promise<void>((resolve) => {
    releaseCreation = resolve;
  });
  let creations = 0;
  await page.route("**/admin/schedule.data*", async (route) => {
    if (
      route.request().method() === "POST" &&
      route.request().postData()?.includes("intent=create-break")
    ) {
      creations++;
      await gate;
    }
    await route.continue();
  });
  await dialog
    .getByRole("textbox", { name: "Label", exact: true })
    .fill("Validated coffee break");
  await dialog
    .getByRole("button", { name: "Create unscheduled break", exact: true })
    .click();
  try {
    await expect(
      dialog.getByRole("button", { name: "Creating break…", exact: true }),
    ).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeVisible();
    expect(creations).toBe(1);
  } finally {
    releaseCreation();
  }
  await expect(dialog).toBeHidden();
  await expectStatus(page, "Break created and ready to place.");
  await expect(
    page.getByRole("button", { name: "Create break", exact: true }),
  ).toBeFocused();
  await page.getByRole("button", { name: "Create break", exact: true }).click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("alert")).toHaveCount(0);
});

test("a committed break warning offers close instead of another creation", async ({
  page,
}) => {
  await waitForInterface(page, "/admin/schedule");
  await page.route("**/admin/schedule.data*", async (route) => {
    if (
      route.request().method() !== "POST" ||
      !route.request().postData()?.includes("intent=create-break")
    ) {
      await route.continue();
      return;
    }
    const response = await route.fetch();
    expect(response.ok()).toBeTruthy();
    // The break is really stored. Only the follow-up warning is simulated,
    // using React Router's ordinary single-fetch result envelope.
    const body = `${JSON.stringify([
      { _1: 2 },
      "data",
      { _3: 4, _5: 6, _7: 8 },
      "ok",
      false,
      "committed",
      true,
      "error",
      "Break created. Test-only follow-up warning.",
    ])}\n`;
    await route.fulfill({ response, status: 207, body });
  });
  await page.getByRole("button", { name: "Create break", exact: true }).click();
  const dialog = page.getByRole("dialog", {
    name: "Create break",
    exact: true,
  });
  await dialog
    .getByRole("textbox", { name: "Label", exact: true })
    .fill("Committed coffee break");
  await dialog
    .getByRole("button", { name: "Create unscheduled break", exact: true })
    .click();
  await expect(dialog.getByRole("status")).toContainText(
    "Test-only follow-up warning",
  );
  await expect(
    dialog.getByRole("button", {
      name: "Create unscheduled break",
      exact: true,
    }),
  ).toHaveCount(0);
  await dialog
    .locator(".modal-foot")
    .getByRole("button", { name: "Close", exact: true })
    .click();
  await expect(dialog).toBeHidden();
  await expectStatus(page, "Test-only follow-up warning");
  await expect(
    page
      .locator(".schedule-inbox-list")
      .getByText("Committed coffee break", { exact: true }),
  ).toHaveCount(1);
});

for (const ok of [true, false]) {
  test(`an incomplete break response (ok=${ok}) shows an error and prevents retrying`, async ({
    page,
  }) => {
    await waitForInterface(page, "/admin/schedule");
    await page.route("**/admin/schedule.data*", async (route) => {
      if (
        route.request().method() !== "POST" ||
        !route.request().postData()?.includes("intent=create-break")
      ) {
        await route.continue();
        return;
      }
      // Inject a broken response contract without performing a mutation.
      // A real ambiguous response may have committed, so retry must be blocked.
      await route.fulfill({
        status: 200,
        contentType: "text/x-script",
        body: `${JSON.stringify([{ _1: 2 }, "data", { _3: 4 }, "ok", ok])}\n`,
      });
    });
    await page
      .getByRole("button", { name: "Create break", exact: true })
      .click();
    const dialog = page.getByRole("dialog", {
      name: "Create break",
      exact: true,
    });
    await dialog
      .getByRole("button", { name: "Create unscheduled break", exact: true })
      .click();
    await expect(
      dialog.getByText("Check break creation", { exact: true }),
    ).toBeVisible();
    await expect(dialog).toContainText(
      "Break creation returned an invalid response.",
    );
    await expect(
      dialog.getByRole("button", {
        name: "Create unscheduled break",
        exact: true,
      }),
    ).toHaveCount(0);
    await dialog
      .locator(".modal-foot")
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await expect(dialog).toBeHidden();
  });
}

test("alternate calendar views fit the laptop canvas and retain bounded scrolling on smaller screens", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await waitForInterface(page, "/admin/schedule");
  for (const name of ["Day", "Week"]) {
    await page
      .getByRole("button", { name, exact: true, pressed: false })
      .click();
    const calendar = page.getByRole("region", {
      name: `${name.toLowerCase()} schedule calendar`,
    });
    await expect(calendar).toBeVisible();
    await expect
      .poll(async () => {
        const frame = calendar.locator(".schedule-standard-scroll-frame");
        const canvasBox = await frame.boundingBox();
        const clientHeight = await frame.evaluate(
          (element) => element.clientHeight,
        );
        const calendarBox = await calendar.getByRole("grid").boundingBox();
        return calendarBox && canvasBox
          ? calendarBox.y + calendarBox.height - canvasBox.y - clientHeight
          : Number.POSITIVE_INFINITY;
      })
      .toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 1024, height: 768 });
  await page
    .getByRole("button", { name: "Room", exact: true, pressed: false })
    .click();
  await expect(page.locator(".schedule-day-tabs")).toBeInViewport();
  const stageBox = (await page.locator(".schedule-stage").boundingBox())!;
  const sourceBox = (await page.locator(".schedule-source").boundingBox())!;
  expect(sourceBox.y).toBeGreaterThanOrEqual(stageBox.y + stageBox.height);
  const scroll = page.locator(".schedule-room-scroll");
  await expect
    .poll(async () =>
      scroll.evaluate((element) => element.scrollHeight - element.clientHeight),
    )
    .toBeGreaterThan(100);
  await scroll.scrollIntoViewIfNeeded();
  await scroll.evaluate((element) => {
    element.scrollTop += 400;
  });
  const scrollBox = (await scroll.boundingBox())!;
  const headerBox = (await scroll.locator(".header").first().boundingBox())!;
  expect(headerBox.y).toBeGreaterThanOrEqual(scrollBox.y);
  expect(headerBox.y).toBeLessThan(scrollBox.y + 60);
});
