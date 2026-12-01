import { expect, type Page, test } from "@playwright/test";

import { e2eOrigin } from "./support/e2e-origin";
import { openRecordPanel } from "./support/open-record-panel";
import { resetDemoEvent } from "./support/reset-demo-event";

async function waitForInterface(page: Page, path: string) {
  const response = await page.goto(path);
  expect(response?.ok()).toBeTruthy();
  await page.locator("body[data-hydrated='true']").waitFor();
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
    await editor.getByLabel("Title").fill(approvedTitle);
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
    await editor.getByLabel("Title").fill("Edited content returns to draft");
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
      await expect(page).toHaveURL(
        /\/admin\/schedule\?session=[^&]+&created=1/u,
      );
      await expect(
        page.getByRole("status").filter({ hasText: "Direct session created" }),
      ).toContainText("selected for placement");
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
