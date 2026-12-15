import { readFile } from "node:fs/promises";
import { expect, type Locator, type Page, test } from "@playwright/test";
import { acceptConfirm } from "./support/confirm-dialog";
import {
  countDraftCopies,
  delayNextRecoveryOpen,
  failNextDraftDelete,
  failNextDraftOpen,
  holdNextDraftWrite,
  readStoredDrafts,
} from "./support/draft-recovery";
import { e2eOrigin } from "./support/e2e-origin";
import {
  runLocalFixtureCommand,
  seedApplicantVideo,
} from "./support/local-fixtures";
import {
  applicationTurnstileAppearances,
  completeApplicationTurnstile,
  installApplicationTurnstileMock,
  waitForApplicationTurnstileActions,
} from "./support/mock-turnstile";
import { resetDemoSubmissions } from "./support/reset-demo-submissions";

async function dragWithPointer(page: Page, source: Locator, target: Locator) {
  await expect(target).toBeVisible();
  await target.scrollIntoViewIfNeeded();
  const sourceStartsInCanvas = await source.evaluate((element) =>
    Boolean(element.closest(".fb-canvas-page")),
  );
  const canvas = page.locator(".fb-canvas-page");
  const canvasBox = await canvas.boundingBox();
  const visibleSourceBox = await source.boundingBox();
  if (sourceStartsInCanvas && canvasBox && visibleSourceBox) {
    const topMargin = canvasBox.y + 24;
    if (visibleSourceBox.y < topMargin) {
      await canvas.evaluate(
        (element, distance) => element.scrollBy({ top: distance }),
        visibleSourceBox.y - topMargin,
      );
    }
  } else {
    await target.evaluate((element) => {
      const scrollport = element.closest(".fb-canvas-page");
      if (!(scrollport instanceof HTMLElement)) return;
      const targetRect = element.getBoundingClientRect();
      const scrollportRect = scrollport.getBoundingClientRect();
      if (
        targetRect.top + targetRect.height / 2 >
        scrollportRect.top + scrollportRect.height * 0.75
      ) {
        scrollport.scrollBy({ top: scrollportRect.height * 0.2 });
      }
    });
  }
  await expect(source).toBeVisible();
  const sourceBox = await source.boundingBox();
  const targetBox = await target.boundingBox();
  if (!sourceBox || !targetBox) {
    throw new Error("Drag source and insertion target need visible bounds.");
  }

  await page.mouse.move(
    sourceBox.x + sourceBox.width / 2,
    sourceBox.y + sourceBox.height / 2,
  );
  await page.mouse.down();
  await page.mouse.move(
    sourceBox.x + sourceBox.width / 2 + 8,
    sourceBox.y + sourceBox.height / 2 + 8,
    { steps: 2 },
  );
  await page.mouse.move(
    targetBox.x + targetBox.width / 2,
    targetBox.y + targetBox.height / 2,
    { steps: 12 },
  );
  if ((await target.getAttribute("data-drop-index")) !== null) {
    await expect(target).toHaveClass(/is-over/);
  }
  await page.mouse.up();
}

/** The palette shows the common types; the rest open below them. A click
 *  before hydration does nothing, so wait for it and confirm the toggle. */
async function showAllFieldTypes(page: Page) {
  await page.locator("body[data-hydrated='true']").waitFor();
  const editor = page.getByLabel("Visual call-for-speakers form editor");
  await editor.getByRole("button", { name: "More types" }).click();
  await expect(
    editor.getByRole("button", { name: "Fewer types" }),
  ).toHaveAttribute("aria-expanded", "true");
}

async function setStableFieldId(page: Page, fieldId: string) {
  const advancedIdentity = page
    .locator("details")
    .filter({ hasText: "Advanced identity" });
  if ((await advancedIdentity.getAttribute("open")) === null) {
    await advancedIdentity.locator("summary").click();
  }
  const allowIdChange = advancedIdentity.getByLabel(
    "Allow this stable ID to change",
  );
  const stableFieldId = advancedIdentity.getByLabel("Stable field ID");
  await expect(allowIdChange).not.toBeChecked();
  await allowIdChange.check();
  await expect(stableFieldId).toBeEnabled();
  await stableFieldId.fill(fieldId);
}

