import { expect, test } from "@playwright/test";
import { countDraftCopies, readStoredDrafts } from "./support/draft-recovery";
import { resetDemoEvent } from "./support/reset-demo-event";

test.afterEach(async ({ request }) => {
  await resetDemoEvent(request);
});

test.beforeEach(async ({ page, request }) => {
  await resetDemoEvent(request);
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
  await page.goto("/admin/communications");
  await page.locator("body[data-hydrated='true']").waitFor();
});

for (const mode of [
  "creation",
  "a new version",
  "an account switch",
  "publication during creation",
  "publication during a new version",
]) {
  const creating = !mode.endsWith("a new version");
  const publishing = mode.startsWith("publication");
  test(`continued template edits survive ${mode} in the original account`, async ({
    page,
    browser,
  }) => {
    const create = page.getByRole("link", {
      name: "New template",
      exact: true,
    });
    const save = page.getByRole("button", {
      name: "Save as new draft version",
    });
    const subject = page.getByRole("textbox", { name: "Subject", exact: true });
    const local = page.getByText("Saved locally", { exact: true });
    const restore = page.getByRole("button", { name: "Restore local edits" });
    const checking = page.getByText("Checking recovery…", { exact: true });
    await create.click();
    await expect(
      page.getByRole("textbox", { name: "Template name", exact: true }),
    ).toBeVisible();
    await expect(checking).toBeHidden();
    await page
      .getByRole("textbox", { name: "Template name", exact: true })
      .fill("Template during save");
    await page
      .getByRole("textbox", { name: /^Physical address/u })
      .fill("Local test venue");
    if (!creating) {
      await save.click();
      await expect(
        page.getByRole("heading", { name: "Edit Template during save" }),
      ).toBeVisible();
      await expect(checking).toBeHidden();
    }
    await subject.fill("Submitted subject");
    await expect(local).toBeVisible();
    const before = page.url();
    let release!: () => void;
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    let saved = false;
    await page.route("**/admin/communications.data*", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch();
      saved = true;
      await resume;
      await route.fulfill({ response });
    });
    try {
      await save.click();
      await subject.fill("Edited while saving");
      await expect(local).toBeVisible();
      if (publishing) {
        await expect.poll(() => saved).toBe(true);
        // Let another browser publish the exact committed version before
        // the first tab receives the redirect and reads it back.
        const other = await browser.newPage({
          baseURL: new URL(page.url()).origin,
          storageState: await page.context().storageState(),
        });
        try {
          await other.goto("/admin/communications");
          await other.locator("body[data-hydrated='true']").waitFor();
          const item = other
            .locator("a.template-item")
            .filter({ hasText: "Template during save" })
            .filter({ hasText: creating ? "v1" : "v2" });
          await item.click();
          await expect(
            other.getByRole("textbox", { name: "Subject", exact: true }),
          ).toHaveValue("Submitted subject");
          await other
            .getByRole("button", {
              name: "Publish this saved version",
              exact: true,
            })
            .click();
          await expect(item).toContainText("Live");
        } finally {
          await other.close();
        }
      }
    } finally {
      release();
    }
    await expect(page).not.toHaveURL(before);
    await expect(save).toBeEnabled();
    await expect(subject).toHaveValue("Edited while saving");
    if (publishing) {
      await expect(
        page.locator('a.template-item[aria-current="true"]'),
      ).toContainText("Live");
      await expect(page.getByText(/Draft version [0-9]+ saved/)).toHaveCount(0);
    } else {
      await expect(
        page.getByRole("button", { name: "Save changes before publishing" }),
      ).toBeDisabled();
    }
    await expect(local).toBeVisible();
    await expect.poll(() => countDraftCopies(page)).toBe(1);
    if (mode === "an account switch") {
      const original = await readStoredDrafts(page);
      const selected = page.locator('a.template-item[aria-current="true"]');
      const switchTo = async (identity: string) => {
        await page.context().addCookies([
          {
            url: new URL(page.url()).origin,
            name: "program_cue_demo_identity",
            value: identity,
          },
        ]);
        await selected.click();
        await expect(checking).toBeHidden();
      };
      await switchTo("owner");
      await expect(subject).toHaveValue("Submitted subject");
      await expect(restore).toHaveCount(0);
      await subject.fill("Owner's own private subject");
      await expect(local).toBeVisible();
      await expect.poll(() => countDraftCopies(page)).toBe(2);
      const [old] = JSON.parse(original);
      const snapshots = JSON.parse(await readStoredDrafts(page));
      expect(snapshots).toContainEqual(old);
      expect(
        snapshots.find(
          (item: { personId: string }) => item.personId !== old.personId,
        ).payload.subject,
      ).toBe("Owner's own private subject");
      await switchTo("administrator");
      await restore.click();
      await expect(subject).toHaveValue("Edited while saving");
      return;
    }
    await page.reload();
    await expect(subject).toHaveValue("Submitted subject");
    await restore.click();
    await expect(subject).toHaveValue("Edited while saving");
    await save.click();
    await expect.poll(() => countDraftCopies(page)).toBe(0);
    await create.click();
    await expect(checking).toBeHidden();
    await expect(restore).toHaveCount(0);
  });
}

