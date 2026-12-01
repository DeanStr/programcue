import { expect, test } from "@playwright/test";
import {
  acceptConfirm,
  confirmDialog,
  dismissConfirm,
} from "./support/confirm-dialog";
import { e2eOrigin } from "./support/e2e-origin";
import { openRecordPanel } from "./support/open-record-panel";
import { resetDemoEvent } from "./support/reset-demo-event";
import { resetDemoSubmissions } from "./support/reset-demo-submissions";

const FIXTURE_CONFIRMATION = "seed-golden-path-browser-fixture";

test.beforeEach(async ({ context }) => {
  await context.addCookies([
    {
      name: "program_cue_event",
      value: "evt-foe-2025",
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
});

async function waitForInterface(
  page: import("@playwright/test").Page,
  path: string,
) {
  const response = await page.goto(path);
  expect(response?.ok()).toBeTruthy();
  await page.locator("body[data-hydrated='true']").waitFor();
}

test("event cloning shows its copy boundary and records a clean event", async ({
  page,
}) => {
  await page.context().addCookies([
    {
      name: "program_cue_demo_identity",
      value: "owner",
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  const unique = Date.now();
  await waitForInterface(page, "/admin/events/new");
  await page.getByLabel("Event name").fill(`Browser clone source ${unique}`);
  await page.getByLabel("Public slug").fill(`browser-clone-source-${unique}`);
  await page.getByRole("button", { name: "Create blank event" }).click();
  await expect(page).toHaveURL(/\/admin\/command$/);
  await expect(page.locator(".event-switcher strong")).toHaveText(
    `Browser clone source ${unique}`,
  );

  await waitForInterface(page, "/admin/events/clone");
  await expect(
    page.getByRole("heading", { name: /Clone Browser clone source/ }),
  ).toBeVisible();
  await expect(page.getByText("Intentionally excluded")).toBeVisible();
  await page.getByLabel("Event name").fill(`Browser clone event ${unique}`);
  await page.getByLabel("Public slug").fill(`browser-clone-event-${unique}`);
  await page.getByRole("button", { name: "Create clean clone" }).click();
  await acceptConfirm(page);
  const cloneStatus = page
    .getByRole("main")
    .getByRole("status")
    .filter({ hasText: "Clone complete" });
  await expect(cloneStatus).toBeVisible();
  await expect(
    page.getByRole("link", { name: "View the clone record" }),
  ).toBeVisible();
});

test("blank event creation publishes starter emails and makes repository authority explicit", async ({
  page,
}) => {
  const unique = Date.now();
  await page.context().addCookies([
    {
      name: "program_cue_demo_identity",
      value: "owner",
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  await waitForInterface(page, "/admin/events/new");
  await expect(page.getByRole("heading", { name: "New event" })).toBeVisible();
  await expect(page.getByText("Empty by design")).toBeVisible();
  // The demo organisation has a postal address, so emails can be published.
  await expect(
    page.getByText(
      "Published submission confirmation and decision emails in starter wording",
      { exact: false },
    ),
  ).toBeVisible();
  await expect(page.getByLabel("Reuse verified sender")).toHaveValue("");
  await expect(
    page.getByLabel("Reuse verified sender").getByRole("option", {
      name: "None — configure later",
    }),
  ).toHaveCount(1);
  await page.getByText("Advanced storage settings", { exact: true }).click();
  await expect(
    page.getByRole("radio", { name: /Program Cue — recommended/ }),
  ).toBeChecked();
  await page.getByRole("radio", { name: /Airtable/ }).check();
  await expect(page.getByLabel("Reuse verified sender")).toHaveCount(0);
  await expect(page.getByLabel("Personal access token")).toBeVisible();
  await expect(page.getByLabel("Base ID")).toBeVisible();
  await page.getByRole("radio", { name: /Program Cue — recommended/ }).check();
  await page.getByLabel("Event name").fill(`Browser blank event ${unique}`);
  await expect(page.getByLabel("Public slug")).toHaveValue(
    `browser-blank-event-${unique}`,
  );
  await page.getByLabel("Public slug").fill("");
  await page.getByLabel("Public slug").pressSequentially("custom-event-");
  await expect(page.getByLabel("Public slug")).toHaveValue("custom-event-");
  await page.getByLabel("Public slug").press("Tab");
  await expect(page.getByLabel("Public slug")).toHaveValue("custom-event");
  await page.getByLabel("Public slug").fill(`custom-event-${unique}`);
  await expect(page.getByText("Public slug is available.")).toBeVisible();
  await page.getByRole("button", { name: "Create blank event" }).click();
  await expect(page).toHaveURL(/\/admin\/command$/);
  await expect(
    page.getByText("No submissions yet", { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Prepare the call for speakers" }),
  ).toBeVisible();
  await expect(page.locator(".event-switcher strong")).toHaveText(
    `Browser blank event ${unique}`,
  );
  await waitForInterface(page, "/admin/command");
  await expect(
    page.getByRole("heading", { name: "Programme setup", level: 2 }),
  ).toBeVisible();
  await expect(page.getByText("0 of 4 phases ready")).toBeVisible();
  for (const phase of [
    "Set up",
    "Collect and decide",
    "Prepare speakers",
    "Publish and verify",
  ]) {
    await expect(page.getByRole("heading", { name: phase })).toBeVisible();
  }
  await expect(
    page.getByRole("link", { name: /Publish an application form/ }),
  ).toHaveAttribute("href", "/admin/submissions/form");

  await page
    .getByRole("link", { name: "Prepare the call for speakers" })
    .click();
  await expect(
    page.getByRole("heading", { name: "Form builder" }),
  ).toBeVisible();
  await page.getByRole("link", { name: "Add a programme track" }).click();
  await openRecordPanel(page, "Programme tracks");
  await page.getByLabel("New track").fill("Community");
  await page.getByRole("button", { name: "Add track", exact: true }).click();
  await page.getByRole("button", { name: "Save event" }).click();
  await expect(
    page.getByText("Event settings saved.", { exact: true }),
  ).toBeVisible();
  await waitForInterface(page, "/admin/command");
  await page
    .getByRole("link", { name: "Prepare the call for speakers" })
    .click();
  await page.getByText("Form properties", { exact: true }).click();
  await page.getByLabel("Form name").fill(`Pilot CFP ${unique}`);
  const publicSlug = `pilot-cfp-${unique}`;
  await page.getByLabel("Public URL slug").fill(publicSlug);
  await page.getByRole("button", { name: "Save draft" }).click();
  await expect(page).toHaveURL(/[?&]form=/);
  await page.getByRole("button", { name: "Publish version" }).click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Confirm publication" })
    .click();
  await expect(
    page.getByText(/Published a new immutable form version/),
  ).toBeVisible();
  const published = page.getByRole("link", { name: /Open public form/ });
  await expect(published).toHaveAttribute("href", `/apply/${publicSlug}`);
  const guest = await page.context().browser()!.newContext();
  try {
    const publicPage = await guest.newPage();
    const response = await publicPage.goto(
      new URL(`/apply/${publicSlug}`, page.url()).href,
    );
    expect(response?.status()).toBe(200);
    await expect(
      publicPage.getByRole("heading", {
        name: `Browser blank event ${unique}`,
        level: 1,
      }),
    ).toBeVisible();
    await expect(publicPage).toHaveTitle(new RegExp(`Pilot CFP ${unique}`));
    await expect(
      publicPage.getByRole("button", { name: "Start application" }),
    ).toBeVisible();
  } finally {
    await guest.close();
  }

  await waitForInterface(page, "/admin/communications");
  for (const template of ["Submission confirmation", "Proposal decision"]) {
    await expect(
      page.getByRole("link", {
        name: new RegExp(`^${template}.*v1 · Starter wording.*Live$`, "u"),
      }),
    ).toBeVisible();
  }
  await expect(page.getByText(/^No published .* email$/u)).toHaveCount(0);
  await page.getByRole("link", { name: /^Proposal decision/u }).click();
  // On a phone the starter decision subject and body wrap; both fields grow
  // to show all of it instead of clipping.
  await page.setViewportSize({ width: 390, height: 844 });
  const subject = page.getByRole("textbox", { name: "Subject", exact: true });
  await expect(subject).toHaveValue(
    "Decision on {{submission.title}} for {{event.name}}",
  );
  for (const field of [
    subject,
    page.getByRole("textbox", { name: "Message", exact: true }),
  ]) {
    const [scrollHeight, clientHeight, lineHeight] = await field.evaluate(
      (element) => [
        element.scrollHeight,
        element.clientHeight,
        Number.parseFloat(getComputedStyle(element).lineHeight),
      ],
    );
    expect(scrollHeight).toBeLessThanOrEqual(clientHeight + 1);
    if (field === subject)
      expect(clientHeight).toBeGreaterThan(lineHeight * 1.5);
  }
});

test("failed Airtable creation stays inaccessible until D1 is explicitly selected", async ({
  page,
  request,
}) => {
  await page.context().addCookies([
    {
      name: "program_cue_demo_identity",
      value: "owner",
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  const fixture = await request.post("/demo/fixtures/golden-path", {
    form: {
      intent: "seed_event_repository_recovery",
      confirm: FIXTURE_CONFIRMATION,
    },
    headers: { origin: e2eOrigin },
  });
  const fixtureText = await fixture.text();
  expect(fixture.ok(), fixtureText).toBeTruthy();
  const seeded = JSON.parse(fixtureText) as {
    eventId: string;
    recoveryPath: string;
    providerCalled: boolean;
  };
  expect(seeded.providerCalled).toBe(false);

  await waitForInterface(page, "/events/select");
  await expect(
    page.getByText("Airtable recovery browser fixture", { exact: true }),
  ).toHaveCount(0);

  await waitForInterface(page, "/admin/event");
  await expect(
    page.getByRole("heading", { name: "Incomplete events" }),
  ).toBeVisible();
  await page
    .getByRole("link", { name: "Recover Airtable recovery browser fixture" })
    .click();
  await expect(page).toHaveURL(seeded.recoveryPath);
  await expect(
    page.getByRole("heading", { name: "Airtable recovery browser fixture" }),
  ).toBeVisible();
  await expect(
    page.getByText("Provisioning failed", { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/no provider request was made/)).toBeVisible();
  await expect(page.getByLabel("Base ID")).toHaveValue("");
  await expect(page.getByLabel("Rooms table")).toHaveValue("");

  await page
    .getByRole("button", { name: "Keep this event in Program Cue" })
    .click();
  await acceptConfirm(page);
  await expect(
    page.getByText("Recovery complete", { exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Open recovered event" }).click();
  await expect(page).toHaveURL(/\/admin\/event$/);
  await expect(
    page.getByRole("heading", { name: "Event settings" }),
  ).toBeVisible();
});

test("CSV import exposes a durable preview before confirming", async ({
  page,
}) => {
  await page.context().addCookies([
    {
      name: "program_cue_demo_identity",
      value: "owner",
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  await waitForInterface(page, "/admin/operations?panel=exports");
  await expect(
    page.getByRole("button", { name: "Participant readiness CSV" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Session staffing CSV" }),
  ).toBeVisible();
  const exported = await page.request.post("/admin/exports/rooms.csv", {
    headers: { origin: e2eOrigin },
    form: { idempotencyKey: crypto.randomUUID() },
  });
  expect(exported.ok()).toBeTruthy();
  expect(await exported.text()).toContain("id,name,capacity,position,status");
  const csv = [
    "name,building,level,capacity,position,status",
    "Main Stage,,,1200,0,active",
  ].join("\n");

  await waitForInterface(page, "/admin/operations?panel=imports");
  await page.getByLabel("Record type").selectOption("rooms");
  await page.getByLabel("CSV file").setInputFiles({
    name: "rooms.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(csv),
  });
  await page.getByRole("button", { name: "Preview import" }).click();
  await expect(page).toHaveURL(/panel=imports&operation=/);
  const operationId = new URL(page.url()).searchParams.get("operation");
  expect(operationId).toBeTruthy();
  await expect(page.getByText("Preview ready to commit")).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Record-level results" }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Confirm import" }).click();
  await acceptConfirm(page);
  const importStatus = page
    .getByRole("main")
    .getByRole("status")
    .filter({ hasText: /Imported \d+ rooms records/ });
  await expect(importStatus).toBeVisible();
  const operationRow = page
    .getByRole("list", { name: "Background operations" })
    .getByRole("listitem")
    .filter({ hasText: operationId! });
  await expect(
    operationRow.getByRole("link", { name: /Data import/ }),
  ).toBeVisible();
});

test("task import previews disclose every lifecycle transition before confirmation", async ({
  page,
  request,
}) => {
  await resetDemoEvent(request);
  await page.context().addCookies([
    {
      name: "program_cue_demo_identity",
      value: "owner",
      domain: "127.0.0.1",
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    },
  ]);
  const csv = [
    "id,title,description,targetType,targetId,ownerEmail,status,statusReason,impact,dueAt",
    "task-demo-handbook,Read the speaker handbook,Read and acknowledge the current handbook,speaker,person-demo-speaker,priya.speaker@example.com,waived,No longer required,medium,",
  ].join("\n");

  await waitForInterface(page, "/admin/operations?panel=imports");
  await page.getByLabel("Record type").selectOption("tasks");
  await page.getByLabel("CSV file").setInputFiles({
    name: "task-lifecycle.csv",
    mimeType: "text/csv",
    buffer: Buffer.from(csv),
  });
  await page.getByRole("button", { name: "Preview import" }).click();
  await expect(page).toHaveURL(/panel=imports&operation=/);
  const operationId = new URL(page.url()).searchParams.get("operation");
  expect(operationId).toBeTruthy();

  await expect(page.getByText("1 task lifecycle change")).toBeVisible();
  await expect(
    page.getByText("Not started → Waived (waive)", { exact: false }).first(),
  ).toBeVisible();
  await expect(
    page.getByRole("cell", {
      name: "Task status: Not started → Waived (waive)",
    }),
  ).toBeVisible();

  await page.getByRole("button", { name: "Confirm import" }).click();
  await expect(confirmDialog(page)).toContainText(
    "1 listed task lifecycle change",
  );
  await dismissConfirm(page);
  await expect(page.getByText("Preview ready to commit")).toBeVisible();

  const operationRow = page
    .getByRole("list", { name: "Background operations" })
    .getByRole("listitem")
    .filter({ hasText: operationId! });
  await operationRow.getByRole("button", { name: "Cancel" }).click();
  await expect(
    confirmDialog(page).locator("[data-pc-confirm='cancel']"),
  ).toBeFocused();
  await acceptConfirm(page);
  await expect(
    page.getByRole("main").getByRole("status").filter({
      hasText: "This operation was cancelled before any external work began.",
    }),
  ).toBeVisible();
});

test("session tags and archive state use preview, confirmation and real undo", async ({
  page,
  request,
}) => {
  test.setTimeout(60_000);
  await resetDemoSubmissions(request);
  const unique = Date.now();
  const title = `Sponsor briefing bulk ${unique}`;
  try {
    await waitForInterface(page, "/admin/schedule");
    await page.getByRole("link", { name: "Add session", exact: true }).click();
    const directSessionForm = page.locator("form").filter({
      has: page.getByRole("button", { name: "Add session" }),
    });
    await directSessionForm.getByLabel("Session title").fill(title);
    await directSessionForm.getByLabel("Track").selectOption({ index: 1 });
    await directSessionForm
      .getByLabel("Description")
      .fill("A disposable session used to exercise reviewed bulk changes.");
    await directSessionForm
      .getByLabel("Speaker 1 name")
      .fill("Bulk Browser Speaker");
    await directSessionForm
      .getByLabel("Email")
      .fill(`sponsor-bulk-${unique}@example.com`);
    await directSessionForm
      .getByRole("button", { name: "Add session" })
      .click();
    const directSessionStatus = page
      .getByRole("main")
      .getByRole("status")
      .filter({ hasText: "Direct session created" });
    await expect(directSessionStatus).toBeVisible();

    await waitForInterface(page, "/admin/sessions/bulk");
    const sessionsTable = page.getByRole("table", {
      name: "Sessions available for bulk update",
    });
    await sessionsTable
      .getByRole("checkbox", { name: `Select ${title}`, exact: true })
      .check();
    await page.getByLabel("New tag name").fill(`Browser tag ${unique}`);
    await page
      .getByRole("button", { name: "Preview affected records" })
      .click();
    await expect(page).toHaveURL(/operation=/);
    await expect(
      page.getByRole("heading", { name: "2. Review and confirm" }),
    ).toBeVisible();
    await expect(page.getByText(/No tags → Browser tag/)).toBeVisible();
    await page.getByRole("button", { name: "Confirm exact changes" }).click();
    await acceptConfirm(page);
    const main = page.getByRole("main");
    await expect(
      main
        .getByRole("status")
        .filter({ hasText: "confirmed changes were applied" }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Prepare five-minute undo" })
      .click();
    await acceptConfirm(page);
    await expect(
      main.getByRole("status").filter({ hasText: "inverse changes are ready" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Confirm exact changes" }).click();
    await acceptConfirm(page);
    await expect(
      main
        .getByRole("status")
        .filter({ hasText: "confirmed changes were applied" }),
    ).toBeVisible();

    await waitForInterface(page, "/admin/sessions/bulk");
    await page.locator('select[name="action"]').selectOption("archive");
    await page
      .getByRole("table", { name: "Sessions available for bulk update" })
      .getByRole("checkbox", { name: `Select ${title}`, exact: true })
      .check();
    await page
      .getByRole("button", { name: "Preview affected records" })
      .click();
    await expect(page.getByText("unscheduled → archived")).toBeVisible();
    await page.getByRole("button", { name: "Confirm exact changes" }).click();
    await acceptConfirm(page);
    await expect(
      main
        .getByRole("status")
        .filter({ hasText: "confirmed changes were applied" }),
    ).toBeVisible();
    await page
      .getByRole("button", { name: "Prepare five-minute undo" })
      .click();
    await acceptConfirm(page);
    await expect(page.getByText("archived → unscheduled")).toBeVisible();
    await page.getByRole("button", { name: "Confirm exact changes" }).click();
    await acceptConfirm(page);
    await expect(
      main
        .getByRole("status")
        .filter({ hasText: "confirmed changes were applied" }),
    ).toBeVisible();
  } finally {
    await resetDemoSubmissions(request);
  }
});