test.describe
  .serial("submissions vertical slice", () => {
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
    });

    test.beforeAll(async ({ request }) => {
      await resetDemoSubmissions(request, { verifiedLocalSender: true });
    });

    test.afterAll(async ({ request }) => {
      await resetDemoSubmissions(request);
    });

    test("administrator edits and publishes an immutable form version", async ({
      page,
    }) => {
      const unique = Date.now();
      await page.goto("/admin/submissions/form");
      await expect(
        page.getByRole("heading", { name: "Form builder" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Save draft" }),
      ).toBeEnabled();
      await page.getByText("Form properties", { exact: true }).click();
      await page.getByLabel("Opening date").fill("2020-01-01");
      await page.getByLabel("Closing date").fill("2035-12-31");
      await page.getByLabel("Total submission capacity").fill("100");
      await page.getByLabel("Maximum submissions per person").fill("10");
      await expect(
        page.getByText("The closing-date change is still a draft"),
      ).toBeVisible();
      await page
        .getByLabel("Introduction")
        .fill(
          "Bring a practical idea, evidence from real delivery, and a clear attendee takeaway.",
        );
      const formEditor = page.getByRole("region", {
        name: "Visual call-for-speakers form editor",
      });
      await showAllFieldTypes(page);
      await formEditor.getByRole("button", { name: "Add URL" }).click();
      await setStableFieldId(page, `takeaway_url_${unique}`);
      await page
        .getByLabel("Label", { exact: true })
        .fill(`Attendee takeaway link ${unique}`);
      const invitationHeading = `Bring your clearest idea ${unique}`;
      const invitationText =
        "Explain the practical lesson and what attendees will be able to use.";
      await page.getByText("Form properties", { exact: true }).click();
      await page.getByText("Public landing page", { exact: true }).click();
      await page.getByLabel("Invitation heading").fill(invitationHeading);
      await page.getByLabel("Invitation copy").fill(invitationText);
      await page.getByRole("button", { name: "Save draft" }).click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Draft form saved.",
        }),
      ).toBeVisible();
      await expect(
        page.getByText("The closing-date change is still a draft"),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Publish version" }),
      ).toBeEnabled();
      await page.reload();
      await page.getByText("Form properties", { exact: true }).click();
      await expect(page.getByLabel("Opening date")).toHaveValue("2020-01-01");
      await expect(page.getByLabel("Total submission capacity")).toHaveValue(
        "100",
      );
      await expect(
        page.getByLabel("Maximum submissions per person"),
      ).toHaveValue("10");
      await page.getByText("Public landing page", { exact: true }).click();
      await expect(page.getByLabel("Invitation heading")).toHaveValue(
        invitationHeading,
      );
      await expect(page.getByLabel("Invitation copy")).toHaveValue(
        invitationText,
      );
      await page.getByRole("button", { name: "Publish version" }).click();
      await expect(
        page.getByRole("heading", {
          name: "Publish this application form version?",
        }),
      ).toBeVisible();
      await expect(
        page.getByText(
          "will immediately replace the current public application",
        ),
      ).toBeVisible();
      await page.getByRole("button", { name: "Confirm publication" }).click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Published a new immutable form version",
        }),
      ).toBeVisible();
      await expect(page.getByText("published").first()).toBeVisible();
      await page.getByLabel("Public URL").fill(`unsaved-public-url-${unique}`);
      await expect(
        page.getByRole("link", { name: /Open public form/ }),
      ).toHaveAttribute("href", "/apply/form");
      await page
        .context()
        .grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.getByRole("button", { name: "Copy public form link" }).click();
      await expect(page.getByText("Public form link copied.")).toBeVisible();
      const expectedPublicFormUrl = new URL("/apply/form", page.url()).href;
      await expect
        .poll(() => page.evaluate(() => navigator.clipboard.readText()))
        .toBe(expectedPublicFormUrl);
      await page.goto("/apply/form");
      await expect(
        page.getByRole("heading", { name: invitationHeading }),
      ).toBeVisible();
      await expect(page.getByText(invitationText)).toBeVisible();
    });

    test("native visual form authoring supports drag creation and reordering", async ({
      page,
    }) => {
      test.setTimeout(60_000);
      const visualLabel = `Session title visual ${Date.now()}`;
      await page.goto("/admin/submissions/form");

      const editor = page.getByLabel("Visual call-for-speakers form editor");
      await expect(editor).toBeVisible();
      const fields = editor.locator(".fb-canvas-field");
      const initialFieldCount = await fields.count();
      const initialFieldIds = await fields.evaluateAll((elements) =>
        elements.map((element) => element.getAttribute("data-field-id")),
      );
      await expect(editor.locator('[data-field-id="materials"]')).toContainText(
        "Shown when Format = Workshop",
      );

      // The palette shows the common types; the rest open below them and
      // stay draggable.
      await expect(
        editor.getByRole("button", { name: "Add Video upload or URL" }),
      ).toHaveCount(0);
      await expect(
        editor.getByRole("button", { name: "More types" }),
      ).toHaveAttribute("aria-expanded", "false");
      await showAllFieldTypes(page);
      await editor
        .getByRole("button", { name: "Add Video upload or URL" })
        .click();
      await expect(fields).toHaveCount(initialFieldCount);
      await expect(
        page.getByRole("alert").filter({
          hasText: "A form can contain at most one native video upload field.",
        }),
      ).toBeVisible();
      await expect(page.getByRole("alert")).toHaveCount(1);
      await expect(page.getByText("Canvas action blocked")).toBeVisible();

      await page
        .getByRole("button", { name: "Move Format down" })
        .press("Enter");
      await expect(fields.nth(3)).toHaveAttribute("data-field-id", "format");
      await expect(fields.nth(4)).toHaveAttribute("data-field-id", "materials");
      await expect(
        page.getByRole("alert").filter({
          hasText:
            "Materials and room setup” must remain after “Format” because its condition depends on that field.",
        }),
      ).toBeVisible();
      await expect(page.getByText("Change blocked")).toBeVisible();

      await page
        .getByRole("button", { name: "Move Session description up" })
        .press("Enter");
      await expect(fields.first()).toHaveAttribute(
        "data-field-id",
        "description",
      );
      await page
        .getByRole("button", { name: "Move Session description down" })
        .press("Enter");
      await expect(fields.first()).toHaveAttribute("data-field-id", "title");

      await dragWithPointer(
        page,
        editor.getByRole("button", { name: "Add URL" }),
        editor.locator('[data-drop-index="0"]'),
      );
      await expect(fields).toHaveCount(initialFieldCount + 1);

      const createdFieldId = await fields.evaluateAll(
        (elements, existingIds) =>
          elements
            .map((element) => element.getAttribute("data-field-id"))
            .find(
              (fieldId) => fieldId !== null && !existingIds.includes(fieldId),
            ),
        initialFieldIds,
      );
      expect(createdFieldId).toBeTruthy();
      const created = editor.locator(`[data-field-id="${createdFieldId}"]`);
      await expect(fields.first()).toHaveAttribute(
        "data-field-id",
        createdFieldId!,
      );
      await page.getByLabel("Label", { exact: true }).fill(visualLabel);
      await expect(created).toContainText(visualLabel);

      await dragWithPointer(
        page,
        created.locator(`[title="Drag to reorder ${visualLabel}"]`),
        editor.locator('[data-drop-index="2"]'),
      );
      await expect(fields.nth(1)).toContainText(visualLabel);

      await dragWithPointer(
        page,
        fields.nth(1).locator(`[title="Drag to reorder ${visualLabel}"]`),
        editor.getByRole("button", { name: "Add Long text" }),
      );
      await expect(fields.nth(1)).toContainText(visualLabel);

      await dragWithPointer(
        page,
        editor.getByRole("button", { name: "Add Short text" }),
        editor.locator(`[data-drop-index="${initialFieldCount + 1}"]`),
      );
      await expect(fields).toHaveCount(initialFieldCount + 2);
      await expect(fields.last()).toContainText("Short text");

      await expect(
        page.getByRole("button", { name: "Save draft" }),
      ).toBeEnabled();
      await page.getByRole("button", { name: "Save draft" }).click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Draft form saved.",
        }),
      ).toBeVisible();

      await page.reload();
      const reloadedEditor = page.getByLabel(
        "Visual call-for-speakers form editor",
      );
      await expect(reloadedEditor).toBeVisible();
      await expect(
        reloadedEditor.locator(".fb-canvas-field").nth(1),
      ).toContainText(visualLabel);

      await page.setViewportSize({ width: 390, height: 844 });
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await page.getByRole("button", { name: "Preview", exact: true }).click();
      await expect(page.locator("#form-builder-field-settings")).toBeHidden();
      await page.getByRole("button", { name: "Close preview" }).click();
      await page.getByRole("button", { name: "Canvas", exact: true }).click();
      await reloadedEditor
        .locator(".fb-canvas-field")
        .filter({ hasText: visualLabel })
        .getByRole("button")
        .click();
      await reloadedEditor
        .getByRole("link", { name: `Edit ${visualLabel} settings` })
        .click();
      const fieldSettings = page.locator("#form-builder-field-settings");
      await expect(fieldSettings).toBeInViewport();
      await expect(fieldSettings).toBeFocused();
    });

    test("cancels a palette drop released outside the form canvas", async ({
      page,
    }) => {
      await page.goto("/admin/submissions/form");
      const editor = page.getByLabel("Visual call-for-speakers form editor");
      await expect(editor).toBeVisible();
      const fields = editor.locator(".fb-canvas-field");
      const initialFieldCount = await fields.count();
      const settings = page.locator("#form-builder-field-settings");
      await expect(settings).toBeVisible();

      await showAllFieldTypes(page);
      await dragWithPointer(
        page,
        editor.getByRole("button", { name: "Add URL" }),
        settings,
      );
      await expect(fields).toHaveCount(initialFieldCount);
    });

    test("typed answer fields use native controls and validate in the applicant preview", async ({
      page,
    }) => {
      await page.goto("/admin/submissions/form");
      const editor = page.getByLabel("Visual call-for-speakers form editor");
      await expect(editor).toBeVisible();
      const labelInput = page.getByLabel("Label", { exact: true });
      await showAllFieldTypes(page);
      for (const [type, label] of [
        ["Checkbox", "I agree to the code of conduct"],
        ["Number", "Expected audience"],
        ["Date", "Available from"],
        ["Email", "Assistant email"],
        ["Phone", "Mobile number"],
      ] as const) {
        await editor.getByRole("button", { name: `Add ${type}` }).click();
        await labelInput.fill(label);
        await expect(
          editor.locator(".fb-canvas-field").filter({ hasText: label }),
        ).toContainText(type);
        if (type === "Checkbox") {
          await page.getByLabel("Required when visible").check();
        }
      }

      await page.getByRole("button", { name: "Preview", exact: true }).click();
      const preview = page.locator(".fb-preview");
      await expect(preview.getByLabel("Expected audience")).toHaveAttribute(
        "inputmode",
        "decimal",
      );
      await expect(preview.getByLabel("Available from")).toHaveAttribute(
        "type",
        "date",
      );
      await expect(preview.getByLabel("Mobile number")).toHaveAttribute(
        "type",
        "tel",
      );
      const email = preview.getByLabel("Assistant email");
      await expect(email).toHaveAttribute("type", "email");
      await email.fill("assistant@");
      await preview.getByLabel("Expected audience").fill("lots");

      const validate = preview.getByRole("button", {
        name: "Validate test submission",
      });
      await validate.click();
      await expect(
        preview.getByText("Tick “I agree to the code of conduct” to continue"),
      ).toBeVisible();
      await expect(
        preview.getByText("Enter a valid email address"),
      ).toBeVisible();
      await expect(
        preview.getByText("Enter a number, such as 12 or 4.5"),
      ).toBeVisible();

      await preview.getByLabel("I agree to the code of conduct").check();
      await email.fill("assistant@example.com");
      await preview.getByLabel("Expected audience").fill("120");
      await validate.click();
      await expect(
        preview.getByText("Tick “I agree to the code of conduct” to continue"),
      ).toHaveCount(0);
      await expect(
        preview.getByText("Enter a valid email address"),
      ).toHaveCount(0);
      await expect(
        preview.getByText("Enter a number, such as 12 or 4.5"),
      ).toHaveCount(0);
    });

    test("invalid applicant preview answers never block saving the form", async ({
      page,
    }) => {
      // Saves the draft unchanged, so later tests publish the same form.
      await page.goto("/admin/submissions/form");
      await page.locator("body[data-hydrated='true']").waitFor();
      await page.getByRole("button", { name: "Preview", exact: true }).click();
      const speakerCount = page
        .locator(".fb-preview")
        .getByLabel("Test speaker count");
      // Outside the input's 1–20 range, so native validation would object if
      // the preview still belonged to the builder's form.
      await speakerCount.fill("99");
      await page.getByRole("button", { name: "Settings", exact: true }).click();
      await expect(speakerCount).toBeHidden();
      await page.getByRole("button", { name: "Save draft" }).click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Draft form saved.",
        }),
      ).toBeVisible();
    });

    test("form builder fails closed before JavaScript is available", async ({
      baseURL,
      browser,
      page,
    }) => {
      if (!baseURL) throw new Error("The browser test base URL is required.");
      const context = await browser.newContext({
        baseURL,
        javaScriptEnabled: false,
        storageState: await page.context().storageState(),
      });
      try {
        const noScriptPage = await context.newPage();
        await noScriptPage.goto("/admin/submissions/form");
        await expect(
          noScriptPage.getByRole("heading", {
            name: "Form builder",
          }),
        ).toBeVisible();
        await expect(
          noScriptPage.getByRole("button", { name: "Save draft" }),
        ).toBeDisabled();
        await expect(
          noScriptPage.getByRole("button", { name: "Publish version" }),
        ).toBeDisabled();
        await expect(
          noScriptPage.getByText(
            "JavaScript is required to edit or save this form.",
          ),
        ).toBeVisible();
      } finally {
        await context.close();
      }
    });

    test("application entry waits for an interaction-only security token", async ({
      page,
    }) => {
      await installApplicationTurnstileMock(page);

      await page.goto("/apply/form");
      const checking = page
        .getByRole("button", { name: "Security check in progress…" })
        .first();
      await expect(checking).toBeDisabled();
      await waitForApplicationTurnstileActions(page, [
        "application_request_code",
        "application_start_anonymous",
      ]);
      expect(await applicationTurnstileAppearances(page)).toEqual({
        application_request_code: "interaction-only",
        application_start_anonymous: "interaction-only",
      });

      await completeApplicationTurnstile(
        page,
        "application_start_anonymous",
        "test-start-token",
      );
      const start = page.getByRole("button", { name: "Start application" });
      await expect(start).toBeEnabled();
      await expect(
        start
          .locator("xpath=ancestor::form")
          .locator('input[name="turnstile-token"]'),
      ).toHaveValue("test-start-token");

      await completeApplicationTurnstile(
        page,
        "application_request_code",
        "test-request-token",
      );
      await expect(
        page.getByRole("heading", { name: "Resume an application" }),
      ).toBeVisible();
      await page
        .getByLabel("Email address")
        .fill(`turnstile-transition-${Date.now()}@example.com`);
      const requestCode = page.getByRole("button", {
        name: "Send verification code",
      });
      await expect(requestCode).toBeEnabled();
      await requestCode.click();

      await expect(
        page.getByRole("heading", { name: "Enter your verification code" }),
      ).toBeVisible();
      const verify = page.getByRole("button", {
        name: "Security check in progress…",
      });
      await expect(verify).toBeDisabled();
      await waitForApplicationTurnstileActions(page, [
        "application_verify_code",
      ]);
      await completeApplicationTurnstile(
        page,
        "application_verify_code",
        "test-verify-token",
      );
      await expect(
        page.getByRole("button", { name: "Verify and open applications" }),
      ).toBeEnabled();
    });

    for (const edit of [
      "submitted",
      "previous",
      "queued",
      "twice acknowledged",
    ]) {
      test(`server acknowledgement during a local write clears the ${edit} copy`, async ({
        page,
      }) => {
        await page.goto("/admin/submissions/form");
        await page.locator("body[data-hydrated=true]").waitFor();
        await expect(
          page.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        const field = page.getByLabel("Introduction");
        if (edit === "queued") await page.clock.install();
        const write = await holdNextDraftWrite(page);
        const first = `Pending form edit ${crypto.randomUUID()}`;
        const submitted =
          edit !== "submitted" ? `Next version after ${edit} edit` : first;
        await field.fill(first);
        await expect.poll(() => write.evaluate((s) => s.started)).toBe(true);
        try {
          if (edit === "twice acknowledged") {
            await page
              .getByRole("button", { name: "Save draft", exact: true })
              .click();
            await expect(
              page.getByText("Draft form saved.", { exact: true }),
            ).toBeVisible();
            await expect(
              page.getByText("Checking recovery…", { exact: true }),
            ).toBeVisible();
          }
          if (edit !== "submitted") await field.fill(submitted);
          if (edit === "queued") await page.clock.fastForward(700);
          const acknowledgement = page.waitForResponse(
            (response) =>
              response.request().method() === "POST" &&
              response.url().includes("/admin/submissions/form.data"),
          );
          await page
            .getByRole("button", { name: "Save draft", exact: true })
            .click();
          expect((await acknowledgement).status()).toBe(200);
          await expect(
            page.getByText("Draft form saved.", { exact: true }),
          ).toBeVisible();
          await expect(
            page.getByText("Draft saved", { exact: true }),
          ).toBeVisible();
        } finally {
          await write.evaluate((s) => {
            s.release = true;
          });
        }
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        await expect(
          page.getByText("Draft conflict", { exact: true }),
        ).toHaveCount(0);
        await page.reload();
        await expect(field).toHaveValue(submitted);
        await expect(
          page.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        await expect(
          page.getByRole("button", { name: "Restore local edits" }),
        ).toHaveCount(0);
      });
    }

    test("a successful form save retires the last copy after a local write failure", async ({
      page,
    }) => {
      await page.goto("/admin/submissions/form");
      await page.locator("body[data-hydrated=true]").waitFor();
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const intro = page.getByLabel("Introduction");
      await intro.fill("Obsolete local edit");
      await expect(
        page.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      await failNextDraftOpen(page);
      await intro.fill("Newer edit committed directly");
      await expect(page.getByText("Draft storage unavailable")).toBeVisible();
      expect(await countDraftCopies(page)).toBe(1);
      await page
        .getByRole("button", { name: "Save draft", exact: true })
        .click();
      await expect(
        page.getByText("Draft form saved.", { exact: true }),
      ).toBeVisible();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await page.reload();
      await expect(intro).toHaveValue("Newer edit committed directly");
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      await expect(
        page.getByRole("button", { name: "Restore local edits" }),
      ).toHaveCount(0);
    });

    test("retry removes an acknowledged form copy after a failed deletion", async ({
      page,
    }) => {
      await page.goto("/admin/submissions/form");
      await page.locator("body[data-hydrated=true]").waitFor();
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const field = page.getByLabel("Introduction");
      await field.fill("Acknowledged form copy");
      await expect(
        page.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      await failNextDraftDelete(page);
      await page
        .getByRole("button", { name: "Save draft", exact: true })
        .click();
      await expect(
        page.getByText("Draft form saved.", { exact: true }),
      ).toBeVisible();
      const warning = page.getByText(
        /previous browser copy could not be removed/,
      );
      await expect(warning).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Restore local edits" }),
      ).toHaveCount(0);
      await page.getByRole("button", { name: "Retry recovery" }).click();
      await expect(warning).toBeHidden();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await page.reload();
      await expect(field).toHaveValue("Acknowledged form copy");
    });

    for (const timing of ["immediate", "delayed"]) {
      test(`the form save covers only the text present when the POST starts (${timing})`, async ({
        page,
      }) => {
        await page.goto("/admin/submissions/form");
        await page.locator("body[data-hydrated=true]").waitFor();
        await expect(
          page.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
        const field = page.getByLabel("Introduction");
        const submitted = `Submitted with an ${timing} response`;
        const later = "Typed immediately after submitting";
        await field.fill(submitted);
        const local = page.getByText("Saved locally", { exact: true });
        await expect(local).toBeVisible();
        let release!: () => void;
        const resume = new Promise<void>((resolve) => {
          release = resolve;
        });
        if (timing === "delayed")
          await page.route("**/admin/submissions/form.data*", async (route) => {
            if (route.request().method() !== "POST") return route.continue();
            const response = await route.fetch();
            await resume;
            await route.fulfill({ response });
          });
        // Dispatch the edit after fetch starts, before the router renders its
        // submitting state. The request body has already been constructed.
        await field.evaluate((input, value) => {
          const send = window.fetch;
          window.fetch = (...args) => {
            const result = send(...args);
            const method =
              args[0] instanceof Request ? args[0].method : args[1]?.method;
            if (method === "POST") {
              window.fetch = send;
              const setter = Object.getOwnPropertyDescriptor(
                HTMLTextAreaElement.prototype,
                "value",
              )?.set;
              if (!setter) throw new Error("Missing textarea setter");
              setter.call(input, value);
              input.dispatchEvent(new Event("input", { bubbles: true }));
            }
            return result;
          };
        }, later);
        try {
          await page
            .getByRole("button", { name: "Save draft", exact: true })
            .click();
          if (timing === "delayed") {
            await expect(field).toHaveValue(later);
            await expect(local).toBeVisible();
          }
        } finally {
          release();
        }
        await expect(
          page.getByText("Draft form saved.", { exact: true }),
        ).toBeVisible();
        await expect(local).toBeVisible();
        await expect(field).toHaveValue(later);
        await expect(
          page.getByText("Unsaved changes", { exact: true }),
        ).toBeVisible();
        await page.reload();
        await expect(field).toHaveValue(submitted);
        await page.getByRole("button", { name: "Restore local edits" }).click();
        await expect(field).toHaveValue(later);
      });
    }

    test("delayed form save cannot remove a newer local copy after cleanup", async ({
      page,
      context,
    }) => {
      await context.addCookies([
        { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
      ]);
      const path = "/admin/submissions/form";
      await page.goto(path);
      await page.locator("body[data-hydrated=true]").waitFor();
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      await page
        .getByLabel("Introduction")
        .fill("Copy submitted to the server");
      await expect(
        page.getByText("Saved locally", { exact: true }),
      ).toBeVisible();

      // Let the server commit, but delay the acknowledgement to this editor.
      let committed!: () => void;
      let release!: () => void;
      const saved = new Promise<void>((resolve) => {
        committed = resolve;
      });
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route("**/admin/submissions/form.data*", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        const response = await route.fetch();
        committed();
        await resume;
        await route.fulfill({ response });
      });
      const other = await context.newPage();
      try {
        await page
          .getByRole("button", { name: "Save draft", exact: true })
          .click();
        await saved;
        await other.goto(path);
        const clear = other.getByRole("button", {
          name: "Clear all local draft copies",
        });
        await clear.click();
        await acceptConfirm(other);
        await expect(clear).toHaveCount(0);
        await other.getByLabel("Introduction").fill("Newer private draft");
        await expect(
          other.getByText("Saved locally", { exact: true }),
        ).toBeVisible();
      } finally {
        release();
      }
      await expect(
        page.getByText("Draft form saved.", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      expect(await countDraftCopies(other)).toBe(1);
      await other.reload();
      await other.getByRole("button", { name: "Restore local edits" }).click();
      await expect(other.getByLabel("Introduction")).toHaveValue(
        "Newer private draft",
      );
    });

    async function startRecoveryApplication(page: Page) {
      await page.goto("/apply/form");
      await page.getByRole("link", { name: "Continue to application" }).click();
      await page
        .getByLabel("Email address")
        .fill(`recovery-${Date.now()}@example.com`);
      await page
        .getByRole("button", { name: "Send verification code" })
        .click();
      await page.getByLabel("Six-digit code").fill("424242");
      await page
        .getByRole("button", { name: "Verify and open applications" })
        .click();
      await page.getByRole("button", { name: "Start application" }).click();
      const title = page.getByLabel("Session title");
      await expect(title).toBeVisible();
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toHaveCount(0);
      return title;
    }

    test("a rejected applicant draft blocks further writes until the current version is loaded", async ({
      page,
      browser,
      context,
    }) => {
      const title = await startRecoveryApplication(page);
      const video = page.getByLabel("Choose an MP4 or WebM pitch video");
      const upload = page.getByRole("button", {
        name: "Upload video",
        exact: true,
      });
      await expect(video).toBeEnabled();
      await expect(upload).toBeEnabled();
      const other = await browser.newPage({
        baseURL: e2eOrigin,
        storageState: await context.storageState(),
      });
      try {
        await other.goto(page.url());
        await other.locator("body[data-hydrated='true']").waitFor();
        await other
          .getByLabel("Session title")
          .fill("Latest draft saved elsewhere");
        await other
          .getByRole("button", { name: "Save draft", exact: true })
          .click();
        await expect(
          other.getByText("Your draft has been saved"),
        ).toBeVisible();
      } finally {
        await other.close();
      }
      const local = "Retain these unsaved applicant answers";
      await title.fill(local);
      await expect.poll(() => readStoredDrafts(page)).toContain(local);
      const save = page.getByRole("button", {
        name: "Save draft",
        exact: true,
      });
      const rejected = page.waitForResponse(
        (r) =>
          r.request().method() === "POST" &&
          r.url().includes("/apply/form.data"),
      );
      await save.click();
      expect((await rejected).status()).toBe(409);
      await expect(
        page.getByText("Draft conflict", { exact: true }),
      ).toBeVisible();
      await expect(save).toBeDisabled();
      await expect(video).toBeDisabled({ timeout: 2000 });
      await expect(upload).toBeDisabled();
      await expect(title).toBeEditable();
      await expect(
        page.getByRole("button", { name: "Export local edits" }),
      ).toBeEnabled();
      await expect(title).toHaveValue(local);
      await page.getByRole("button", { name: "Load server version" }).click();
      await acceptConfirm(page);
      await expect(title).toHaveValue("Latest draft saved elsewhere");
      await expect(save).toBeEnabled();
      await expect(video).toBeEnabled();
      await expect(upload).toBeEnabled();
    });

    test("applicant draft and final actions wait for a pending restore", async ({
      page,
    }) => {
      const title = await startRecoveryApplication(page);
      const value = "Application title awaiting recovery";
      await title.fill(value);
      await expect(
        page.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      await page.reload();
      const save = page.getByRole("button", {
        name: "Save draft",
        exact: true,
      });
      const final = page.getByRole("button", {
        name: "Submit application",
        exact: true,
      });
      const restore = page.getByRole("button", { name: "Restore local edits" });
      await expect(restore).toBeEnabled();
      await expect(save).toBeEnabled();
      await expect(final).toBeEnabled();
      await page.evaluate(delayNextRecoveryOpen);
      await restore.click();
      try {
        await expect(save).toBeDisabled();
        await expect(final).toBeDisabled();
      } finally {
        await page.evaluate(() =>
          window.dispatchEvent(new Event("resume-recovery")),
        );
      }
      await expect(title).toHaveValue(value);
      await expect(final).toBeEnabled();
      await save.click();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await page.reload();
      await expect(title).toHaveValue(value);
    });

    async function prepareFinalSubmission(page: Page, video = false) {
      const title = await startRecoveryApplication(page);
      if (video) {
        const form = page.locator("form:has(#answer-title)");
        const version = seedApplicantVideo(
          await form.locator("input[name=submissionId]").inputValue(),
        );
        await page.reload();
        await expect(form.locator("input[name=uploads]")).toHaveValue(
          new RegExp(version),
        );
        await expect(
          page.getByText("Checking recovery…", { exact: true }),
        ).toBeHidden();
      }
      await title.fill("Original submitted title");
      await page
        .getByLabel("Session description")
        .fill(
          "A detailed, practical case study about removing ambiguity from event programme delivery.",
        );
      await page.getByLabel("Event Operations").check();
      await page.getByLabel("Format").selectOption("Workshop");
      await page
        .getByLabel("Materials and room setup")
        .fill("Moveable tables and a projector.");
      await page.getByLabel("Speaker 1 name").fill("Avery Applicant");
      await page.getByText("I have reviewed this application").click();
      return title;
    }

    async function addSpeaker(editor: Page, name: string, email: string) {
      await editor.getByRole("button", { name: "Add co-speaker" }).click();
      await editor.getByLabel("Speaker 2 name").fill(name);
      await editor.getByLabel("Email").nth(1).fill(email);
      await editor.getByLabel("Biography").last().fill(`${name} biography`);
      await expect(
        editor.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
    }

    test("a stale save receipt preserves corrections made before the redirect", async ({
      page,
      context,
      browser,
    }) => {
      const title = await prepareFinalSubmission(page);
      const id = await page
        .locator("form:has(#answer-title) input[name=submissionId]")
        .inputValue();
      const other = await browser.newPage({
        baseURL: e2eOrigin,
        storageState: await context.storageState(),
      });
      const local = "Correction entered immediately before the redirect";
      await page.route(
        "**/apply/form.data*",
        async (route) => {
          const response = await route.fetch();
          expect(response.status()).toBe(202);
          await other.goto(`/apply/form?draft=${id}`);
          await other.locator("body[data-hydrated='true']").waitFor();
          await expect(other.getByLabel("Session title")).toHaveValue(
            "Original submitted title",
          );
          await other.getByText("I have reviewed this application").click();
          await other
            .getByRole("button", { name: "Submit application", exact: true })
            .click();
          await expect(
            other.getByText("Your application has been submitted."),
          ).toBeVisible();
          await title.fill(local);
          await route.fulfill({ response });
        },
        { times: 1 },
      );
      try {
        await page
          .getByRole("button", { name: "Save draft", exact: true })
          .click();
        const revise = page.getByRole("button", {
          name: "Save revised application",
        });
        await expect(revise).toBeVisible({ timeout: 12000 });
        await expect(title).toHaveValue(local, { timeout: 2500 });
        await expect(
          page.getByText("Draft conflict", { exact: true }),
        ).toBeVisible();
        await expect(revise).toBeDisabled();
        await expect.poll(() => readStoredDrafts(page)).toContain(local);
        await page.getByRole("button", { name: "Load server version" }).click();
        await acceptConfirm(page);
        await expect(title).toHaveValue("Original submitted title");
        await expect(revise).toBeEnabled();
      } finally {
        await other.close();
      }
    });

    test("a locked application separates submitted answers from rejected edits", async ({
      page,
      browser,
      context,
    }) => {
      const title = await prepareFinalSubmission(page);
      const save = page.getByRole("button", {
        name: "Save draft",
        exact: true,
      });
      await save.click();
      await expect(page.getByText("Your draft has been saved")).toBeVisible();
      const id = await page
        .locator("form:has(#answer-title) input[name=submissionId]")
        .inputValue();
      if (!/^[a-zA-Z0-9-]+$/.test(id))
        throw new Error("Invalid fixture submission ID");
      const other = await browser.newPage({
        baseURL: e2eOrigin,
        storageState: await context.storageState(),
      });
      const local = "Rejected local title for export";
      const server = "The actual submitted title";
      try {
        await other.goto(`/apply/form?draft=${id}`);
        await other.locator("body[data-hydrated='true']").waitFor();
        await other.getByLabel("Session title").fill(server);
        await other
          .getByRole("button", { name: "Save draft", exact: true })
          .click();
        await expect(
          other.getByText("Your draft has been saved"),
        ).toBeVisible();
        await title.fill(local);
        await expect.poll(() => readStoredDrafts(page)).toContain(local);
        await save.click();
        await expect(
          page.getByText("Draft conflict", { exact: true }),
        ).toBeVisible();
        await other.getByText("I have reviewed this application").click();
        await other
          .getByRole("button", { name: "Submit application", exact: true })
          .click();
        await expect(
          other.getByText("Your application has been submitted."),
        ).toBeVisible();
      } finally {
        await other.close();
      }
      // Model assignment after the second browser's real submission.
      runLocalFixtureCommand([
        "d1",
        "execute",
        "program-cue-db",
        "--command",
        `UPDATE submissions SET status='assigned',revision=revision+1 WHERE id='${id}' AND event_id='evt-foe-2025' AND status='submitted';`,
      ]);
      await page.getByRole("link", { name: /Draft status/ }).click();
      await expect(title).toBeDisabled();
      await expect(title).toHaveValue(server);
      await expect(
        page.getByText("Draft conflict", { exact: true }),
      ).toBeVisible();
      await expect.poll(() => readStoredDrafts(page)).toContain(local);
      const file = page.waitForEvent("download");
      await page.getByRole("button", { name: "Export local edits" }).click();
      expect(
        JSON.parse(await readFile(await (await file).path(), "utf8")).answers
          .title,
      ).toBe(local);
      await page.reload();
      await page.getByRole("button", { name: "Restore local edits" }).click();
      await expect(title).toHaveValue(server);
      await expect(title).toBeDisabled();
      await page.getByRole("button", { name: "Load server version" }).click();
      const reloaded = page.waitForEvent("load");
      await acceptConfirm(page);
      await reloaded;
      await page.locator("body[data-hydrated='true']").waitFor();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await expect(title).toHaveValue(server);
      await expect(
        page.getByRole("button", { name: "Export local edits" }),
      ).toBeHidden();
      await page
        .locator("summary")
        .filter({ hasText: "Withdraw application" })
        .click();
      await page
        .getByText("I understand this application will be withdrawn.")
        .click();
      await expect(page.locator("input[name=confirmWithdrawal]")).toBeChecked();
      await page
        .getByRole("button", { name: "Withdraw application" })
        .click({ timeout: 3000 });
      await expect(
        page.getByText("This application was withdrawn.", { exact: false }),
      ).toBeVisible();
      await expect(
        page.getByText("Draft conflict", { exact: true }),
      ).toBeHidden();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
    });

    test("an application revision keeps a pending speaker recovery available after submission", async ({
      page,
    }) => {
      await prepareFinalSubmission(page);
      await page.getByRole("button", { name: "Submit application" }).click();
      const revise = page.getByRole("button", {
        name: "Save revised application",
      });
      await expect(revise).toBeVisible();
      await addSpeaker(page, "Local speaker", "speaker-local@example.com");
      await page.reload();
      const restore = page.getByRole("button", { name: "Restore local edits" });
      await expect(restore).toBeEnabled();
      await page.getByLabel("Session title").fill("Revised before restoring");
      await page
        .getByText(
          "I have reviewed these changes and am ready to replace the current submitted version.",
        )
        .click();
      let locked = false;
      await page.route(
        "**/apply/form.data*",
        async (route) => {
          const response = await route.fetch();
          locked = await restore.isDisabled();
          await route.fulfill({ response });
        },
        { times: 1 },
      );
      await revise.click();
      await expect(
        page
          .locator(".validation-item.ok[role='status']")
          .filter({ hasText: "Your revised application has been submitted." }),
      ).toBeVisible();
      expect(locked).toBe(true);
      await expect(restore).toBeEnabled();
      await restore.click();
      await expect(page.getByLabel("Speaker 2 name")).toHaveValue(
        "Local speaker",
      );
      await expect(page.getByLabel("Email").nth(1)).toHaveValue(
        "speaker-local@example.com",
      );
    });

    test.describe("restoring a submitted application", () => {
      test.use({ locale: "tr-TR" });
      for (const sameEmail of [true, false]) {
        test(
          sameEmail
            ? "matches the committed email in a Turkish locale"
            : "preserves distinct concurrent co-speakers",
          async ({ page, context, browser }) => {
            await prepareFinalSubmission(page);
            await page
              .getByRole("button", { name: "Submit application" })
              .click();
            await expect(
              page.getByRole("button", { name: "Save revised application" }),
            ).toBeVisible();
            const other = await browser.newPage({
              baseURL: e2eOrigin,
              storageState: await context.storageState(),
            });
            try {
              await other.goto(page.url());
              await other.locator("body[data-hydrated=true]").waitFor();
              await expect(
                other.getByText("Checking recovery…", { exact: true }),
              ).toBeHidden();
              await addSpeaker(
                page,
                "Local speaker",
                sameEmail ? "INFO@example.com" : "speaker-local@example.com",
              );
              await addSpeaker(
                other,
                "Committed speaker",
                sameEmail
                  ? "info@example.com"
                  : "speaker-committed@example.com",
              );
              await other
                .getByText(
                  "I have reviewed these changes and am ready to replace the current submitted version.",
                )
                .click();
              await other
                .getByRole("button", { name: "Save revised application" })
                .click();
              await expect(
                other.locator(".validation-item.ok[role='status']").filter({
                  hasText: "Your revised application has been submitted.",
                }),
              ).toBeVisible();
            } finally {
              await other.close();
            }
            await page.reload();
            await page
              .getByRole("button", { name: "Restore local edits" })
              .click();
            await expect(page.getByLabel("Speaker 2 name")).toHaveValue(
              "Committed speaker",
            );
            await expect(page.getByLabel("Speaker 2 name")).toBeDisabled();
            if (sameEmail) {
              await expect(page.getByLabel("Speaker 3 name")).toHaveCount(0);
              return;
            }
            await expect(page.getByLabel("Speaker 3 name")).toHaveValue(
              "Local speaker",
            );
            await expect(page.getByLabel("Speaker 3 name")).toBeEditable();
            await expect(
              page.getByText("Review the restored speakers", { exact: true }),
            ).toBeVisible();
            await expect(
              page.getByText("Saved locally", { exact: true }),
            ).toBeVisible();
            await page.reload();
            await page
              .getByRole("button", { name: "Restore local edits" })
              .click();
            await expect(page.getByLabel("Speaker 3 name")).toHaveValue(
              "Local speaker",
            );
            await expect(page.getByLabel("Email").nth(2)).toHaveValue(
              "speaker-local@example.com",
            );
            await expect(page.getByLabel("Biography").last()).toHaveValue(
              "Local speaker biography",
            );
          },
        );
      }
    });

    test("speaker normalization after submission respects confirmed browser cleanup", async ({
      page,
      context,
    }) => {
      await context.addCookies([
        { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
      ]);
      const title = await prepareFinalSubmission(page);
      const speaker = page.getByLabel("Speaker 1 name");
      await speaker.fill("   Avery Applicant  ");
      await expect(
        page.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      let committed!: () => void;
      const saved = new Promise<void>((resolve) => {
        committed = resolve;
      });
      let release!: () => void;
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(
        "**/apply/form.data*",
        async (route) => {
          const response = await route.fetch();
          committed();
          await resume;
          await route.fulfill({ response });
        },
        { times: 1 },
      );
      try {
        await page.getByRole("button", { name: "Submit application" }).click();
        await saved;
        await title.fill("Edited before cleanup");
        await expect(
          page.getByText("Saved locally", { exact: true }),
        ).toBeVisible();
        const clear = page.getByRole("button", {
          name: "Clear all local draft copies",
        });
        await clear.click();
        await acceptConfirm(page);
        await expect(clear).toHaveCount(0);
        expect(await countDraftCopies(page)).toBe(0);
      } finally {
        release();
      }
      await expect(
        page.getByRole("button", { name: "Save revised application" }),
      ).toBeVisible({ timeout: 12000 });
      await expect(title).toHaveValue("Edited before cleanup");
      await expect(speaker).toHaveValue("Avery Applicant");
      await page.clock.install();
      await page.clock.fastForward(1100);
      await expect(
        page.getByText("Saving recovery…", { exact: true }),
      ).toBeHidden();
      expect(await countDraftCopies(page)).toBe(0);
      await title.fill("Edited after cleanup");
      await page.clock.fastForward(1100);
      await expect(
        page.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      expect(await countDraftCopies(page)).toBe(1);
    });

    async function restoreStaleVideo(page: Page, kind: "link" | "reference") {
      await expect(
        page.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      await page.evaluate(
        (kind) =>
          new Promise<void>((resolve, reject) => {
            const open = indexedDB.open("program-cue-draft-recovery");
            open.onerror = () => reject(open.error);
            open.onsuccess = () => {
              const db = open.result;
              const tx = db.transaction("snapshots", "readwrite");
              const store = tx.objectStore("snapshots");
              const read = store.getAll();
              read.onsuccess = () => {
                const [copy] = read.result;
                if (kind === "link") copy.payload.answers.video = "https:/";
                else
                  copy.payload.uploads.video = {
                    assetId: crypto.randomUUID(),
                    versionId: crypto.randomUUID(),
                  };
                store.put(copy);
              };
              tx.onabort = () => reject(tx.error);
              tx.oncomplete = () => {
                db.close();
                resolve();
              };
            };
          }),
        kind,
      );
      await page.reload();
      await page.getByRole("button", { name: "Restore local edits" }).click();
      await expect(
        page.getByRole("button", { name: "Discard recovery copy" }),
      ).toBeHidden();
    }

    test("application revisions keep the committed video answer for a locked upload", async ({
      page,
    }) => {
      test.slow();
      const title = await prepareFinalSubmission(page, true);
      const link = page.getByLabel("HTTPS video link");
      const laterTitle = "Edited while submitting a video";
      await page.route(
        "**/apply/form.data*",
        async (route) => {
          const response = await route.fetch();
          await title.fill(laterTitle);
          await link.fill("https:/");
          await route.fulfill({ response });
        },
        { times: 1 },
      );
      await page.getByRole("button", { name: "Submit application" }).click();
      const revise = page.getByRole("button", {
        name: "Save revised application",
      });
      await expect(revise).toBeVisible();
      const checkVideo = async () => {
        await expect(page.getByText("Private video attached")).toBeVisible();
        await expect(link).toBeDisabled();
        await expect(link).toHaveValue("");
        await expect(title).toHaveValue(laterTitle);
        await expect(
          page.getByText("Saved locally", { exact: true }),
        ).toBeVisible();
        expect(await readStoredDrafts(page)).not.toContain("https:/");
      };
      await checkVideo();
      await restoreStaleVideo(page, "link");
      await checkVideo();
      await page.getByText("I have reviewed these changes").click();
      await revise.click();
      await expect(
        page.getByRole("status").filter({
          hasText: "Your revised application has been submitted.",
        }),
      ).toBeVisible();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
    });

    test("application revisions drop stale video references on acknowledgement and restore", async ({
      page,
    }) => {
      const title = await prepareFinalSubmission(page);
      const link = page.getByLabel("HTTPS video link");
      const url = "https://example.com/pitch";
      await link.fill(url);
      const saved = page.getByText("Saved locally", { exact: true });
      const uploads = page.locator(
        "form:has(#answer-title) input[name=uploads]",
      );
      // Simulate an older browser copy with a native upload reference.
      // No file is uploaded. The submitted HTTPS answer takes precedence.
      await restoreStaleVideo(page, "reference");
      await expect(uploads).toHaveValue(/assetId/);
      await expect(link).toHaveValue(url);
      await page.getByText("I have reviewed this application").click();
      await page.route(
        "**/apply/form.data*",
        async (route) => {
          const response = await route.fetch();
          await title.fill("Edited during final submission");
          await route.fulfill({ response });
        },
        { times: 1 },
      );
      await page.getByRole("button", { name: "Submit application" }).click();
      const revise = page.getByRole("button", {
        name: "Save revised application",
      });
      await expect(revise).toBeVisible();
      const checkRevision = async () => {
        await expect(title).toHaveValue("Edited during final submission");
        await expect(uploads).toHaveValue("{}");
        await expect(page.getByText("Private video attached")).toHaveCount(0);
        await expect(link).toBeEditable();
        await expect(link).toHaveValue(url);
        await expect(saved).toBeVisible();
        expect(await readStoredDrafts(page)).not.toContain("assetId");
      };
      await checkRevision();
      await restoreStaleVideo(page, "reference");
      await checkRevision();
      await page.getByText("I have reviewed these changes").click();
      await revise.click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Your revised application has been submitted.",
        }),
      ).toBeVisible();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
    });

    for (const warning of [true, false]) {
      test(`applicant edits during final submission ${warning ? "detect a concurrent save after a committed warning" : "use the committed revision"}`, async ({
        page,
        browser,
        context,
      }) => {
        const title = await prepareFinalSubmission(page);
        const edit = "Revised title after submission";
        const submissionId = await page
          .locator("form:has(#answer-title) input[name=submissionId]")
          .inputValue();
        let speakerLocked = false;
        await page.route("**/apply/form.data*", async (route) => {
          // Keep the route installed through revalidation. Only intercept
          // the original submit, leaving loader reads and revisions alone.
          const request = route.request();
          if (
            request.method() !== "POST" ||
            new URLSearchParams(request.postData() ?? "").get("_intent") !==
              "submit"
          )
            return route.continue();
          const response = await route.fetch();
          speakerLocked = await page.getByLabel("Speaker 1 name").isDisabled();
          await title.fill(edit);
          if (!warning) return route.fulfill({ response });
          // Both saves are real. Simulate a follow-up warning on the first
          // only after a second editor has committed a newer revision.
          const other = await browser.newPage({
            baseURL: e2eOrigin,
            storageState: await context.storageState(),
          });
          let revision: number;
          try {
            await other.goto(`/apply/form?draft=${submissionId}`);
            await other.locator("body[data-hydrated='true']").waitFor();
            await expect(
              other.getByText("Checking recovery…", { exact: true }),
            ).toHaveCount(0);
            revision = Number(
              await other
                .locator("form:has(#answer-title) input[name=revision]")
                .inputValue(),
            );
            await other
              .getByLabel("Session title")
              .fill("Concurrent application revision");
            await other
              .getByText(
                "I have reviewed these changes and am ready to replace the current submitted version.",
              )
              .click();
            await other
              .getByRole("button", { name: "Save revised application" })
              .click();
            await expect(
              other.locator(".validation-item.ok[role='status']").filter({
                hasText: "Your revised application has been submitted.",
              }),
            ).toBeVisible();
          } finally {
            await other.close();
          }
          // Finish closing the second browser before the first one starts
          // its loader request for the competing revision.
          const body = `${JSON.stringify([{ _1: 2 }, "data", { _3: 4, _5: 6, _7: 8, _9: 10, _11: 12 }, "ok", false, "committed", true, "submissionId", submissionId, "revision", revision, "message", "Submitted with a simulated warning."])}\n`;
          await route.fulfill({ response, status: 207, body });
        });
        await page.getByRole("button", { name: "Submit application" }).click();
        if (warning) {
          await expect(
            page.getByText("Submitted with a simulated warning."),
          ).toBeVisible({ timeout: 12000 });
          // The action warning renders before the loader has supplied the
          // competing revision. Wait for the submitted form to replace the draft.
          const revise = page.getByRole("button", {
            name: "Save revised application",
          });
          await expect(revise).toBeVisible({ timeout: 12000 });
          await expect(title).toHaveValue(edit);
          await expect(
            page.getByText("Draft conflict", { exact: true }),
          ).toBeVisible();
          await expect(revise).toBeDisabled({ timeout: 3000 });
          await expect(
            page.getByRole("button", { name: "Export local edits" }),
          ).toBeEnabled();
          await expect(
            page.getByRole("button", { name: "Load server version" }),
          ).toBeEnabled();
          await page
            .locator("summary")
            .filter({ hasText: "Withdraw application" })
            .click();
          await expect(
            page.getByRole("button", { name: "Withdraw application" }),
          ).toBeDisabled();
          await expect(title).toHaveValue(edit);
          return;
        }
        await expect(
          page
            .locator(".validation-item.ok[role='status']")
            .filter({ hasText: "Your application has been submitted." }),
        ).toBeVisible();
        expect(speakerLocked).toBe(true);
        await expect(title).toHaveValue(edit);
        await expect(
          page.getByText("Saved locally", { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByText("Draft conflict", { exact: true }),
        ).toHaveCount(0);
        await page
          .getByText(
            "I have reviewed these changes and am ready to replace the current submitted version.",
          )
          .click();
        await page
          .getByRole("button", { name: "Save revised application" })
          .click();
        await expect(
          page.locator(".validation-item.ok[role='status']").filter({
            hasText: "Your revised application has been submitted.",
          }),
        ).toBeVisible();
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        await page.reload();
        await expect(title).toHaveValue(edit);
      });
    }

    for (const timing of [
      "after",
      "during",
      "while awaiting a delayed response to",
    ]) {
      test(`applicant edits remain recoverable ${timing} a server save`, async ({
        page,
      }) => {
        const title = await startRecoveryApplication(page);
        await title.fill("Server draft");
        const saved = page.getByText("Saved locally", { exact: true });
        await expect(saved).toBeVisible();
        const edit = "Edit after saving";
        if (timing !== "after") {
          await page.route("**/apply/form.data*", async (route) => {
            if (route.request().method() !== "POST") return route.continue();
            const response = await route.fetch();
            await title.fill(edit);
            if (timing === "while awaiting a delayed response to")
              await expect(saved).toBeVisible();
            await route.fulfill({ response });
          });
        }
        await page.getByRole("button", { name: "Save draft" }).click();
        await expect(page.getByText("Your draft has been saved")).toBeVisible();
        if (timing === "after") {
          await expect(saved).toBeHidden();
          await title.fill(edit);
        }
        await expect(title).toHaveValue(edit);
        await expect(
          page.getByText("Unsaved changes", { exact: true }),
        ).toBeVisible();
        await expect(saved).toBeVisible();
        await expect(
          page.getByText("Draft conflict", { exact: true }),
        ).toHaveCount(0);
        await page.reload();
        const restore = page.getByRole("button", {
          name: "Restore local edits",
        });
        await expect(restore).toBeVisible();
        await restore.click();
        await expect(title).toHaveValue(edit);
      });
    }

    test("applicant sign-out still completes if local cleanup fails", async ({
      page,
    }) => {
      await installApplicationTurnstileMock(page);
      await page.goto("/apply/form");
      await page.getByRole("link", { name: "Continue to application" }).click();
      await waitForApplicationTurnstileActions(page, [
        "application_start_anonymous",
      ]);
      await completeApplicationTurnstile(
        page,
        "application_start_anonymous",
        "sign-out-token",
      );
      await page.getByRole("button", { name: "Start application" }).click();
      await expect(
        page
          .locator("#submitted-application")
          .getByRole("heading", { name: "Untitled application", level: 1 }),
      ).toBeVisible();
      await page.evaluate(() => {
        IDBObjectStore.prototype.clear = () => {
          throw new Error("Cleanup unavailable");
        };
      });
      await page
        .getByRole("button", { name: "Discard anonymous session" })
        .click();
      await expect(
        page.getByText("Local draft copies may remain on this browser."),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Discard anonymous session" }),
      ).toHaveCount(0);
      await page.reload();
      await expect(
        page.getByRole("button", { name: "Discard anonymous session" }),
      ).toHaveCount(0);
    });

    async function startAnonymousDraft(page: Page) {
      await installApplicationTurnstileMock(page);
      await page.goto("/apply/form");
      await page.getByRole("link", { name: "Continue to application" }).click();
      await waitForApplicationTurnstileActions(page, [
        "application_start_anonymous",
      ]);
      await completeApplicationTurnstile(
        page,
        "application_start_anonymous",
        "discard-draft-token",
      );
      await page.getByRole("button", { name: "Start application" }).click();
      await expect(
        page
          .locator("#submitted-application")
          .getByRole("heading", { name: "Untitled application", level: 1 }),
      ).toBeVisible();
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toHaveCount(0);
      await page
        .getByLabel("Session title")
        .fill("Private browser recovery to discard");
      await expect(
        page.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      await expect.poll(() => countDraftCopies(page)).toBeGreaterThan(0);
    }

    async function verifyApplicantEmail(page: Page) {
      await waitForApplicationTurnstileActions(page, [
        "application_request_code",
      ]);
      await completeApplicationTurnstile(
        page,
        "application_request_code",
        "discard-request-token",
      );
      const email = `discard-draft-${Date.now()}@example.com`;
      await page.getByLabel("Email address").fill(email);
      await page
        .getByRole("button", { name: "Send verification code" })
        .click();
      await waitForApplicationTurnstileActions(page, [
        "application_verify_code",
      ]);
      await completeApplicationTurnstile(
        page,
        "application_verify_code",
        "discard-verify-token",
      );
      await page.getByLabel("Six-digit code").fill("424242");
      await page.getByRole("button", { name: "Verify email" }).click();
      await expect(
        page.getByRole("button", { name: `Sign out ${email}` }),
      ).toBeVisible();
    }

    test("applicant verification preserves a pending recovery decision", async ({
      page,
      context,
    }) => {
      await context.addCookies([
        { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
      ]);
      await startAnonymousDraft(page);
      const other = await context.newPage();
      await other.goto("/sponsor");
      await other.evaluate(() => {
        BroadcastChannel.prototype.postMessage = () => {};
      });
      const cleanup = other.getByRole("button", {
        name: "Clear all local draft copies",
      });
      await cleanup.click();
      await acceptConfirm(other);
      await expect(cleanup).toHaveCount(0);
      await page.getByLabel("Session title").fill("Unconfirmed local text");
      const retry = page.getByRole("button", { name: "Retry recovery" });
      await expect(retry).toBeVisible();
      await page.clock.install();
      await verifyApplicantEmail(page);
      await expect(retry).toBeVisible();
      await page.clock.fastForward(1500);
      expect(await countDraftCopies(page)).toBe(0);
      await retry.click();
      await expect.poll(() => countDraftCopies(page)).toBe(1);
    });

    test("applicant verification does not recreate a cleared recovery copy", async ({
      page,
      context,
    }) => {
      await context.addCookies([
        { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
      ]);
      await startAnonymousDraft(page);
      const button = page.getByRole("button", {
        name: "Clear all local draft copies",
      });
      await button.click();
      await acceptConfirm(page);
      await expect(button).toHaveCount(0);
      expect(await countDraftCopies(page)).toBe(0);
      await page.clock.install();
      await verifyApplicantEmail(page);
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      await page.clock.fastForward(1500);
      expect(await countDraftCopies(page)).toBe(0);
      await page.getByLabel("Session title").fill("A new verified edit");
      await expect.poll(() => countDraftCopies(page)).toBe(1);
    });

    for (const missed of [false, true]) {
      test(`permanent application discard blocks late recovery writes ${missed ? "without notification" : "in another tab"}`, async ({
        page,
        context,
      }) => {
        await startAnonymousDraft(page);
        await verifyApplicantEmail(page);
        await page.getByLabel("Session title").fill("Copy in verified browser");
        await expect
          .poll(() => readStoredDrafts(page))
          .toContain("Copy in verified browser");
        const id = await page
          .locator('#submitted-application input[name="submissionId"]')
          .inputValue();
        const other = await context.newPage();
        await installApplicationTurnstileMock(other);
        await other.goto(`/apply/form?draft=${encodeURIComponent(id)}`);
        const title = other.getByLabel("Session title");
        await expect(title).toBeEditable();
        await expect(
          other.getByText("Checking recovery…", { exact: true }),
        ).toHaveCount(0);
        await other
          .getByRole("button", { name: "Restore local edits" })
          .click();
        await expect(title).toHaveValue("Copy in verified browser");
        const text = "Unsaved in the open application";
        await title.fill(text);
        await expect.poll(() => readStoredDrafts(page)).toContain(text);
        if (missed)
          await page.evaluate(() => {
            BroadcastChannel.prototype.postMessage = () => {};
          });
        const panel = page
          .locator("details")
          .filter({ has: page.getByText("Discard draft", { exact: true }) });
        await panel.locator("summary").click();
        await panel.getByRole("button", { name: "Discard draft" }).click();
        await acceptConfirm(page);
        await expect(
          page.getByText("The application draft was permanently discarded.", {
            exact: true,
          }),
        ).toBeVisible();
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        if (missed) await title.fill("A later edit in the stale application");
        const closed = other
          .getByRole("alert")
          .filter({ hasText: "Application permanently discarded" });
        await expect(closed).toBeVisible({ timeout: 3500 });
        await expect(
          other.getByRole("button", { name: "Retry recovery" }),
        ).toHaveCount(0);
        await expect(title).toHaveCount(0);
        await expect(
          other.getByRole("button", { name: "Save draft" }),
        ).toHaveCount(0);
        const download = other.waitForEvent("download");
        await closed
          .getByRole("button", { name: "Export local edits" })
          .click();
        expect(await readFile(await (await download).path(), "utf8")).toContain(
          missed ? "A later edit in the stale application" : text,
        );
        expect(await countDraftCopies(page)).toBe(0);
        await other.close();
      });
    }

    test("applicant can permanently discard an unsubmitted draft", async ({
      page,
    }) => {
      const errors: Error[] = [];
      page.on("pageerror", (error) => errors.push(error));
      await startAnonymousDraft(page);
      await verifyApplicantEmail(page);
      await page
        .getByLabel("Session title")
        .fill("Verified browser recovery to discard");
      await expect.poll(() => countDraftCopies(page)).toBe(2);

      const discard = page.locator("details").filter({
        has: page.getByText("Discard draft", { exact: true }),
      });
      await discard.locator("summary").click();
      await expect(discard.locator('input[name="confirmDiscard"]')).toHaveValue(
        "no",
      );
      await discard.getByRole("button", { name: "Discard draft" }).click();
      await page.evaluate(() =>
        Object.defineProperty(crypto, "randomUUID", { value: undefined }),
      );
      await acceptConfirm(page);

      await expect(
        page.getByRole("status").filter({
          hasText: "The application draft was permanently discarded.",
        }),
      ).toBeVisible();
      await expect(
        page
          .locator("#submitted-application")
          .getByRole("heading", { name: "Untitled application", level: 1 }),
      ).toHaveCount(0);
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await expect(
        page.getByText("Browser recovery copy still needs deletion"),
      ).toHaveCount(0);
      expect(errors).toEqual([]);
    });

    test("applicant verifies email, saves a multi-speaker draft, submits it and appears in the admin queue", async ({
      browser,
      page,
    }) => {
      const unique = Date.now();
      const email = `browser-applicant-${unique}@example.com`;
      const title = `Operational clarity ${unique}`;

      await page.goto("/apply/form");
      await expect(
        page.getByRole("heading", { name: "Future of Events 2027" }),
      ).toBeVisible();
      await expect(page.getByText("What you will be asked")).toBeVisible();
      await expect(page.getByText(/Up to \d+ questions/)).toBeVisible();
      await expect(page.getByText("about 12 minutes")).toBeVisible();
      const applicationEntry = page.getByRole("link", {
        name: "Continue to application",
      });
      await expect(applicationEntry).toBeVisible();
      await applicationEntry.click();
      await expect(page).toHaveURL(/#apply$/u);
      await expect(
        page.getByRole("button", { name: "Start application" }),
      ).toBeVisible();
      await expect(
        page.getByRole("heading", { name: "Resume an application" }),
      ).toBeVisible();
      await page.getByLabel("Email address").fill(email);
      await page
        .getByRole("button", { name: "Send verification code" })
        .click();
      await expect(page.getByText("No email was sent")).toBeVisible();
      await page.getByLabel("Six-digit code").fill("000000");
      await page
        .getByRole("button", { name: "Verify and open applications" })
        .click();
      await expect(page.getByRole("alert")).toContainText(/verification code/i);
      await expect(page.getByLabel("Six-digit code")).toBeVisible();
      await page.getByLabel("Six-digit code").fill("424242");
      await page
        .getByRole("button", { name: "Verify and open applications" })
        .click();
      await expect(
        page.getByRole("heading", { name: "Call for Speakers" }),
      ).toBeVisible();

      await page.getByRole("button", { name: "Start application" }).click();
      await expect(
        page.getByRole("group", { name: "Tracks Required" }),
      ).toBeVisible();
      await page.route("**/apply/form/import/sessionize", async (route) => {
        await route.fulfill({
          contentType: "application/json",
          body: JSON.stringify({
            ok: true,
            profile: {
              name: "Imported Speaker",
              biography: "Imported public biography for review.",
              tagline: "Practical systems speaker",
              sourceUrl: "https://sessionize.com/imported-speaker/",
            },
          }),
        });
      });
      await page
        .getByLabel("Sessionize public profile")
        .fill("imported-speaker");
      await page.getByRole("button", { name: "Import profile" }).click();
      await expect(page.getByText("Imported for review")).toBeVisible();
      await expect(page.getByLabel("Speaker 1 name")).toHaveValue(
        "Imported Speaker",
      );
      await expect(page.getByLabel("Biography").last()).toHaveValue(
        "Imported public biography for review.",
      );
      await page.getByLabel("Session title").fill(title);
      await page
        .getByLabel("Session description")
        .fill(
          "A detailed, practical case study about removing ambiguity from event programme delivery.",
        );
      await page.getByLabel("Event Operations").check();
      await page.getByLabel("Format").selectOption("Workshop");
      await expect(page.getByLabel("Materials and room setup")).toBeVisible();
      await page
        .getByLabel("Materials and room setup")
        .fill("Moveable tables, a projector, and sticky notes.");
      await page.getByLabel("Speaker 1 name").fill("Avery Applicant");
      await page.getByRole("button", { name: "Add co-speaker" }).click();
      await page.getByLabel("Speaker 2 name").fill("Casey Collaborator");
      const coSpeakerEmail = page.getByLabel("Email").nth(1);
      await coSpeakerEmail.click();
      await coSpeakerEmail.pressSequentially(
        `browser-cospeaker-${unique}@example.com`,
      );
      await expect(coSpeakerEmail).toBeFocused();

      await page.getByRole("button", { name: "Save draft" }).click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Your draft has been saved.",
        }),
      ).toBeVisible();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      await page
        .getByLabel("Materials and room setup")
        .fill("Moveable tables and a projector.");
      await expect(
        page.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      await page.getByText("I have reviewed this application").click();
      await page.getByRole("button", { name: "Submit application" }).click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Your application has been submitted.",
        }),
      ).toBeVisible();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await expect(
        page.getByText("Draft conflict", { exact: true }),
      ).toHaveCount(0);
      const submittedApplicationId = new URL(page.url()).searchParams.get(
        "draft",
      );
      expect(submittedApplicationId).toBeTruthy();
      await expect(
        page.getByRole("button", { name: "Save revised application" }),
      ).toBeVisible();
      await page
        .locator("summary")
        .filter({ hasText: "Withdraw application" })
        .click();
      await expect(
        page.getByRole("button", { name: "Withdraw application" }),
      ).toBeVisible();
      const revisionSentence = "Updated: now includes 2026 benchmark data.";
      const description = page.getByLabel("Session description");
      await description.fill(
        `${await description.inputValue()} ${revisionSentence}`,
      );
      await expect(
        page.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      await page
        .getByText(
          "I have reviewed these changes and am ready to replace the current submitted version.",
        )
        .click();
      await page
        .getByRole("button", { name: "Save revised application" })
        .click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Your revised application has been submitted.",
        }),
      ).toBeVisible();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await expect(
        page.getByText("Draft conflict", { exact: true }),
      ).toHaveCount(0);
      await page.reload();
      await expect(page.getByLabel("Session description")).toHaveValue(
        new RegExp(
          `${revisionSentence.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`,
        ),
      );

      const cleanBrowser = await browser.newContext();
      try {
        const recoveryPage = await cleanBrowser.newPage();
        const applicationOrigin = new URL(page.url()).origin;
        await recoveryPage.goto(
          `${applicationOrigin}/applications/${encodeURIComponent(submittedApplicationId!)}/manage`,
        );
        await expect(recoveryPage).toHaveURL(
          new RegExp(
            `/apply/form\\?draft=${encodeURIComponent(submittedApplicationId!)}(?:#submitted-application)?$`,
            "u",
          ),
        );
        await expect(
          recoveryPage.getByRole("heading", { name: "Resume an application" }),
        ).toBeVisible();
        await recoveryPage.getByLabel("Email address").fill(email);
        await recoveryPage
          .getByRole("button", { name: "Send verification code" })
          .click();
        await recoveryPage.getByLabel("Six-digit code").fill("424242");
        await recoveryPage
          .getByRole("button", { name: "Verify and open applications" })
          .click();
        await expect(recoveryPage).toHaveURL(
          new RegExp(
            `/apply/form\\?draft=${encodeURIComponent(submittedApplicationId!)}$`,
            "u",
          ),
        );
        await expect(recoveryPage.getByLabel("Session title")).toHaveValue(
          title,
        );
        await expect(
          recoveryPage.getByRole("button", {
            name: "Save revised application",
          }),
        ).toBeVisible();
      } finally {
        await cleanBrowser.close();
      }

      await page.goto("/admin/submissions");
      const filters = page.getByRole("search");
      await filters.getByLabel("Search", { exact: true }).fill(title);
      await expect(page).toHaveURL(/query=/u);
      await expect(page.getByRole("link", { name: title })).toBeVisible();
      await page.getByRole("link", { name: title }).click();
      await expect(page.getByRole("heading", { name: title })).toBeVisible();
      await expect(
        page
          .getByRole("navigation", { name: "Breadcrumb" })
          .getByText(title, { exact: true }),
      ).toHaveAttribute("aria-current", "page");
      await expect(page).toHaveTitle(`${title} · Application · Program Cue`);
      await expect(page.locator("body")).toContainText(revisionSentence);
      // CFP-S2 hands this observed organiser route to CFP-S3 after verifying
      // the revised proposal. Reopening it must preserve the same record.
      const proposalUrl = page.url();
      expect(new URL(proposalUrl).pathname).toMatch(
        /^\/admin\/submissions\/[^/]+$/u,
      );
      expect(new URL(proposalUrl).searchParams.has("draft")).toBe(false);
      await page.goto(proposalUrl);
      await expect(page.getByRole("heading", { name: title })).toBeVisible();
      await expect(page.locator("body")).toContainText(revisionSentence);
      await expect(
        page.getByRole("heading", { name: "Status history" }),
      ).toBeVisible();
      const savedRevisions = page.locator("section").filter({
        has: page.getByRole("heading", { name: "Saved application revisions" }),
      });
      await expect(
        savedRevisions.getByText(/Revision \d+ · submitted/).first(),
      ).toBeVisible();
      const routing = page.locator("section").filter({
        has: page.getByRole("heading", { name: "Routing", exact: true }),
      });
      await expect(
        routing.getByText(/Call for Speakers · Form version \d+/),
      ).toBeVisible();
      await expect(
        routing.getByText(/Selected “Event Operations” →/),
      ).toContainText("No automatic review-team route configured");
      await expect(routing).toContainText("Routing does not assign evaluators");
      await expect(
        page.getByRole("link", { name: "Open in Review" }),
      ).toHaveAttribute(
        "href",
        /\/admin\/review\?submission=[^#]+#review-submission-/,
      );
      await expect(
        page.getByRole("link", { name: "View activity" }),
      ).toHaveAttribute("href", /panel=activity&activityQuery=/);
      await expect(
        page.getByRole("link", { name: "Preview participant view" }),
      ).toHaveAttribute("href", /\/admin\/speakers\/[^/]+\/preview$/u);
      await expect(
        page.getByRole("link", { name: "Return to filtered queue" }),
      ).toBeVisible();
      await expect(page.getByText("Casey Collaborator")).toBeVisible();
      await page
        .getByRole("link", { name: "Return to filtered queue" })
        .click();
      const routingFilters = page.getByRole("search");
      await routingFilters
        .getByLabel("Routing")
        .selectOption("missing_automatic");
      await expect(page).toHaveURL(/routing=missing_automatic/u);
      const filteredSubmissionRow = page.getByRole("row").filter({
        has: page.getByRole("link", { name: title }),
      });
      await expect(filteredSubmissionRow).toBeVisible();
      await expect(filteredSubmissionRow).toContainText(
        "No automatic team route",
      );
    });

    test("administrator creates a guaranteed direct session", async ({
      page,
    }) => {
      const unique = Date.now();
      await page.goto("/admin/schedule");
      await page
        .getByRole("link", { name: "Add session", exact: true })
        .click();
      await expect(page).toHaveURL(/\/admin\/sessions\/new$/u);
      const directSession = page.locator("form").filter({
        has: page.getByRole("button", {
          name: "Add session",
          exact: true,
        }),
      });
      await expect(directSession).toContainText(
        "Adding the session emails a portal invitation",
      );
      await directSession
        .getByLabel("Session title")
        .fill(`Sponsor briefing ${unique}`);
      await directSession.getByLabel("Track").selectOption({ index: 1 });
      await directSession
        .getByLabel("Description")
        .fill("A confirmed sponsor programme contribution.");
      await directSession.getByRole("button", { name: "Add session" }).click();
      await expect(
        directSession.getByRole("alert").filter({
          hasText: "Add at least one speaker with a name and valid email.",
        }),
      ).toBeVisible();
      await expect(directSession.getByLabel("Speaker 1 name")).toBeFocused();
      await directSession.getByLabel("Find existing speaker 1").fill("Priya");
      const existingEventSpeaker = directSession.getByRole("button", {
        name: /Priya Shah.*Already on this event roster/,
      });
      await expect(existingEventSpeaker).toBeEnabled();
      await existingEventSpeaker.click();
      await expect(directSession.getByLabel("Speaker 1 name")).toHaveValue(
        "Priya Shah",
      );
      await directSession.getByLabel("Speaker 1 name").fill("Morgan Sponsor");
      await directSession
        .getByLabel("Email", { exact: true })
        .fill(`sponsor-${unique}@example.com`);
      await directSession.getByRole("button", { name: "Add session" }).click();
      await expect(page).toHaveURL(
        /\/admin\/schedule\?session=[^&]+&created=1/u,
      );
      await expect(
        page.getByRole("status").filter({ hasText: "Direct session created" }),
      ).toContainText("selected for placement");
    });

    test("application queue URL state survives reload and invalid pages fail explicitly", async ({
      page,
    }) => {
      await page.goto("/admin/submissions");
      await expect(
        page.getByRole("heading", { name: "Applications", level: 1 }),
      ).toBeVisible();

      await page.getByLabel("Sort").selectOption("title-asc");
      await page.getByLabel("Density").selectOption("compact");
      await expect(page).toHaveURL(/sort=title-asc/u);
      await expect(page).toHaveURL(/density=compact/u);
      const columns = page.locator(".pc-data-grid-columns");
      await columns.locator("summary").click();
      await columns.getByLabel("Speakers").click();
      await expect(page).toHaveURL(/columns=submitter%2Croute%2Cstatus/u);

      await page.reload();
      await expect(page.getByLabel("Sort")).toHaveValue("title-asc");
      await expect(page.getByLabel("Density")).toHaveValue("compact");
      await page.locator(".pc-data-grid-columns summary").click();
      await expect(
        page.locator(".pc-data-grid-columns").getByLabel("Speakers"),
      ).not.toBeChecked();

      const malformed = await page.request.get(
        "/admin/submissions?density=unknown",
      );
      expect(malformed.status()).toBe(400);
      const stalePage = await page.request.get("/admin/submissions?page=999");
      expect(stalePage.status()).toBe(404);
      expect(await stalePage.text()).toContain(
        "This application result page no longer exists",
      );
    });

    test("authored conditional fields survive publication and toggle on the public form", async ({
      page,
    }) => {
      const unique = Date.now();
      await page.goto("/admin/submissions/form");
      await page.getByRole("button", { name: "Add section" }).click();
      await page
        .getByLabel("Section title")
        .last()
        .fill("Audience and outcomes");

      const editor = page.getByLabel("Visual call-for-speakers form editor");
      await expect(
        editor.locator(".fb-canvas-insertion-target.is-empty"),
      ).toBeVisible();
      await editor.getByRole("button", { name: "Add Long text" }).click();
      await expect(
        editor.locator(".fb-canvas-insertion-target.is-empty"),
      ).toHaveCount(0);
      await setStableFieldId(page, `key_takeaway_${unique}`);
      await page.getByLabel("Label", { exact: true }).fill("Key takeaway");
      await page
        .getByLabel("Field section")
        .selectOption({ label: "Audience and outcomes" });
      await page.getByLabel("Required when visible").check();

      await editor.getByRole("button", { name: "Add Dropdown" }).click();
      await setStableFieldId(page, `audience_level_${unique}`);
      await page.getByLabel("Label", { exact: true }).fill("Audience level");
      await page
        .getByLabel("Field section")
        .selectOption({ label: "Audience and outcomes" });
      await page
        .getByLabel("Options, one per line")
        .fill("Beginner\nIntermediate\nAdvanced");

      await editor.getByRole("button", { name: "Add Long text" }).click();
      await setStableFieldId(page, `workshop_prerequisites_${unique}`);
      await page
        .getByLabel("Label", { exact: true })
        .fill("Workshop prerequisites");
      await page
        .getByLabel("Field section")
        .selectOption({ label: "Audience and outcomes" });
      await page
        .getByLabel("Show this field when")
        .selectOption(`audience_level_${unique}`);
      await page.getByLabel("Equals").selectOption("Advanced");

      const audienceSection = page.locator(".fb-section-item").filter({
        has: page.locator('input[value="Audience and outcomes"]'),
      });
      await audienceSection.getByRole("button", { name: "Remove" }).click();
      await expect(page.getByRole("alert")).toContainText(
        "Move 3 assigned fields to another section",
      );

      await page.getByRole("button", { name: "Save draft" }).click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Draft form saved.",
        }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Publish version" }).click();
      await page.getByRole("button", { name: "Confirm publication" }).click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Published a new immutable form version",
        }),
      ).toBeVisible();

      await page.goto("/apply/form");
      await expect(
        page.getByText("Key takeaway", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText("Audience level", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText("Shown when Audience level is “Advanced”.", {
          exact: true,
        }),
      ).toBeVisible();
      await page.getByRole("link", { name: "Continue to application" }).click();

      await expect(
        page.getByRole("heading", { name: "Resume an application" }),
      ).toBeVisible();
      await page
        .getByLabel("Email address")
        .fill(`conditional-form-${unique}@example.com`);
      await page
        .getByRole("button", { name: "Send verification code" })
        .click();
      await page.getByLabel("Six-digit code").fill("424242");
      await page
        .getByRole("button", { name: "Verify and open applications" })
        .click();
      await page.getByRole("button", { name: "Start application" }).click();

      await expect(
        page.getByRole("heading", { name: "Audience and outcomes" }),
      ).toBeVisible();
      await expect(page.getByLabel("Key takeaway")).toBeVisible();
      const audienceLevel = page.getByLabel("Audience level");
      await expect(audienceLevel).toBeVisible();
      await expect(page.getByLabel("Workshop prerequisites")).toBeHidden();
      await audienceLevel.selectOption("Advanced");
      await expect(page.getByLabel("Workshop prerequisites")).toBeVisible();
      await audienceLevel.selectOption("Beginner");
      await expect(page.getByLabel("Workshop prerequisites")).toBeHidden();
    });

    test("typed answer fields survive publication on the public form", async ({
      page,
    }) => {
      const unique = Date.now();
      await page.goto("/admin/submissions/form");
      const editor = page.getByLabel("Visual call-for-speakers form editor");
      await showAllFieldTypes(page);
      await editor.getByRole("button", { name: "Add Checkbox" }).click();
      await setStableFieldId(page, `speaker_dinner_${unique}`);
      await page
        .getByLabel("Label", { exact: true })
        .fill("I can attend the speaker dinner");
      await editor.getByRole("button", { name: "Add Date" }).click();
      await setStableFieldId(page, `available_from_${unique}`);
      await page.getByLabel("Label", { exact: true }).fill("Available from");
      await editor.getByRole("button", { name: "Add Short text" }).click();
      await setStableFieldId(page, `dietary_${unique}`);
      await page
        .getByLabel("Label", { exact: true })
        .fill("Dietary requirements");
      await page
        .getByLabel("Show this field when")
        .selectOption(`speaker_dinner_${unique}`);
      await expect(
        page.getByText("Shown when that box is ticked."),
      ).toBeVisible();
      await expect(
        editor
          .locator(".fb-canvas-field")
          .filter({ hasText: "Dietary requirements" }),
      ).toContainText("Shown when I can attend the speaker dinner is ticked");

      await page.getByRole("button", { name: "Save draft" }).click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Draft form saved.",
        }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Publish version" }).click();
      await page.getByRole("button", { name: "Confirm publication" }).click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Published a new immutable form version",
        }),
      ).toBeVisible();

      await page.goto("/apply/form");
      await expect(
        page.getByText(
          "Shown when “I can attend the speaker dinner” is ticked.",
        ),
      ).toBeVisible();
      await page.getByRole("link", { name: "Continue to application" }).click();
      await page
        .getByLabel("Email address")
        .fill(`typed-fields-${unique}@example.com`);
      await page
        .getByRole("button", { name: "Send verification code" })
        .click();
      await page.getByLabel("Six-digit code").fill("424242");
      await page
        .getByRole("button", { name: "Verify and open applications" })
        .click();
      await page.getByRole("button", { name: "Start application" }).click();

      const dinner = page.getByRole("checkbox", {
        name: "I can attend the speaker dinner",
      });
      await expect(dinner).not.toBeChecked();
      const dietary = page.getByLabel("Dietary requirements");
      await expect(dietary).toBeHidden();
      await page.getByText("I can attend the speaker dinner").click();
      await expect(dinner).toBeChecked();
      await expect(dietary).toBeVisible();
      const availableFrom = page.getByLabel("Available from");
      await expect(availableFrom).toHaveAttribute("type", "date");
      await availableFrom.fill("2027-05-19");
      await expect(availableFrom).toHaveValue("2027-05-19");
    });

    test("stepped layout pages sections, keeps a speakers step, and submits", async ({
      page,
    }) => {
      const unique = Date.now();
      await page.goto("/admin/submissions/form");
      await expect(
        page.getByRole("heading", { name: "Form builder" }),
      ).toBeVisible();
      await page.locator("body[data-hydrated='true']").waitFor();
      await page.getByLabel("Applicant layout").selectOption("steps");
      await expect(page.getByLabel("Applicant layout")).toHaveValue("steps");
      await page.getByRole("button", { name: "Save draft" }).click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Draft form saved.",
        }),
      ).toBeVisible();
      await expect(page.getByLabel("Applicant layout")).toHaveValue("steps");
      await page.getByRole("button", { name: "Publish version" }).click();
      await page.getByRole("button", { name: "Confirm publication" }).click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Published a new immutable form version",
        }),
      ).toBeVisible();

      await page.goto("/apply/form");
      await page.getByRole("link", { name: "Continue to application" }).click();
      await page
        .getByLabel("Email address")
        .fill(`stepped-form-${unique}@example.com`);
      await page
        .getByRole("button", { name: "Send verification code" })
        .click();
      await page.getByLabel("Six-digit code").fill("424242");
      await page
        .getByRole("button", { name: "Verify and open applications" })
        .click();
      await page.getByRole("button", { name: "Start application" }).click();

      await expect(page.getByText(/^Step 1 of \d+:/)).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Continue" }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Submit application" }),
      ).toHaveCount(0);
      await expect(page.getByLabel("Speaker 1 name")).toHaveCount(0);

      await page.getByRole("button", { name: "Continue" }).click();
      const application = page.locator("#submitted-application");
      const sessionTitle = application.locator("#answer-title");
      await expect(sessionTitle).toBeVisible();
      await sessionTitle.fill(`Stepped session ${unique}`);
      await page
        .getByLabel("Session description")
        .fill("A practical takeaway for programme teams.");
      await page.getByLabel("Event Operations").check();
      await page.getByLabel("Format").selectOption("Presentation");
      await page.getByRole("button", { name: "Save draft" }).click();
      await expect(page.getByText("Your draft has been saved")).toBeVisible();
      await expect(sessionTitle).toBeVisible();
      await expect(page.getByText(/Step \d+ of \d+: Speakers/)).toHaveCount(0);
      await page.getByRole("button", { name: "Continue" }).click();

      if (await page.getByLabel("Key takeaway").count()) {
        await expect(sessionTitle).toHaveCount(0);
        await page.getByRole("button", { name: "Back" }).click();
        await expect(sessionTitle).toBeVisible();
        await page.getByRole("button", { name: "Continue" }).click();
        await page.getByLabel("Key takeaway").fill("A reusable checklist.");
        await page.getByRole("button", { name: "Continue" }).click();
      }

      await expect(page.getByText(/Step \d+ of \d+: Speakers/)).toBeVisible();
      await expect(page.getByLabel("Speaker 1 name")).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Submit application" }),
      ).toBeVisible();
      const confirmSubmission = page.getByRole("checkbox", {
        name: "I have reviewed this application and am ready to submit it.",
      });
      await confirmSubmission.check();
      await expect(confirmSubmission).toBeChecked();
      await page.getByRole("button", { name: "Save draft" }).click();
      await expect(page.getByText("Your draft has been saved")).toBeVisible();
      await expect(page.getByText(/Step \d+ of \d+: Speakers/)).toBeVisible();
      await expect(confirmSubmission).not.toBeChecked();

      await page.getByLabel("Speaker 1 name").fill("Avery Applicant");
      await confirmSubmission.check();
      await page.getByRole("button", { name: "Submit application" }).click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Your application has been submitted.",
        }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Save revised application" }),
      ).toBeVisible();
      await expect(page.getByText(/Step \d+ of \d+: Speakers/)).toBeVisible();
      await page.getByRole("button", { name: "Back" }).click();
      if (await page.getByLabel("Key takeaway").count()) {
        await page.getByRole("button", { name: "Back" }).click();
      }
      await expect(sessionTitle).toBeVisible();
      await expect(sessionTitle).toHaveValue(`Stepped session ${unique}`);
    });

    test("stepped error links focus grouped tracks and speakers", async ({
      page,
    }) => {
      test.setTimeout(60_000);
      const unique = Date.now();
      await page.goto("/admin/submissions/form");
      await expect(
        page.getByRole("heading", { name: "Form builder" }),
      ).toBeVisible();
      await page.locator("body[data-hydrated='true']").waitFor();
      await page.getByLabel("Applicant layout").selectOption("steps");
      await page.getByRole("button", { name: "Save draft" }).click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Draft form saved.",
        }),
      ).toBeVisible();
      await page.getByRole("button", { name: "Publish version" }).click();
      await page.getByRole("button", { name: "Confirm publication" }).click();
      await expect(
        page.locator(".validation-item.ok[role='status']").filter({
          hasText: "Published a new immutable form version",
        }),
      ).toBeVisible();

      await page.goto("/apply/form");
      await page.getByRole("link", { name: "Continue to application" }).click();
      await page
        .getByLabel("Email address")
        .fill(`stepped-focus-${unique}@example.com`);
      await page
        .getByRole("button", { name: "Send verification code" })
        .click();
      await page.getByLabel("Six-digit code").fill("424242");
      await page
        .getByRole("button", { name: "Verify and open applications" })
        .click();
      await page.getByRole("button", { name: "Start application" }).click();

      const application = page.locator("#submitted-application");
      const tracks = application.locator("#answer-category");
      for (let attempt = 0; attempt < 8; attempt += 1) {
        if (await tracks.count()) break;
        const continueButton = page.getByRole("button", { name: "Continue" });
        if ((await continueButton.count()) === 0) break;
        await continueButton.click();
      }
      await expect(tracks).toBeVisible();
      await application
        .locator("#answer-title")
        .fill(`Focus session ${unique}`);
      await page
        .getByLabel("Session description")
        .fill("A practical takeaway for programme teams.");
      await page.getByLabel("Format").selectOption("Presentation");
      await page.getByRole("button", { name: "Continue" }).click();
      await page.getByRole("link", { name: /Tracks is required/ }).click();
      await expect(tracks).toBeFocused();
      await page
        .getByRole("status")
        .getByRole("link", { name: "Tracks", exact: true })
        .click();
      await expect(tracks).toBeFocused();

      await page.getByLabel("Event Operations").check();
      for (let attempt = 0; attempt < 8; attempt += 1) {
        if (await page.getByLabel("Speaker 1 name").count()) break;
        if (await page.getByLabel("Key takeaway").count()) {
          await page.getByLabel("Key takeaway").fill("A reusable checklist.");
        }
        const continueButton = page.getByRole("button", { name: "Continue" });
        if ((await continueButton.count()) === 0) break;
        await continueButton.click();
      }
      await expect(page.getByLabel("Speaker 1 name")).toBeVisible();
      const speakers = application.locator("#application-speakers");
      await expect(speakers).toHaveAttribute("tabindex", "-1");
      await speakers.focus();
      await expect(speakers).toBeFocused();
    });
  });