test("rejected template edits survive Back to an earlier save notice", async ({
  page,
}) => {
  const create = page.getByRole("link", { name: "New template", exact: true });
  const save = page.getByRole("button", { name: "Save as new draft version" });
  const name = page.getByRole("textbox", {
    name: "Template name",
    exact: true,
  });
  const message = page.getByRole("textbox", { name: "Message", exact: true });
  const local = page.getByText("Saved locally", { exact: true });
  await create.click();
  await expect(name).toBeVisible();
  await expect(
    page.getByText("Checking recovery…", { exact: true }),
  ).toBeHidden();
  await name.fill("Successfully saved template");
  await page
    .getByRole("textbox", { name: /^Physical address/u })
    .fill("Local test venue");
  await expect(local).toBeVisible();
  await save.click();
  await expect(
    page.getByRole("heading", { name: "Edit Successfully saved template" }),
  ).toBeVisible();
  await expect.poll(() => countDraftCopies(page)).toBe(0);
  const saved = page.url();
  await create.click();
  await expect(name).toHaveValue("");
  await expect(
    page.getByText("Checking recovery…", { exact: true }),
  ).toBeHidden();
  await name.fill("Unsaved template");
  const invalid = "Unrecognised {{recipient.unknown}}";
  await message.fill(invalid);
  await expect(local).toBeVisible();
  const rejected = page.waitForResponse(
    (response) =>
      response.request().method() === "POST" && response.status() === 422,
  );
  await save.click();
  await rejected;
  await expect(save).toBeEnabled();
  await page.goBack();
  await expect(page).toHaveURL(saved);
  await expect(name).toHaveValue("Successfully saved template");
  await create.click();
  await page.getByRole("button", { name: "Restore local edits" }).click();
  await expect(name).toHaveValue("Unsaved template");
  await expect(message).toHaveValue(invalid);
});

test("new email templates preserve separately published confirmation and decision versions", async ({
  page,
}) => {
  test.setTimeout(60_000);
  page.setDefaultTimeout(10_000);
  const ids: string[] = [];
  for (const template of [
    {
      name: "Separate submission confirmation",
      category: "submission_confirmation",
      label: "Submission confirmation",
    },
    { name: "Separate decision", category: "decision", label: "Decision" },
  ]) {
    await page.getByRole("link", { name: "New template", exact: true }).click();
    await expect(
      page.getByRole("heading", { name: "New email template", exact: true }),
    ).toBeVisible();
    await expect(page.locator('input[name="templateId"]')).toHaveCount(0);
    await page
      .getByRole("textbox", { name: "Subject", exact: true })
      .fill(template.name);
    await page
      .getByRole("textbox", { name: "Message", exact: true })
      .fill(
        "Hello {{recipient.firstName}}, this is explicit local fixture content.",
      );
    await page
      .getByRole("textbox", { name: "Template name", exact: true })
      .fill(template.name);
    await page
      .getByRole("combobox", { name: "Type", exact: true })
      .selectOption(template.category);
    await page
      .getByRole("textbox", { name: /^Physical address/u })
      .fill("Evaluation fixture: local test venue");
    await page
      .getByRole("button", { name: "Save as new draft version", exact: true })
      .click();
    await expect(
      page.getByRole("heading", {
        name: `Edit ${template.name}`,
        exact: true,
      }),
    ).toBeVisible();
    const id = await page.locator('input[name="templateId"]').inputValue();
    expect(ids).not.toContain(id);
    ids.push(id);
    await page
      .getByRole("button", {
        name: "Publish this saved version",
        exact: true,
      })
      .click();
    const link = page.getByRole("link", {
      name: `${template.name} ${template.label} · v1 Live`,
      exact: true,
    });
    await expect(link).toBeVisible();
    await page.reload();
    await expect(link).toBeVisible();
  }
  await expect(
    page.getByRole("link", {
      name: "Separate submission confirmation Submission confirmation · v1 Live",
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", {
      name: "Separate decision Decision · v1 Live",
      exact: true,
    }),
  ).toBeVisible();
  await page
    .getByRole("link", {
      name: "Separate submission confirmation Submission confirmation · v1 Live",
      exact: true,
    })
    .click();
  await expect(
    page.getByRole("textbox", { name: "Subject", exact: true }),
  ).toHaveValue("Separate submission confirmation");
  await page.reload();
  await expect(
    page.getByRole("textbox", { name: "Subject", exact: true }),
  ).toHaveValue("Separate submission confirmation");
});
