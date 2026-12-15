import { readFile } from "node:fs/promises";
import {
  type APIResponse,
  type Browser,
  expect,
  type Page,
  type Route,
  test,
} from "@playwright/test";
import { UNSAFE_decodeViaTurboStream } from "react-router";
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
  readStoredDrafts,
} from "./support/draft-recovery";
import { e2eOrigin } from "./support/e2e-origin";
import { openRecordPanel } from "./support/open-record-panel";
import { resetDemoEvent } from "./support/reset-demo-event";

function holdDraftTransaction(page: Page) {
  return page.evaluateHandle(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("program-cue-draft-recovery", 3);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    let holding = true;
    const store = db
      .transaction("snapshots", "readwrite")
      .objectStore("snapshots");
    const hold = () => {
      if (holding) store.get("hold").onsuccess = hold;
      else db.close();
    };
    hold();
    return () => {
      holding = false;
    };
  });
}

async function addEventTrack(page: Page) {
  const other = await page.context().newPage();
  try {
    await openWorkspaceForSignOut(other, "success", "/admin/event");
    await openRecordPanel(other, "Programme tracks");
    const track = other.getByLabel("New track");
    await track.fill("Additional track");
    await track.press("Enter");
    await other.getByRole("button", { name: "Save event" }).click();
    await expect(
      other.getByText("Event settings saved.", { exact: true }),
    ).toBeVisible();
  } finally {
    await other.close();
  }
}

async function clearDraftRecovery(page: Page) {
  await page.evaluate(async () => {
    await new Promise<void>((resolve, reject) => {
      const request = indexedDB.open("program-cue-draft-recovery", 3);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const database = request.result;
        const transaction = database.transaction("snapshots", "readwrite");
        transaction.objectStore("snapshots").clear();
        transaction.oncomplete = () => {
          database.close();
          resolve();
        };
        transaction.onerror = () => {
          database.close();
          reject(transaction.error);
        };
      };
    });
  });
}

test("form drafts restore explicitly and stale browser payloads are pruned", async ({
  page,
}) => {
  await page.goto("/admin/submissions/form");
  await page.locator("body[data-hydrated='true']").waitFor();
  await clearDraftRecovery(page);
  await page.reload();
  await page.locator("body[data-hydrated='true']").waitFor();

  await expect(
    page.getByText("Checking recovery…", { exact: true }),
  ).toHaveCount(0);
  const introduction = page.getByLabel("Introduction");
  const serverValue = await introduction.inputValue();
  const recoveredValue = `Unsubmitted browser recovery ${Date.now()}`;
  await introduction.fill(recoveredValue);
  await expect(introduction).toHaveValue(recoveredValue);
  await expect(page.getByText("Saved locally", { exact: true })).toBeVisible();

  await page.reload();
  await page.locator("body[data-hydrated='true']").waitFor();
  await expect(introduction).toHaveValue(serverValue);
  await expect(
    page.getByRole("button", { name: "Restore local edits" }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Restore local edits" }).click();
  await expect(introduction).toHaveValue(recoveredValue);
  await expect(page.getByText("Restored draft", { exact: true })).toBeVisible();

  await page.reload();
  await page.locator("body[data-hydrated='true']").waitFor();
  await page.getByRole("button", { name: "Discard recovery copy" }).click();
  await expect(introduction).toHaveValue(serverValue);

  const expiredKey = JSON.stringify([
    1,
    "expired-event",
    "expired-person",
    "review",
    "expired-record",
  ]);
  const renewedKey = expiredKey.replace("expired-record", "renewed-record");
  await page.evaluate(
    async ({ key, renewedKey }) => {
      await new Promise<void>((resolve, reject) => {
        const request = indexedDB.open("program-cue-draft-recovery", 3);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => {
          const database = request.result;
          const transaction = database.transaction("snapshots", "readwrite");
          const expired = {
            key,
            eventId: "expired-event",
            personId: "expired-person",
            recordType: "review",
            recordId: "expired-record",
            schemaVersion: 1,
            serverRevision: "1",
            payload: { privateNotes: "expired private data" },
            savedAt: Date.now() - 10_000,
            expiresAt: Date.now() - 1,
            writerId: "expired-writer",
          };
          const store = transaction.objectStore("snapshots");
          store.put(expired);
          store.put({
            ...expired,
            key: renewedKey,
            recordId: "renewed-record",
          });
          transaction.oncomplete = () => {
            database.close();
            resolve();
          };
          transaction.onerror = () => reject(transaction.error);
        };
      });
    },
    { key: expiredKey, renewedKey },
  );

  // Queue a second writer behind the expiry scan, before its delete transaction.
  await page.addInitScript((key) => {
    const open = IDBObjectStore.prototype.openCursor;
    IDBObjectStore.prototype.openCursor = function (...args) {
      if (this.name === "snapshots") {
        IDBObjectStore.prototype.openCursor = open;
        const writer = this.transaction.db
          .transaction("snapshots", "readwrite")
          .objectStore("snapshots");
        const read = writer.get(key);
        read.onsuccess = () =>
          writer.put({
            ...read.result,
            savedAt: Date.now(),
            expiresAt: Date.now() + 60_000,
            writerId: "new-writer",
          });
      }
      return open.apply(this, args);
    };
  }, renewedKey);

  await page.reload();
  await page.locator("body[data-hydrated='true']").waitFor();
  await expect(
    page.getByText("Checking recovery…", { exact: true }),
  ).toBeHidden();
  await expect
    .poll(() =>
      page.evaluate(async () => {
        return new Promise<string[]>((resolve, reject) => {
          const request = indexedDB.open("program-cue-draft-recovery", 3);
          request.onerror = () => reject(request.error);
          request.onsuccess = () => {
            const database = request.result;
            const transaction = database.transaction("snapshots", "readonly");
            const get = transaction.objectStore("snapshots").getAll();
            get.onsuccess = () =>
              resolve(get.result.map((copy) => copy.writerId));
            get.onerror = () => reject(get.error);
            transaction.oncomplete = () => database.close();
          };
        });
      }),
    )
    .toEqual(["new-writer"]);
});

async function reopenReview(browser: Browser, assignmentId: string) {
  const admin = await browser.newContext({ baseURL: e2eOrigin });
  try {
    await admin.addCookies([
      {
        url: e2eOrigin,
        name: "program_cue_demo_identity",
        value: "administrator",
      },
      { url: e2eOrigin, name: "program_cue_event", value: "evt-foe-2025" },
    ]);
    // Send this one-shot mutation over the fresh administrator browser's
    // connection. A reset on a pooled test request leaves the outcome unknown.
    const page = await admin.newPage();
    await page.goto("/admin/review");
    const result = await page.evaluate(async (id) => {
      const response = await fetch("/admin/review.data", {
        method: "POST",
        body: new URLSearchParams({
          intent: "reopen-review",
          assignmentId: id,
          reason: "Update this assessment for the next committee meeting.",
          confirmed: "true",
        }),
      });
      return { status: response.status, text: await response.text() };
    }, assignmentId);
    expect(result.status).toBe(200);
    expect(result.text).toContain("Review reopened");
  } finally {
    await admin.close();
  }
}

async function writeDeployedReviewKey(page: Page, predatesAssignment: boolean) {
  await page.evaluate(async (predatesAssignment) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("program-cue-draft-recovery", 3);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction("snapshots", "readwrite");
        const store = tx.objectStore("snapshots");
        const records = store.getAll();
        records.onsuccess = () => {
          const [current] = records.result;
          const scope = JSON.parse(current.key);
          const assignedAt = scope.pop();
          const id = scope[4];
          store.delete(current.key);
          const savedAt = predatesAssignment
            ? assignedAt * 1000 - 1000
            : current.savedAt;
          store.put({
            key: JSON.stringify(scope),
            schemaVersion: current.schemaVersion,
            eventId: current.eventId,
            personId: current.personId,
            recordType: "review",
            recordId: id,
            serverRevision: current.serverRevision,
            payload: current.payload,
            savedAt,
            expiresAt: savedAt + 86400000,
            writerId: current.writerId,
          });
        };
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
  }, predatesAssignment);
}

async function waitForReviewRecovery(page: Page) {
  // Desktop hides the header status even while IndexedDB is opening.
  // Wait for the checking text to leave the DOM on every viewport.
  await expect(
    page.getByText("Checking recovery", { exact: true }),
  ).toHaveCount(0);
}

for (const copy of ["current", "deployed", "before reassignment"]) {
  test(`restored review notes restore their character count (${copy})`, async ({
    page,
  }) => {
    await page.context().addCookies([
      {
        name: "program_cue_event",
        value: "evt-foe-2025",
        domain: "127.0.0.1",
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      },
      {
        name: "program_cue_demo_identity",
        value: "evaluator",
        domain: "127.0.0.1",
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
    await page.goto("/review/workbench");
    await page.locator("body[data-hydrated='true']").waitFor();
    await clearDraftRecovery(page);
    await page.reload();
    await page.locator("body[data-hydrated='true']").waitFor();

    const feedback = page.getByLabel("Applicant feedback");
    const count = page.locator("#review-note-submitterFeedback-count");
    const recoveredValue = `Recovered reviewer note ${Date.now()}`;
    await waitForReviewRecovery(page);
    // Opening the return dialog pauses server autosave while the real
    // editor writes a recovery copy for this assignment.
    await feedback.fill(recoveredValue);
    await page.getByRole("button", { name: "Cannot review" }).click();
    await expect.poll(() => readStoredDrafts(page)).toContain(recoveredValue);

    if (copy !== "current")
      await writeDeployedReviewKey(page, copy === "before reassignment");
    await page.reload();
    if (copy === "before reassignment") {
      await page.locator("body[data-hydrated='true']").waitFor();
      await waitForReviewRecovery(page);
      await expect(
        page.getByRole("button", { name: "Restore local edits" }),
      ).toBeHidden();
      await expect(feedback).not.toHaveValue(recoveredValue);
      return;
    }
    await page.locator("body[data-hydrated='true']").waitFor();
    await expect(
      page.getByRole("button", { name: "Restore local edits" }),
    ).toBeVisible();
    await page.clock.install();
    await page.getByRole("button", { name: "Restore local edits" }).click();

    await expect(feedback).toHaveValue(recoveredValue);
    await expect(count).toContainText(`${recoveredValue.length} / 8,000`);
    await expect.poll(() => countDraftCopies(page)).toBe(0);
  });
}

async function openWorkspaceForSignOut(
  page: Page,
  mode: "success" | "rejected" | "stalled",
  path = "/sponsor",
) {
  await page.goto(path);
  await page.locator("body[data-hydrated='true']").waitFor();
  if (mode !== "success") {
    await page.evaluate((failure) => {
      Object.defineProperty(indexedDB, "open", {
        configurable: true,
        value: () => {
          if (failure === "rejected") throw new Error("Storage unavailable");
          return new EventTarget();
        },
      });
    }, mode);
  }
}

test.describe("draft save acknowledgements", () => {
  test.beforeEach(async ({ request, context }) => {
    await resetDemoEvent(request);
    await context.addCookies([
      { url: e2eOrigin, name: "program_cue_event", value: "evt-foe-2025" },
    ]);
  });
  test.afterEach(async ({ request }) => {
    await resetDemoEvent(request);
  });

  for (const change of ["default selection", "loaded form", "viewer"]) {
    test(`form acknowledgement stays scoped after a change of ${change}`, async ({
      page,
      context,
    }) => {
      const path = "/admin/submissions/form";
      const save = page.getByRole("button", {
        name: "Save draft",
        exact: true,
      });
      const intro = page.getByLabel("Introduction");
      const form = page.locator('#form-builder input[name="id"]');
      let alternate = "";
      if (change !== "viewer") {
        await openWorkspaceForSignOut(page, "success", `${path}?new=1`);
        await intro.fill("Separate form instructions");
        await page.getByText("Form properties", { exact: true }).click();
        await page
          .locator("input[name=publicSlug]")
          .fill("other-form-on-refresh");
        await save.click();
        await expect(page).toHaveURL(/[?&]created=1/);
        alternate = await form.inputValue();
        expect(alternate).toBeTruthy();
      }
      await openWorkspaceForSignOut(page, "success", path);
      const original = await form.inputValue();
      expect(original).toBeTruthy();
      expect(original).not.toBe(alternate);
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      await intro.fill("Submitted instructions");
      await expect(
        page.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      let posted: string | null = null;
      await page.route("**/admin/submissions/form.data*", async (route) => {
        const url = new URL(route.request().url());
        if (route.request().method() === "POST") {
          posted = url.searchParams.get("form");
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          await intro.fill("Private edits while submitting");
          await expect
            .poll(() => readStoredDrafts(page))
            .toContain("Private edits while submitting");
          if (change === "viewer")
            await context.addCookies([
              {
                url: e2eOrigin,
                name: "program_cue_demo_identity",
                value: "owner",
              },
            ]);
          return route.fulfill({ response });
        }
        // Use the real loader for another form to simulate a changed
        // default, or an unexpected selection despite a pinned action.
        if (
          change === "loaded form" ||
          (change === "default selection" && !url.searchParams.has("form"))
        ) {
          url.searchParams.set("form", alternate);
          return route.continue({ url: url.href });
        }
        return route.continue();
      });
      const refresh = page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          response.url().includes("/admin/submissions/form.data"),
      );
      await save.click();
      expect((await refresh).status()).toBe(200);
      await expect(save).toBeEnabled();
      if (change === "default selection") {
        await expect(intro).toHaveValue("Private edits while submitting");
        await expect(form).toHaveValue(original);
        expect(posted).toBe(original);
        expect(new URL(page.url()).searchParams.get("form")).toBe(original);
      } else {
        await expect(intro).toHaveValue(
          change === "viewer"
            ? "Submitted instructions"
            : "Separate form instructions",
        );
        await expect(form).toHaveValue(
          change === "viewer" ? original : alternate,
        );
        await expect(
          page.getByText("Draft form saved.", { exact: true }),
        ).toBeHidden();
      }
      await expect(
        page.getByRole("button", { name: "Load server version" }),
      ).toBeHidden();
      const copies = JSON.parse(await readStoredDrafts(page));
      expect(copies).toHaveLength(1);
      expect(copies[0]).toMatchObject({
        recordId: original,
        personId: "person-demo-admin",
      });
      expect(JSON.stringify(copies)).toContain(
        "Private edits while submitting",
      );
    });
  }

  for (const scenario of [
    "after an external save",
    "at the same revision",
    "with updated event choices",
    "with updated event choices after cleanup",
  ]) {
    const concurrent = scenario === "after an external save";
    const choices = scenario.includes("updated event choices");
    const cleanup = scenario.endsWith("cleanup");
    test(`reopening the current form keeps unsaved edits ${scenario}`, async ({
      page,
      context,
      browser,
    }) => {
      const path = "/admin/submissions/form";
      if (cleanup)
        await context.addCookies([
          { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
        ]);
      await openWorkspaceForSignOut(page, "success", path);
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const intro = page.getByLabel("Introduction");
      await intro.fill("Important instructions");
      await expect(
        page.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      if (concurrent) {
        const other = await browser.newPage({
          baseURL: e2eOrigin,
          storageState: await context.storageState(),
        });
        try {
          await openWorkspaceForSignOut(other, "success", path);
          await other.getByLabel("Introduction").fill("Different instructions");
          await other
            .getByRole("button", { name: "Save draft", exact: true })
            .click();
          await expect(
            other.getByText("Draft form saved.", { exact: true }),
          ).toBeVisible();
        } finally {
          await other.close();
        }
      }
      if (cleanup) {
        const clear = page.getByRole("button", {
          name: "Clear all local draft copies",
        });
        await clear.click();
        await acceptConfirm(page);
        await expect(clear).toHaveCount(0);
        expect(await countDraftCopies(page)).toBe(0);
      }
      if (choices) {
        await addEventTrack(page);
      }
      const refreshed = page.waitForResponse(
        (response) =>
          response.request().method() === "GET" &&
          response.url().includes("/admin/submissions/form.data"),
      );
      await page
        .getByRole("button", { name: "Search or run a command" })
        .click();
      const commands = page.getByRole("dialog");
      await commands.locator("input").first().fill("form builder");
      await commands
        .getByText("Application form builder", { exact: true })
        .click();
      await (await refreshed).finished();
      await expect(commands).toBeHidden();
      const save = page.getByRole("button", {
        name: "Save draft",
        exact: true,
      });
      if (concurrent) {
        await expect(
          page.getByRole("button", { name: "Load server version" }),
        ).toBeVisible();
        await expect(save).toBeDisabled();
      } else await expect(save).toBeEnabled();
      await expect(intro).toHaveValue("Important instructions");
      if (choices) {
        await expect(page.locator("input[name=schema]")).toHaveValue(
          /Additional track/,
        );
        if (cleanup) {
          await page.clock.install();
          await page.clock.fastForward(1100);
          expect(await countDraftCopies(page)).toBe(0);
        }
        await save.click();
        await expect(
          page.getByText("Draft form saved.", { exact: true }),
        ).toBeVisible();
        await page.reload();
        await expect(intro).toHaveValue("Important instructions");
        return;
      }
      expect(await readStoredDrafts(page)).toContain("Important instructions");
      await page.reload();
      await page.getByRole("button", { name: "Restore local edits" }).click();
      await expect(intro).toHaveValue("Important instructions");
    });
  }

  test("form password entry waits for recovery verification", async ({
    page,
  }) => {
    await openWorkspaceForSignOut(page, "success", "/admin/submissions/form");
    const access = page.locator("select[name=accessMode]");
    const props = page.getByText("Form properties", { exact: true });
    await props.click();
    await access.selectOption("password_protected");
    const save = page.getByRole("button", { name: "Save draft", exact: true });
    const password = page.locator("input[name=accessPassword]");
    await password.fill("demo-first-passphrase");
    await save.click();
    await expect(
      page.getByText("Draft form saved.", { exact: true }),
    ).toBeVisible();
    await expect(password).toHaveValue("");
    await page.getByLabel("Introduction").fill("A recovered form introduction");
    await expect(
      page.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    await page.reload();
    await props.click();
    const restore = page.getByRole("button", { name: "Restore local edits" });
    await expect(restore).toBeVisible();
    await expect(password).toBeEnabled();
    await page.evaluate(delayNextRecoveryOpen);
    await restore.click();
    try {
      await expect(password).toBeDisabled({ timeout: 1500 });
    } finally {
      await page.evaluate(() =>
        window.dispatchEvent(new Event("resume-recovery")),
      );
    }
    await expect(page.getByLabel("Introduction")).toHaveValue(
      "A recovered form introduction",
    );
    await expect(password).toBeEnabled();
    await password.fill("demo-later-passphrase");
    expect(await readStoredDrafts(page)).not.toContain("demo-later-passphrase");
  });

  test("discard requires the reviewed write even when the clock repeats", async ({
    page,
    context,
  }) => {
    const path = "/admin/submissions/form";
    await openWorkspaceForSignOut(page, "success", path);
    const field = page.getByLabel("Introduction");
    await expect(
      page.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await page.clock.setFixedTime(new Date());
    await field.fill("Earlier instructions for review");
    await expect(
      page.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    const [reviewed] = JSON.parse(await readStoredDrafts(page));
    const other = await context.newPage();
    await openWorkspaceForSignOut(other, "success", path);
    const discard = other.getByRole("button", {
      name: "Discard recovery copy",
    });
    await expect(discard).toBeEnabled();
    await page.evaluate(() => {
      BroadcastChannel.prototype.postMessage = () => {};
    });
    await field.fill("Newer unreviewed instructions");
    await expect
      .poll(() => readStoredDrafts(page))
      .toContain("Newer unreviewed instructions");
    const [current] = JSON.parse(await readStoredDrafts(page));
    expect(current).toMatchObject({
      writerId: reviewed.writerId,
      savedAt: reviewed.savedAt,
    });
    await discard.click();
    await expect(other.getByText(/The browser copy changed/)).toBeVisible({
      timeout: 3000,
    });
    await other.getByRole("button", { name: "Retry recovery" }).click();
    await other.getByRole("button", { name: "Restore local edits" }).click();
    await expect(other.getByLabel("Introduction")).toHaveValue(
      "Newer unreviewed instructions",
    );
  });

  test("delayed revert notifications leave a newer owned copy saved", async ({
    page,
    context,
  }) => {
    const path = "/admin/submissions/form";
    await openWorkspaceForSignOut(page, "success", path);
    const intro = page.getByLabel("Introduction");
    const saved = page.getByText("Saved locally", { exact: true });
    const baseline = await intro.inputValue();
    await page.evaluate(() => {
      const post = BroadcastChannel.prototype.postMessage;
      BroadcastChannel.prototype.postMessage = function (value) {
        if (value?.type === "cleared") {
          window.addEventListener(
            "deliver-clear",
            () => post.call(this, value),
            { once: true },
          );
        } else post.call(this, value);
      };
    });
    await expect(
      page.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await intro.fill("Work in the first tab");
    await expect(saved).toBeVisible();
    await intro.fill(baseline);
    await expect.poll(() => countDraftCopies(page)).toBe(0);
    const other = await context.newPage();
    await openWorkspaceForSignOut(other, "success", path);
    const newer = other.getByLabel("Introduction");
    await expect(
      other.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await newer.fill("Own work in the other tab");
    await expect(
      other.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    await page.evaluate(() => window.dispatchEvent(new Event("deliver-clear")));
    await newer.fill("Own work after notification");
    await expect
      .poll(() => readStoredDrafts(other), { timeout: 3000 })
      .toContain("Own work after notification");
    await expect(
      other.getByRole("button", { name: "Restore local edits" }),
    ).toBeHidden();
  });

  test("a revert in another tab invalidates a local saved status", async ({
    page,
    context,
  }) => {
    const path = "/admin/submissions/form";
    await openWorkspaceForSignOut(page, "success", path);
    const intro = page.getByLabel("Introduction");
    await expect(
      page.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    const original = await intro.inputValue();
    const edit = "Text in the first tab";
    await intro.fill(edit);
    const saved = page.getByText("Saved locally", { exact: true });
    await expect(saved).toBeVisible();
    const other = await context.newPage();
    await openWorkspaceForSignOut(other, "success", path);
    await other.getByRole("button", { name: "Restore local edits" }).click();
    await expect(other.getByLabel("Introduction")).toHaveValue(edit);
    await other.getByLabel("Introduction").fill(original);
    await expect.poll(() => countDraftCopies(page)).toBe(0);
    await expect(saved).toBeHidden();
    await expect(
      page.getByText(/local copy was removed while you were editing/),
    ).toBeVisible();
    await expect(intro).toHaveValue(edit);
    await page.getByRole("button", { name: "Retry recovery" }).click();
    await expect(saved).toBeVisible();
    await page.reload();
    await page.getByRole("button", { name: "Restore local edits" }).click();
    await expect(intro).toHaveValue(edit);
  });

  for (const kind of [
    "resource",
    "resource before creating a new one",
    "form",
    "form without a channel",
    "form with a prior copy but no channel",
  ]) {
    test(`a rejected revision blocks further saves until reloading the server version for a ${kind}`, async ({
      page,
      browser,
      context,
    }) => {
      const resource = kind.startsWith("resource");
      const unavailable = kind.includes("channel");
      const prior = kind.includes("prior copy");
      const path = resource
        ? "/admin/resources?resource=resource-speaker-handbook"
        : "/admin/submissions/form";
      const field = (editor: Page) =>
        resource
          ? editor.locator("input[name=title]")
          : editor.getByLabel("Introduction");
      const save = (editor: Page) =>
        editor.getByRole("button", {
          name: resource ? "Save draft version" : "Save draft",
          exact: true,
        });
      await openWorkspaceForSignOut(page, "success", path);
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const original = await field(page).inputValue();
      if (prior) {
        await field(page).fill("Earlier browser work");
        await expect(
          page.getByText("Saved locally", { exact: true }),
        ).toBeVisible();
      }
      if (unavailable) {
        await page.addInitScript(() =>
          Object.defineProperty(window, "BroadcastChannel", {
            value: undefined,
          }),
        );
        await page.reload();
        if (prior)
          await page
            .getByRole("button", { name: "Restore local edits" })
            .click();
        await expect(
          page.getByRole("button", { name: "Retry recovery" }),
        ).toBeVisible();
      }
      await field(page).fill("Work in this editor");
      if (!unavailable)
        await expect(
          page.getByText("Saved locally", { exact: true }),
        ).toBeVisible();
      const other = await browser.newPage({
        baseURL: e2eOrigin,
        storageState: await context.storageState(),
      });
      try {
        await openWorkspaceForSignOut(other, "success", path);
        await field(other).fill("Saved in another browser");
        await save(other).click();
        await expect(
          other.getByText(
            resource
              ? "A new immutable draft version was saved."
              : "Draft form saved.",
            { exact: true },
          ),
        ).toBeVisible();
      } finally {
        await other.close();
      }
      const rejected = page.waitForResponse(
        (response) =>
          response.request().method() === "POST" &&
          response.url().includes(`${path.split("?")[0]}.data`),
      );
      await save(page).click();
      expect((await rejected).status()).toBe(409);
      const load = page.getByRole("button", { name: "Load server version" });
      await expect(load).toBeVisible();
      await expect(save(page)).toBeDisabled();
      await expect(field(page)).toHaveValue("Work in this editor");
      if (resource) {
        const refresh = page.waitForResponse(
          (response) =>
            response.request().method() === "GET" &&
            response.url().includes("admin/resources.data"),
        );
        await page
          .locator(
            'a[href="/admin/resources?resource=resource-speaker-handbook"]',
          )
          .click();
        await refresh;
        await expect(
          page.getByRole("link", { name: /Saved in another browser/ }),
        ).toBeVisible();
        await expect(field(page)).toHaveValue("Work in this editor");
        await expect(load).toBeVisible();
        await expect(save(page)).toBeDisabled();
        if (kind === "resource before creating a new one") {
          await page.getByRole("button", { name: "New resource" }).click();
          await expect(load).toBeHidden();
          await expect(
            page.getByText("Checking recovery…", { exact: true }),
          ).toBeHidden();
          await expect(field(page)).toHaveValue("");
          await field(page).fill("Brand new resource");
          await expect(
            page.getByText("Saved locally", { exact: true }),
          ).toBeVisible();
          const copies = await readStoredDrafts(page);
          expect(copies).toContain("Work in this editor");
          expect(copies).toContain("Brand new resource");
          return;
        }
      }
      if (!resource && !unavailable) {
        await field(page).fill(original);
        await expect(
          page.getByText("Newer version available", { exact: true }),
        ).toBeVisible();
        await expect(
          page.getByRole("button", { name: "Publish version", exact: true }),
        ).toBeDisabled();
      }
      await load.click();
      if (kind === "resource" || kind === "form") {
        const release = await holdDraftTransaction(page);
        try {
          const dialog = confirmDialog(page);
          const discard = dialog.locator("[data-pc-confirm='accept']");
          await discard.click();
          await expect(discard).toBeDisabled({ timeout: 1500 });
          await page.keyboard.press("Escape");
          await expect(dialog).toBeVisible();
          await expect(
            dialog.getByRole("button", { name: "Cancel" }),
          ).toBeDisabled();
        } finally {
          await release.evaluate((resume) => resume());
        }
      } else await acceptConfirm(page);
      await expect(field(page)).toHaveValue("Saved in another browser");
      await expect(save(page)).toBeEnabled();
      expect(await countDraftCopies(page)).toBe(0);
    });
  }

  for (const kind of [
    "form",
    "resource",
    "resource with a live update warning",
  ] as const) {
    test(`a committed ${kind} publication stays visible alongside a later draft conflict`, async ({
      page,
      context,
      browser,
    }) => {
      const form = kind === "form";
      const warning = kind === "resource with a live update warning";
      const path = form
        ? "/admin/submissions/form"
        : "/admin/resources?resource=resource-speaker-handbook";
      const saveName = form ? "Save draft" : "Save draft version";
      const saved = form
        ? "Draft form saved."
        : "A new immutable draft version was saved.";
      await openWorkspaceForSignOut(page, "success", path);
      if (!form) {
        await page
          .locator("input[name=title]")
          .fill("Resource version to publish");
        await page.getByRole("button", { name: saveName, exact: true }).click();
        await expect(page.getByText(saved, { exact: true })).toBeVisible();
      }
      const publish = page.getByRole("button", {
        name: form ? "Publish version" : "Publish current draft",
        exact: true,
      });
      await publish.click();
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let status = 0;
      const delayed = "Publication committed. Test-only live update warning.";
      await page.route(
        form ? "**/admin/submissions/form.data*" : "**/admin/resources.data*",
        async (route) => {
          if (route.request().method() !== "POST") return route.continue();
          const response = await route.fetch();
          status = response.status();
          await held;
          if (!warning) return route.fulfill({ response });
          // Only the follow-up delivery failure is simulated.
          const envelope = [
            { _1: 2 },
            "data",
            { _3: 4, _5: 6, _7: 8, _9: 10 },
            "ok",
            false,
            "committed",
            true,
            "intent",
            "publish",
            "message",
            delayed,
          ];
          await route.fulfill({
            response,
            status: 207,
            body: `${JSON.stringify(envelope)}\n`,
          });
        },
      );
      const other = await browser.newPage({
        baseURL: e2eOrigin,
        storageState: await context.storageState(),
      });
      try {
        await page
          .getByRole("dialog")
          .getByRole("button", {
            name: form ? "Confirm publication" : /^Publish version [0-9]+/,
          })
          .click();
        await expect.poll(() => status).toBe(200);
        await openWorkspaceForSignOut(other, "success", path);
        const field = form
          ? other.getByLabel("Introduction")
          : other.locator("input[name=title]");
        await field.fill("Newer draft after publication");
        await other
          .getByRole("button", { name: saveName, exact: true })
          .click();
        await expect(other.getByText(saved, { exact: true })).toBeVisible();
      } finally {
        release();
        await other.close();
      }
      await expect(
        page.getByRole("button", { name: "Load server version" }),
      ).toBeVisible();
      await expect(publish).toBeDisabled();
      const outcome = warning
        ? delayed
        : form
          ? "Published a new immutable form version."
          : "Resource version published and acknowledgement tasks synchronised.";
      await expect(
        page.getByRole("status").filter({ hasText: outcome }),
      ).toBeVisible({ timeout: 3000 });
      if (warning)
        await expect(
          page.getByText("Published · live update delayed", { exact: true }),
        ).toBeVisible();
    });
  }

  test("rejected form publication closes the confirmation and focuses the conflict", async ({
    page,
    context,
    browser,
  }) => {
    const path = "/admin/submissions/form";
    await openWorkspaceForSignOut(page, "success", path);
    const publish = page.getByRole("button", {
      name: "Publish version",
      exact: true,
    });
    await publish.click();
    const modal = page.getByRole("dialog", {
      name: "Publish this application form version?",
    });
    await expect(modal).toBeVisible();
    const other = await browser.newPage({
      baseURL: e2eOrigin,
      storageState: await context.storageState(),
    });
    try {
      await openWorkspaceForSignOut(other, "success", path);
      await other.getByLabel("Introduction").fill("Updated during publication");
      await other
        .getByRole("button", { name: "Save draft", exact: true })
        .click();
      await expect(
        other.getByText("Draft form saved.", { exact: true }),
      ).toBeVisible();
    } finally {
      await other.close();
    }
    const rejected = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        response.url().includes(`${path}.data`),
    );
    await modal.getByRole("button", { name: "Confirm publication" }).click();
    expect((await rejected).status()).toBe(409);
    await expect(modal).toBeHidden();
    await expect(publish).toBeDisabled();
    await expect(
      page.getByRole("alert").filter({ hasText: "Draft conflict" }),
    ).toBeFocused();
    await expect(
      page.getByRole("button", { name: "Load server version" }),
    ).toBeEnabled();
  });

  test("a restored form keeps its original revision after another editor renames it", async ({
    page,
    context,
    browser,
  }) => {
    const path = "/admin/submissions/form";
    await openWorkspaceForSignOut(page, "success", path);
    const intro = page.getByLabel("Introduction");
    const save = page.getByRole("button", { name: "Save draft", exact: true });
    const publish = page.getByRole("button", {
      name: "Publish version",
      exact: true,
    });
    const revision = page.locator(
      "form:has(input[name=draftRevision]) input[name=revision]",
    );
    await expect(
      page.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    const previous = await revision.inputValue();
    await intro.fill("Work in the older browser");
    await expect(
      page.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    const other = await browser.newPage({
      baseURL: e2eOrigin,
      storageState: await context.storageState(),
    });
    try {
      await openWorkspaceForSignOut(other, "success", path);
      await other.getByText("Form properties", { exact: true }).click();
      await other.getByLabel("Form name").fill("Renamed on the server");
      await other
        .getByRole("button", { name: "Save draft", exact: true })
        .click();
      await expect(
        other.getByText("Draft form saved.", { exact: true }),
      ).toBeVisible();
    } finally {
      await other.close();
    }
    await page.reload();
    const restore = page.getByRole("button", { name: "Restore local edits" });
    const discard = page.getByRole("button", { name: "Discard recovery copy" });
    await expect(restore).toBeEnabled();
    await intro.fill("Work based on the renamed form");
    let locked = false;
    await page.route(
      "**/admin/submissions/form.data*",
      async (route) => {
        const response = await route.fetch();
        locked = (await restore.isDisabled()) && (await discard.isDisabled());
        await route.fulfill({ response });
      },
      { times: 1 },
    );
    await save.click();
    await expect(
      page.getByText("Draft form saved.", { exact: true }),
    ).toBeVisible();
    expect(locked).toBe(true);
    await expect(restore).toBeEnabled();
    for (const local of [
      "Work in the older browser",
      "More edits after restore",
    ]) {
      await page.reload();
      await page.getByRole("button", { name: "Restore local edits" }).click();
      await expect(intro).toHaveValue(local);
      await expect(revision).toHaveValue(previous);
      await expect(save).toBeDisabled();
      await expect(publish).toBeDisabled();
      await expect(
        page.getByRole("button", { name: "Load server version" }),
      ).toBeVisible();
      if (local === "Work in the older browser") {
        await intro.fill("More edits after restore");
        await expect(
          page.getByText("Saved locally", { exact: true }),
        ).toBeVisible();
      }
    }
    await page.getByRole("button", { name: "Load server version" }).click();
    await acceptConfirm(page);
    await expect(
      page.getByRole("button", { name: "Load server version" }),
    ).toBeHidden();
    await page.getByText("Form properties", { exact: true }).click();
    await expect(page.getByLabel("Form name")).toHaveValue(
      "Renamed on the server",
    );
  });

  for (const missing of ["randomUUID", "getRandomValues"]) {
    test(`fresh draft storage reports unavailable ${missing} without an uncaught error`, async ({
      page,
    }) => {
      const errors: Error[] = [];
      page.on("pageerror", (error) => errors.push(error));
      await page.addInitScript((name) => {
        Object.defineProperty(crypto, name, {
          value: undefined,
          configurable: true,
        });
      }, missing);
      await openWorkspaceForSignOut(page, "success", "/admin/resources");
      await expect(
        page.getByText(
          missing === "randomUUID"
            ? /Secure browser identifiers are unavailable/
            : /Secure random values are required/,
        ),
      ).toBeVisible();
      expect(errors).toEqual([]);
      await page.evaluate(
        (name) => Reflect.deleteProperty(crypto, name),
        missing,
      );
      const retry = page.getByRole("button", { name: "Retry recovery" });
      await retry.click();
      await expect(retry).toBeHidden();
      await page
        .locator("input[name=title]")
        .fill("Recovered after enabling secure identifiers");
      await expect(
        page.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
    });
  }

  test("upgrading resource drafts keeps the original page revision and permits a matching save", async ({
    page,
  }) => {
    const path = "/admin/resources?resource=resource-speaker-handbook";
    await openWorkspaceForSignOut(page, "success", path);
    await expect(
      page.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    const title = page.locator("input[name=title]");
    await title.fill("Handbook from the previous editor");
    await expect(
      page.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    const [snapshot] = JSON.parse(await readStoredDrafts(page));
    // Recreate the previous database in this test's isolated browser.
    await openWorkspaceForSignOut(page, "success");
    await page.evaluate(
      (copy) =>
        new Promise<void>((resolve, reject) => {
          const name = "program-cue-draft-recovery";
          const remove = indexedDB.deleteDatabase(name);
          remove.onerror = () => reject(remove.error);
          remove.onsuccess = () => {
            const open = indexedDB.open(name, 2);
            open.onerror = () => reject(open.error);
            open.onupgradeneeded = () => {
              const store = open.result.createObjectStore("snapshots", {
                keyPath: "key",
              });
              store.createIndex("expiresAt", "expiresAt");
              store.createIndex("schemaVersion", "schemaVersion");
              store.add({
                ...copy,
                serverRevision: `${copy.serverRevision}:resource-version-handbook-1`,
              });
            };
            open.onsuccess = () => {
              open.result.close();
              resolve();
            };
          };
        }),
      snapshot,
    );
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    await page.addInitScript(() => {
      Object.defineProperty(crypto, "randomUUID", {
        value: undefined,
        configurable: true,
      });
    });
    await openWorkspaceForSignOut(page, "success", path);
    const restore = page.getByRole("button", { name: "Restore local edits" });
    await expect(restore).toBeVisible();
    expect(errors).toEqual([]);
    await restore.click();
    await expect(title).toHaveValue("Handbook from the previous editor");
    await expect(
      page.getByText(/Secure browser identifiers are unavailable/),
    ).toBeVisible();
    await page.evaluate(() => Reflect.deleteProperty(crypto, "randomUUID"));
    await page.getByRole("button", { name: "Retry recovery" }).click();
    await expect(
      page.getByRole("button", { name: "Retry recovery" }),
    ).toBeHidden();
    const save = page.getByRole("button", { name: "Save draft version" });
    await expect(save).toBeEnabled();
    await save.click();
    await expect(
      page.getByText("A new immutable draft version was saved."),
    ).toBeVisible();
    await expect.poll(() => countDraftCopies(page)).toBe(0);
    await page.reload();
    await expect(title).toHaveValue("Handbook from the previous editor");
  });

  for (const [kind, path, saveLabel] of [
    [
      "resource",
      "/admin/resources?resource=resource-speaker-handbook",
      "Save draft version",
    ],
    ["form", "/admin/submissions/form", "Save draft"],
    ["template", "/admin/communications", "Save as new draft version"],
  ] as const) {
    test(`a manual ${kind} save waits for browser recovery`, async ({
      page,
    }) => {
      await openWorkspaceForSignOut(page, "success", path);
      const field =
        kind === "resource"
          ? page.locator("input[name=title]")
          : kind === "form"
            ? page.getByLabel("Introduction")
            : page.getByRole("textbox", { name: "Subject", exact: true });
      const save = page.getByRole("button", { name: saveLabel, exact: true });
      await expect(field).toBeEditable();
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const edit = "Local value to restore before saving";
      await field.fill(edit);
      await expect(
        page.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      await page.reload();
      const restore = page.getByRole("button", { name: "Restore local edits" });
      await expect(restore).toBeEnabled();
      await expect(save).toBeEnabled();
      const posts: string[] = [];
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          request.url().includes(`${path.split("?")[0]}.data`)
        )
          posts.push(request.postData() ?? "");
      });
      await page.evaluate(delayNextRecoveryOpen);
      await restore.click();
      try {
        await expect(
          page.getByRole("button", { name: "Discard recovery copy" }),
        ).toBeDisabled();
        await expect(save).toBeDisabled({ timeout: 1500 });
        await save.evaluate((button: HTMLButtonElement) =>
          button.form?.requestSubmit(button),
        );
        expect(posts).toHaveLength(0);
      } finally {
        await page.evaluate(() =>
          window.dispatchEvent(new Event("resume-recovery")),
        );
      }
      await expect(field).toHaveValue(edit);
      await expect(save).toBeEnabled();
      await save.click();
      await expect.poll(() => posts.length).toBe(1);
      expect(
        Array.from(new URLSearchParams(posts[0]).values()).some((v) =>
          v.includes(edit),
        ),
      ).toBe(true);
      await expect.poll(() => countDraftCopies(page)).toBe(0);
    });
  }

  test("resource recovery choices pause during a save", async ({ page }) => {
    const path = "/admin/resources?resource=resource-speaker-handbook";
    await openWorkspaceForSignOut(page, "success", path);
    await expect(
      page.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    const title = page.locator("input[name=title]");
    await title.fill("Original browser copy");
    await expect(
      page.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    await page.reload();
    const restore = page.getByRole("button", { name: "Restore local edits" });
    const discard = page.getByRole("button", { name: "Discard recovery copy" });
    await expect(restore).toBeEnabled();
    await title.fill("Newer submitted version");
    let release!: () => void;
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    let pending = false;
    await page.route("**/admin/resources.data*", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      pending = true;
      await resume;
      await route.continue();
    });
    try {
      await page.getByRole("button", { name: "Save draft version" }).click();
      await expect.poll(() => pending).toBe(true);
      await expect(restore).toBeDisabled();
      await expect(discard).toBeDisabled();
    } finally {
      release();
    }
    await expect(
      page.getByText("A new immutable draft version was saved."),
    ).toBeVisible();
    await expect(restore).toBeEnabled();
    await restore.click();
    await expect(title).toHaveValue("Original browser copy");
    await expect(
      page.getByRole("button", { name: "Save draft version" }),
    ).toBeDisabled();
  });

  test("loading a server resource requires a separate choice for another tab's recovery copy", async ({
    page,
    context,
  }) => {
    const path = "/admin/resources?resource=resource-speaker-handbook";
    await openWorkspaceForSignOut(page, "success", path);
    const title = page.locator("input[name=title]");
    const load = page.getByRole("button", { name: "Load server version" });
    const restore = page.getByRole("button", { name: "Restore local edits" });
    const other = await context.newPage();
    await openWorkspaceForSignOut(other, "success", path);
    const remote = other.locator("input[name=title]");
    await expect(
      other.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await remote.fill("Committed from the second tab");
    await other.getByRole("button", { name: "Save draft version" }).click();
    await expect(
      other.getByText("A new immutable draft version was saved."),
    ).toBeVisible();
    await expect(
      other.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await remote.fill("Newer edits in the second tab");
    await expect(
      other.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    await title.fill("Work in the first tab");
    await expect(restore).toBeVisible();
    await page.locator(`a[href="${path}"]`).click();
    await expect(
      page.getByRole("link", { name: /Committed from the second tab/ }),
    ).toBeVisible();
    await expect(title).toHaveValue("Work in the first tab");
    await expect(load).toBeVisible();
    await expect(load).toBeDisabled();
    await other.close();
    expect(await readStoredDrafts(page)).toContain(
      "Newer edits in the second tab",
    );
    await restore.click();
    await expect(title).toHaveValue("Newer edits in the second tab");
    await expect(load).toBeHidden();
    await expect(
      page.getByRole("heading", { name: "Committed from the second tab" }),
    ).toBeVisible();
    const save = page.getByRole("button", { name: "Save draft version" });
    await expect(save).toBeEnabled();
    await save.click();
    await expect(
      page.getByText("A new immutable draft version was saved."),
    ).toBeVisible();
    await expect.poll(() => countDraftCopies(page)).toBe(0);
    await page.reload();
    await expect(title).toHaveValue("Newer edits in the second tab");
  });

  test("restoring an older resource after reselecting it retains the server conflict", async ({
    page,
    context,
    browser,
  }) => {
    const path = "/admin/resources?resource=resource-speaker-handbook";
    await openWorkspaceForSignOut(page, "success", path);
    const title = page.locator("input[name=title]");
    const load = page.getByRole("button", { name: "Load server version" });
    const save = page.getByRole("button", { name: "Save draft version" });
    const restore = page.getByRole("button", { name: "Restore local edits" });
    const other = await context.newPage();
    await openWorkspaceForSignOut(other, "success", path);
    await expect(
      other.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await other
      .locator("input[name=title]")
      .fill("Older work from the second tab");
    await expect(
      other.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    await other.close();
    await title.fill("Local work");
    await expect(restore).toBeVisible();
    const remote = await browser.newPage({
      baseURL: e2eOrigin,
      storageState: await context.storageState(),
    });
    try {
      await openWorkspaceForSignOut(remote, "success", path);
      await remote
        .locator("input[name=title]")
        .fill("Saved in a different browser");
      await remote.getByRole("button", { name: "Save draft version" }).click();
      await expect(
        remote.getByText("A new immutable draft version was saved."),
      ).toBeVisible();
    } finally {
      await remote.close();
    }
    await page.locator(`a[href="${path}"]`).click();
    await expect(load).toBeDisabled();
    await restore.click();
    await expect(title).toHaveValue("Older work from the second tab");
    await expect(save).toBeDisabled();
    await expect(load).toBeEnabled();
    await load.click();
    await acceptConfirm(page);
    await expect(title).toHaveValue("Saved in a different browser");
    await expect.poll(() => countDraftCopies(page)).toBe(0);
  });

  test("a resource saved in a second editor stays a conflict after reload", async ({
    page,
    browser,
    context,
  }) => {
    const path = "/admin/resources?resource=resource-speaker-handbook";
    await openWorkspaceForSignOut(page, "success", path);
    const title = page.locator("input[name=title]");
    const save = page.getByRole("button", { name: "Save draft version" });
    const local = page.getByText("Saved locally", { exact: true });
    await expect(
      page.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await title.fill("Submitted resource");
    await expect(local).toBeVisible();
    let release!: () => void;
    let commit!: () => void;
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    const committed = new Promise<void>((resolve) => {
      commit = resolve;
    });
    await page.route("**/admin/resources.data*", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch();
      commit();
      await resume;
      await route.fulfill({ response });
    });
    try {
      await save.click();
      await committed;
      const other = await browser.newPage({
        baseURL: e2eOrigin,
        storageState: await context.storageState(),
      });
      try {
        await openWorkspaceForSignOut(other, "success", path);
        const remote = other.locator("input[name=title]");
        await expect(remote).toHaveValue("Submitted resource");
        await remote.fill("A different revision");
        await other.getByRole("button", { name: "Save draft version" }).click();
        await expect(
          other.getByText("A new immutable draft version was saved."),
        ).toBeVisible();
      } finally {
        await other.close();
      }
    } finally {
      release();
    }
    await expect(
      page.getByRole("button", { name: "Load server version" }),
    ).toBeVisible();
    await expect(
      page.getByText("A new immutable draft version was saved.", {
        exact: true,
      }),
    ).toBeVisible({ timeout: 3000 });
    await expect(save).toBeDisabled();
    await expect(title).toHaveValue("Submitted resource");
    await expect(local).toBeVisible();
    await page.reload();
    await expect(title).toHaveValue("A different revision");
    const conflict = page.getByText("Draft conflict", { exact: true }).first();
    const restore = page.getByRole("button", { name: "Restore local edits" });
    await expect(conflict).toBeVisible();
    await restore.click();
    await expect(title).toHaveValue("Submitted resource");
    await expect(save).toBeDisabled();
    await title.fill("Edited stale version");
    await expect(local).toBeVisible();
    await page.reload();
    await expect(conflict).toBeVisible();
    await restore.click();
    await expect(title).toHaveValue("Edited stale version");
    await expect(save).toBeDisabled();
    await page.getByRole("button", { name: "Load server version" }).click();
    await acceptConfirm(page);
    await expect(title).toHaveValue("A different revision");
    await expect(save).toBeEnabled();
  });

  test("a continued form save restarts an interrupted recovery check", async ({
    page,
  }) => {
    await openWorkspaceForSignOut(page, "success", "/admin/submissions/form");
    const intro = page.getByLabel("Introduction");
    const checking = page.getByText("Checking recovery…", { exact: true });
    await expect(checking).toBeHidden();
    await page.addInitScript(delayNextRecoveryOpen);
    await page.reload();
    await page.locator("body[data-hydrated=true]").waitFor();
    await expect(checking).toBeVisible();
    await intro.fill("Submitted before the first check");
    await page.route("**/admin/submissions/form.data*", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch();
      await intro.fill("Pending edit during the first check");
      await route.fulfill({ response });
    });
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    await expect(
      page.getByText("Draft form saved.", { exact: true }),
    ).toBeVisible();
    // The superseded open is still held. The replacement check must
    // complete independently, before the original storage timeout.
    await expect(checking).toBeHidden({ timeout: 3000 });
    await page.evaluate(() =>
      window.dispatchEvent(new Event("resume-recovery")),
    );
    await expect(intro).toHaveValue("Pending edit during the first check");
    await page.getByRole("button", { name: "Retry recovery" }).click();
    await expect(
      page.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    expect(await readStoredDrafts(page)).toContain(
      "Pending edit during the first check",
    );
  });

  test("cleanup retries stay available for each saved resource", async ({
    page,
  }) => {
    await openWorkspaceForSignOut(page, "success", "/admin/resources");
    await page.getByRole("button", { name: "New resource" }).click();
    const title = page.locator("input[name=title]");
    const save = page.getByRole("button", { name: "Save draft version" });
    const retry = page.getByRole("button", { name: "Retry recovery" });
    const warning = page.getByText(
      /previous browser copy could not be removed/,
    );
    const checking = page.getByText("Checking recovery…", { exact: true });
    const local = page.getByText("Saved locally", { exact: true });
    await expect(checking).toBeHidden();
    await title.fill("First saved resource");
    await page.getByLabel("Page content").fill("Resource content");
    await expect(local).toBeVisible();
    await save.click();
    await expect(page).toHaveURL(/[?&]created=1(?:&|$)/);
    await expect(checking).toBeHidden();
    await expect.poll(() => countDraftCopies(page)).toBe(0);
    for (const text of [
      "First record with cleanup pending",
      "Second record with cleanup pending",
    ]) {
      await title.fill(text);
      await expect(local).toBeVisible();
      await failNextDraftDelete(page);
      await save.click();
      await expect(warning).toBeVisible();
      if (text.startsWith("First")) {
        await page.getByRole("link", { name: /Speaker handbook/ }).click();
        await expect(title).toHaveValue("Speaker handbook");
        await expect(checking).toBeHidden();
        await expect(warning).toBeHidden();
      }
    }
    expect(await countDraftCopies(page)).toBe(2);
    await retry.click();
    await expect(warning).toBeHidden();
    await expect.poll(() => countDraftCopies(page)).toBe(1);
    await page
      .getByRole("link", { name: /First record with cleanup pending/ })
      .click();
    await expect(warning).toBeVisible();
    await retry.click();
    await expect(warning).toBeHidden();
    await expect.poll(() => countDraftCopies(page)).toBe(0);
  });

  async function openReviewWithSecondAssignment(page: Page) {
    const context = page.context();
    // The showcase has one unfinished review. Assign a session so
    // that the queue can advance after the first submission.
    const assigned = await page.request.post("/admin/review.data", {
      headers: { origin: e2eOrigin },
      form: {
        intent: "assign",
        roundId: "demo-evaluation-round",
        targetType: "session",
        targetId: "demo-session-1",
        assignmentTarget: "person:person-demo-evaluator",
      },
    });
    expect(assigned.status()).toBe(200);
    expect(await assigned.text()).toContain("1 evaluator assignment created");
    await context.addCookies([
      {
        url: e2eOrigin,
        name: "program_cue_demo_identity",
        value: "evaluator",
      },
    ]);
    await openWorkspaceForSignOut(page, "success", "/review/workbench");
  }

  for (const action of [
    "queue link",
    "Back",
    "Submit review",
    "Submit and open next",
  ]) {
    test(`a queued review destination expires after leaving by ${action}`, async ({
      page,
    }) => {
      await openReviewWithSecondAssignment(page);
      const submit =
        action === "Submit review" || action === "Submit and open next";
      if (submit) await completeReviewScores(page);
      const current = page.locator('.review-queue-list a[aria-current="page"]');
      const original = await current.getAttribute("href");
      const next = await page
        .locator(
          '.review-queue-list a:not([aria-current]):not([data-status="submitted"])',
        )
        .getAttribute("href");
      const queued = page.locator(
        '.review-queue-list a[data-status="submitted"]',
      );
      const blocked = await queued.getAttribute("href");
      const notes = page.getByLabel("Private notes");
      await waitForReviewRecovery(page);
      await notes.fill("Do not lose this private copy");
      await page.getByRole("button", { name: "Cannot review" }).click();
      await expect
        .poll(() => readStoredDrafts(page))
        .toContain("Do not lose this private copy");
      await page.reload();
      const restore = page.getByRole("button", { name: "Restore local edits" });
      await expect(restore).toBeEnabled();
      // Put the second open assignment immediately behind this one in
      // the same document's history, with the original copy unresolved.
      const link = (href: string) =>
        page.locator(`.review-queue-list a[href="${href}"]`);
      await link(next!).click();
      await expect(current).toHaveAttribute("href", next!);
      await link(original!).click();
      await expect(restore).toBeEnabled();
      const unexpected: string[] = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname !== "/review/workbench.data") return;
        if (
          (request.method() === "POST" && !submit) ||
          url.searchParams.get("assignment") ===
            new URL(blocked!, e2eOrigin).searchParams.get("assignment")
        )
          unexpected.push(request.method());
      });
      await page.clock.install();
      await page.clock.pauseAt(new Date(Date.now() + 2 * 24 * 60 * 60 * 1000));
      if (action === "Back")
        await notes.fill("Unsaved work for the original assignment");
      await page.evaluate(delayNextRecoveryOpen);
      await restore.click();
      await expect(
        page.getByRole("button", { name: "Discard recovery copy" }),
      ).toBeDisabled();
      await queued.click();
      await page.evaluate(() =>
        window.dispatchEvent(new Event("resume-recovery")),
      );
      await expect(page.getByText(/Review autosave is paused/)).toBeVisible();
      await page.clock.resume();
      if (submit) {
        const destination = action === "Submit review" ? original : next;
        await expect(
          page.getByRole("radio", { name: /No conflict/ }),
        ).toBeChecked();
        await page.getByRole("button", { name: action, exact: true }).click();
        await page
          .getByRole("dialog")
          .getByRole("button", { name: action, exact: true })
          .click();
        await expect(
          page
            .getByRole("status")
            .filter({ hasText: "Review submitted with a weighted score" }),
        ).toBeVisible();
        await expect(link(original!)).toHaveAttribute(
          "data-status",
          "submitted",
        );
        await expect(page).toHaveURL(destination!, { timeout: 3000 });
        expect(unexpected).toEqual([]);
        return;
      }
      if (action === "Back") await page.goBack();
      else await link(next!).click();
      await expect(current).toHaveAttribute("href", next!);
      await waitForReviewRecovery(page);
      await expect(
        page.getByRole("button", { name: "Save draft", exact: true }),
      ).toBeEnabled();
      await expect(notes).not.toHaveValue(
        "Unsaved work for the original assignment",
      );
      await expect(page).toHaveURL(next!);
      expect(unexpected).toEqual([]);
    });
  }

  async function openChairReviews(page: Page) {
    const context = page.context();
    for (const targetId of ["demo-session-1", "demo-session-2"]) {
      const assigned = await page.request.post("/admin/review.data", {
        headers: { origin: e2eOrigin },
        form: {
          intent: "assign",
          roundId: "demo-evaluation-round",
          targetType: "session",
          targetId,
          assignmentTarget: "person:person-demo-chair",
        },
      });
      expect(assigned.status()).toBe(200);
      expect(await assigned.text()).toContain("1 evaluator assignment created");
    }
    await context.addCookies([
      {
        url: e2eOrigin,
        name: "program_cue_demo_identity",
        value: "committee_chair",
      },
    ]);
    await openWorkspaceForSignOut(page, "success", "/review/workbench");
  }

  async function postReviewDiscussion(page: Page) {
    await page.getByLabel("Add to discussion").fill("Committee follow-up");
    const refreshed = page.waitForResponse(
      (r) =>
        r.request().method() === "GET" &&
        r.url().includes("review/workbench.data"),
    );
    await page.getByRole("button", { name: "Add message" }).click();
    expect((await refreshed).status()).toBe(200);
    await expect(page.getByRole("button", { name: "Adding…" })).toBeHidden();
  }

  for (const action of ["submit", "submit with default selection", "return"]) {
    test(`cross-tab ${action} retires review conflict controls but keeps the in-memory export`, async ({
      page,
      context,
    }) => {
      if (action !== "return") await openChairReviews(page);
      else await openReviewWithSecondAssignment(page);
      await completeReviewScores(page);
      const current = await page
        .locator('.review-queue-list a[aria-current="page"]')
        .getAttribute("href");
      if (!current) throw new Error("Missing current assignment");
      const stale = await context.newPage();
      const implicit = action === "submit with default selection";
      await openWorkspaceForSignOut(
        stale,
        "success",
        implicit ? "/review/workbench" : current,
      );
      const assignmentId = await stale
        .locator("#review-score-form input[name=assignmentId]")
        .inputValue();
      await waitForReviewRecovery(stale);
      await page.getByLabel("Private notes").fill("Updated on the server");
      await expect(page.locator(".review-save-state")).toHaveText("Saved");
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      const text = "Unsaved notes in the older tab";
      await stale.getByLabel("Private notes").fill(text);
      const load = stale.getByRole("button", { name: "Load server version" });
      await expect(load).toBeVisible({ timeout: 7500 });
      await expect.poll(() => readStoredDrafts(stale)).toContain(text);
      if (action !== "return") {
        await load.click();
        await expect(confirmDialog(stale)).toBeVisible();
        await page
          .getByRole("button", { name: "Submit review", exact: true })
          .click();
        await page
          .getByRole("dialog")
          .getByRole("button", { name: "Submit review", exact: true })
          .click();
      } else {
        await page.getByRole("button", { name: "Cannot review" }).click();
        const dialog = page.getByRole("dialog", {
          name: "Cannot review this assignment",
        });
        await dialog.getByLabel("Reason").selectOption("unavailable");
        await dialog
          .getByRole("button", { name: "Return without review" })
          .click();
      }
      const closed = stale.getByRole("alert").filter({
        hasText: /Review closed in another tab|Unsaved review edits for/,
      });
      await expect(
        stale.getByText("Review closed in another tab", { exact: true }),
      ).toBeVisible();
      await expect(confirmDialog(stale)).toBeHidden({ timeout: 2000 });
      await expect(
        stale.getByText("Draft conflict", { exact: true }),
      ).toHaveCount(0);
      await expect(load).toHaveCount(0);
      await expect.poll(() => countDraftCopies(stale)).toBe(0);
      if (action !== "return") {
        await postReviewDiscussion(stale);
        const notes = stale.getByLabel("Private notes");
        if (implicit) {
          await expect(notes).toBeEditable();
          await expect(notes).toHaveValue("");
        } else {
          await expect(notes).toHaveValue("Updated on the server");
          await expect(notes).toBeDisabled();
        }
        await expect(
          closed.getByRole("button", { name: "Export local edits" }),
        ).toBeVisible();
      }
      const download = stale.waitForEvent("download");
      await closed.getByRole("button", { name: "Export local edits" }).click();
      const file = await download;
      expect(file.suggestedFilename()).toBe(
        `${assignmentId}-review-recovery.json`,
      );
      const contents = JSON.parse(await readFile(await file.path(), "utf8"));
      expect(contents.privateNotes).toBe(text);
      if (action !== "return") {
        await stale
          .locator(".review-queue-list a:not([aria-current])")
          .first()
          .click();
        await expect(closed).toBeHidden();
        await expect(stale.getByLabel("Private notes")).toBeEditable({
          editable: !implicit,
        });
      }
      await stale.close();
    });
  }

  async function completeReviewScores(page: Page) {
    const form = page.locator("#review-score-form");
    await form.getByRole("radio", { name: /No conflict/ }).check();
    for (const group of await form.locator("[data-review-scale]").all()) {
      await group.getByRole("radio", { name: "4", exact: true }).check();
    }
    await form
      .getByRole("radiogroup", { name: "Recommendation" })
      .getByRole("radio", { name: "Accept" })
      .check();
    await form
      .getByRole("radiogroup", { name: "Confidence" })
      .getByRole("radio", { name: "4", exact: true })
      .check();
    await expect(page.locator(".review-save-state")).toHaveText("Saved");
    await expect.poll(() => countDraftCopies(page)).toBe(0);
  }

  test("Back closes a submission confirmation before showing a different review", async ({
    page,
  }) => {
    await openReviewWithSecondAssignment(page);
    await completeReviewScores(page);
    const current = page.locator('.review-queue-list a[aria-current="page"]');
    const original = await current.getAttribute("href");
    if (!original) throw new Error("Missing current assignment");
    await openWorkspaceForSignOut(page, "success", original);
    const next = page
      .locator(
        '.review-queue-list a:not([aria-current]):not([data-status="submitted"])',
      )
      .first();
    const destination = await next.getAttribute("href");
    if (!destination) throw new Error("Missing next assignment");
    await next.click();
    await expect(current).toHaveAttribute("href", destination);
    await completeReviewScores(page);
    const submit = page.getByRole("button", {
      name: "Submit review",
      exact: true,
    });
    await submit.click();
    const dialog = page.getByRole("dialog", { name: "Submit this review?" });
    await expect(dialog).toBeVisible();
    await page.goBack();
    await expect(current).toHaveAttribute("href", original);
    await expect(dialog).toBeHidden({ timeout: 2500 });
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Continue editing" }).click();
    await expect(submit).toBeFocused();
    await expect(current).not.toHaveAttribute("data-status", "submitted");
  });

  test("a fresh assignment after a remote demo reset ignores the previous closure", async ({
    page,
    context,
    request,
  }) => {
    await context.addCookies([
      { url: e2eOrigin, name: "program_cue_demo_identity", value: "evaluator" },
    ]);
    await openWorkspaceForSignOut(page, "success", "/review/workbench");
    const current = page.locator('.review-queue-list a[aria-current="page"]');
    const original = await current.getAttribute("href");
    if (!original) throw new Error("Missing current assignment");
    await completeReviewScores(page);
    await page
      .getByRole("button", { name: "Submit review", exact: true })
      .click();
    await page
      .getByRole("dialog")
      .getByRole("button", { name: "Submit review", exact: true })
      .click();
    await expect(current).toHaveAttribute("data-status", "submitted");
    await resetDemoEvent(request);
    await openWorkspaceForSignOut(page, "success", original);
    await expect(current).toHaveAttribute("href", original);
    await waitForReviewRecovery(page);
    const notes = page.getByLabel("Private notes");
    await expect(notes).toBeEditable({ timeout: 3000 });
    await notes.fill("New evaluation after demo reset");
    await expect(page.locator(".review-save-state")).toHaveText("Saved", {
      timeout: 7500,
    });
    await page.reload();
    await expect(notes).toHaveValue("New evaluation after demo reset");
  });

  test("a queued assignment after an ordinary review save cannot interrupt sign-out", async ({
    page,
  }) => {
    await openReviewWithSecondAssignment(page);
    const next = page.locator(
      '.review-queue-list a:not([aria-current]):not([data-status="submitted"])',
    );
    const pending = await next.getAttribute("href");
    if (!pending) throw new Error("Missing next review");
    let finishSave!: () => void;
    let finishExit!: () => void;
    const heldSave = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    const heldExit = new Promise<void>((resolve) => {
      finishExit = resolve;
    });
    let saving = false;
    let signingOut = false;
    let responseSent = false;
    const selections: string[] = [];
    await page.route("**/review/workbench.data*", async (route) => {
      const req = route.request();
      if (req.method() === "POST") {
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        saving = true;
        await heldSave;
        await route.fulfill({ response });
        responseSent = true;
        return;
      }
      if (new URL(req.url()).searchParams.get("assignment"))
        selections.push(req.url());
      return route.continue();
    });
    await page.route("**/sign-out.data*", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      signingOut = true;
      await heldExit;
      return route.continue();
    });
    try {
      await page.getByLabel("Private notes").fill("Save before leaving");
      await expect.poll(() => saving).toBe(true);
      await next.click();
      await page.getByRole("button", { name: "Sign out" }).click();
      await expect.poll(() => signingOut).toBe(true);
      finishSave();
      await expect.poll(() => responseSent).toBe(true);
      await next.click();
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
    } finally {
      finishSave();
      finishExit();
    }
    await expect(page).toHaveURL(/\/demo$/);
    expect(selections).toEqual([]);
  });

  async function returnWithWarning(route: Route, delayed: string) {
    const response = await route.fetch();
    expect(response.status()).toBe(200);
    const id = new URLSearchParams(route.request().postData() ?? "").get(
      "assignmentId",
    );
    expect(id).toBeTruthy();
    // The assignment was returned. Simulate only the delayed notification.
    const envelope = [
      { _1: 2 },
      "data",
      { _3: 4, _5: 6, _7: 8, _9: 10 },
      "ok",
      false,
      "committed",
      true,
      "clearedAssignmentId",
      id,
      "message",
      delayed,
    ];
    return route.fulfill({
      response,
      status: 207,
      body: `${JSON.stringify(envelope)}\n`,
    });
  }

  for (const mode of [
    "submit",
    "abstain",
    "conflict",
    "abstain and revisit",
    "conflict and revisit",
    "sign out",
    "switch event",
    "switch event after retry",
    "switch event superseded before retry",
    "switch event superseded by Back before retry",
    "switch event superseded by workbench link before retry",
    "return to demo",
    "return to demo after retry",
    "select after Back",
    "select after Back during retry",
    "Back after selection",
  ]) {
    const intent = mode.startsWith("abstain")
      ? "abstain"
      : mode.startsWith("conflict")
        ? "conflict"
        : "submit";
    const revisit = mode.endsWith("and revisit");
    const delayed = "Assignment returned. Test-only live update warning.";
    const switchEvent = mode.startsWith("switch event");
    const returnToDemo = mode.startsWith("return to demo");
    const retryCleanup = mode.endsWith("retry");
    test(`Navigation during a pending review (${mode}) closes the original copy and refreshes the queue`, async ({
      page,
    }) => {
      await openReviewWithSecondAssignment(page);
      const current = page.locator('.review-queue-list a[aria-current="page"]');
      const original = await current.getAttribute("href");
      const next = page.locator(
        '.review-queue-list a:not([aria-current]):not([data-status="submitted"])',
      );
      const destination = await next.getAttribute("href");
      const third = page
        .locator('.review-queue-list a[data-status="submitted"]')
        .first();
      const lastChoice = await third.getAttribute("href");
      if (!original || !destination)
        throw new Error("Missing assignments in reviewer queue");
      const source = page.locator(`.review-queue-list a[href="${original}"]`);
      if (revisit) {
        // The default assignment can also have its own history entry.
        await current.click();
        await expect(page).toHaveURL(original);
        await page.goBack();
        await expect(page).toHaveURL(/\/review\/workbench$/);
        await expect(current).toHaveAttribute("href", original);
      } else {
        await next.click();
        await expect(current).toHaveAttribute("href", destination);
        await source.click();
        await expect(current).toHaveAttribute("href", original);
      }
      await waitForReviewRecovery(page);
      if (intent === "submit") await completeReviewScores(page);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let sending = false;
      const retrySubmission = mode === "select after Back during retry";
      let reject = retrySubmission;
      await page.route("**/review/workbench.data*", async (route) => {
        if (route.request().method() === "POST") {
          if (reject) {
            reject = false;
            const body = new URLSearchParams(route.request().postData() ?? "");
            body.set("confidence", "invalid");
            const response = await route.fetch({ postData: body.toString() });
            expect(response.status()).toBe(422);
            return route.fulfill({ response });
          }
          sending = true;
          await held;
          if (revisit && intent === "conflict")
            return returnWithWarning(route, delayed);
        }
        await route.continue();
      });
      const note = "Private copy for the original assignment";
      try {
        await page.getByLabel("Private notes").fill(note);
        if (intent === "submit") {
          const submit = async () => {
            await page
              .getByRole("button", { name: "Submit review", exact: true })
              .click();
            await page
              .getByRole("dialog")
              .getByRole("button", { name: "Submit review", exact: true })
              .click();
          };
          if (retrySubmission) {
            await submit();
            await expect(page.locator(".review-save-state")).toHaveText(
              "Save failed",
            );
          }
          await submit();
        } else if (intent === "conflict") {
          await page.getByRole("radio", { name: /I have a conflict/ }).check();
          await page
            .getByRole("button", { name: "Declare conflict and return" })
            .click();
          const dialog = page.getByRole("dialog", {
            name: "Declare a conflict",
          });
          await expect.poll(() => readStoredDrafts(page)).toContain(note);
          await dialog.getByLabel("Reason").fill("I know one of the speakers.");
          await dialog
            .getByRole("button", { name: "Declare and recuse" })
            .click();
        } else {
          await page.getByRole("button", { name: "Cannot review" }).click();
          const dialog = page.getByRole("dialog", {
            name: "Cannot review this assignment",
          });
          await expect.poll(() => readStoredDrafts(page)).toContain(note);
          await dialog.getByLabel("Reason").selectOption("unavailable");
          await dialog
            .getByRole("button", { name: "Return without review" })
            .click();
        }
        await expect.poll(() => sending).toBe(true);
        await expect.poll(() => readStoredDrafts(page)).toContain(note);
        if (mode === "sign out") {
          await page.getByRole("button", { name: "Sign out" }).click();
          await expect(page).toHaveURL(/\/demo$/);
          expect(
            (await page.context().cookies()).some(
              (cookie) => cookie.name === "program_cue_demo_identity",
            ),
          ).toBe(false);
          await expect.poll(() => countDraftCopies(page)).toBe(0);
          return;
        }
        if (switchEvent || returnToDemo) {
          if (retryCleanup) await failNextDraftDelete(page);
          if (returnToDemo)
            await page
              .getByRole("button", { name: "Return to organizer demo" })
              .click();
          else await page.getByRole("link", { name: "Switch event" }).click();
          await expect(page).toHaveURL(/\/review\/workbench/);
        } else {
          if (mode === "Back after selection") await third.click();
          if (revisit) await page.goForward();
          else await page.goBack();
          await page.evaluate(
            () =>
              new Promise<void>((resolve) =>
                requestAnimationFrame(() =>
                  requestAnimationFrame(() => resolve()),
                ),
              ),
          );
          if (mode.startsWith("select after Back")) await third.click();
        }
      } finally {
        release();
      }
      if (switchEvent || returnToDemo) {
        if (retryCleanup) {
          const retry = page.getByRole("button", {
            name: "Retry review cleanup",
          });
          await expect(retry).toBeVisible();
          await expect(page).toHaveURL(/\/review\/workbench/);
          expect(await countDraftCopies(page)).toBe(1);
          if (
            mode === "switch event superseded by Back before retry" ||
            mode === "switch event superseded by workbench link before retry"
          ) {
            if (mode === "switch event superseded by Back before retry")
              await page.goBack();
            else
              await page
                .getByRole("link", { name: "Program Cue review workbench" })
                .click();
            await expect(current).toHaveAttribute("href", destination);
            await retry.click();
            await expect(retry).toBeHidden();
            await expect.poll(() => countDraftCopies(page)).toBe(0);
            await expect(current).toHaveAttribute("href", destination);
            return;
          }
          if (mode === "switch event superseded before retry") {
            await third.click();
            await expect(current).toHaveAttribute("href", lastChoice!);
            await retry.click();
            await expect(retry).toBeHidden();
            await expect.poll(() => countDraftCopies(page)).toBe(0);
            await expect(current).toHaveAttribute("href", lastChoice!);
            return;
          }
          await retry.click();
        }
        await expect(page).toHaveURL(
          returnToDemo ? /\/admin\/command/ : /\/events\/select/,
        );
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        return;
      }
      await expect(current).toHaveAttribute(
        "href",
        mode.startsWith("select after Back") ? lastChoice! : destination,
      );
      if (revisit) {
        await expect(page).toHaveURL(/\/review\/workbench$/);
        await expect(
          page.getByRole("status").filter({
            hasText:
              intent === "conflict"
                ? delayed
                : "Assignment returned without a review.",
          }),
        ).toBeVisible({ timeout: 3000 });
      }
      if (intent === "submit")
        await expect(source).toHaveAttribute("data-status", "submitted");
      else await expect(source).toHaveCount(0);
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      if (!mode.startsWith("select after Back"))
        await expect(page.getByLabel("Private notes")).toBeEditable();
      await expect(page.getByLabel("Private notes")).not.toHaveValue(note);
    });
  }

  for (const mode of [
    "exit after response",
    "queue before cleanup",
    "sign out before cleanup",
  ]) {
    test(`review closure waits for the current navigation choice (${mode})`, async ({
      page,
    }) => {
      await openReviewWithSecondAssignment(page);
      await completeReviewScores(page);
      const next = page.locator(
        '.review-queue-list a:not([aria-current]):not([data-status="submitted"])',
      );
      const destination = await next.getAttribute("href");
      if (!destination) throw new Error("Missing next review");
      let release!: () => void;
      const responseHeld = new Promise<void>((resolve) => {
        release = resolve;
      });
      let confirmed = false;
      let finishRead!: () => void;
      let reading = false;
      const readHeld = new Promise<void>((resolve) => {
        finishRead = resolve;
      });
      await page.route("**/review/workbench.data*", async (route) => {
        if (route.request().method() === "POST") {
          const response = await route.fetch();
          expect(response.status()).toBe(200);
          confirmed = true;
          await responseHeld;
          return route.fulfill({ response });
        }
        if (
          mode === "queue before cleanup" &&
          new URL(route.request().url()).searchParams.get("assignment") ===
            new URL(destination, e2eOrigin).searchParams.get("assignment")
        ) {
          reading = true;
          await readHeld;
        }
        return route.continue();
      });
      const value = "Private notes during review closure";
      const leave = page.getByRole("link", { name: "Switch event" });
      try {
        await page.getByLabel("Private notes").fill(value);
        await page
          .getByRole("button", { name: "Submit review", exact: true })
          .click();
        await page
          .getByRole("dialog")
          .getByRole("button", { name: "Submit review", exact: true })
          .click();
        await expect.poll(() => confirmed).toBe(true);
        await expect.poll(() => readStoredDrafts(page)).toContain(value);
        if (mode !== "exit after response") await leave.click();
        if (mode === "sign out before cleanup") {
          await page.evaluate(delayNextRecoveryOpen);
          await page.getByRole("button", { name: "Sign out" }).click();
          release();
          await expect
            .poll(() => countDraftCopies(page), { timeout: 1800 })
            .toBe(0);
          await expect(page).toHaveURL(/\/review\/workbench/);
          await page.evaluate(() =>
            window.dispatchEvent(new Event("resume-recovery")),
          );
          await expect(page).toHaveURL(/\/demo$/);
          return;
        }
        const unlock = await holdDraftTransaction(page);
        try {
          release();
          await expect(
            page.getByText("This review is submitted and locked."),
          ).toBeVisible({ timeout: 2000 });
          if (mode === "exit after response") {
            await leave.click();
            await expect(page).toHaveURL(/\/review\/workbench/, {
              timeout: 500,
            });
          } else {
            await next.click();
            await expect.poll(() => reading, { timeout: 1500 }).toBe(true);
          }
        } finally {
          await unlock.evaluate((resume) => resume());
        }
        await expect.poll(() => countDraftCopies(page)).toBe(0);
      } finally {
        release();
        finishRead();
      }
      if (mode === "exit after response") {
        await expect(page).toHaveURL(/\/events\/select/);
      } else {
        await expect(
          page.locator('.review-queue-list a[aria-current="page"]'),
        ).toHaveAttribute("href", destination);
      }
    });
  }

  for (const copy of ["current", "deployed"]) {
    test(`reopening after submission in another browser retires only the prior review cycle (${copy})`, async ({
      page,
      context,
      browser,
    }) => {
      await openReviewWithSecondAssignment(page);
      await completeReviewScores(page);
      const assignmentId = await page
        .locator("#review-score-form input[name=assignmentId]")
        .inputValue();
      const path = `/review/workbench?assignment=${assignmentId}`;
      const notes = page.getByLabel("Private notes");
      const pause = page.getByRole("button", { name: "Cannot review" });
      const stale = await context.newPage();
      await openWorkspaceForSignOut(stale, "success", path);
      await waitForReviewRecovery(stale);
      const old = "Private copy before the review was submitted";
      await notes.fill(old);
      await pause.click();
      await expect.poll(() => readStoredDrafts(page)).toContain(old);
      if (copy === "deployed") await writeDeployedReviewKey(page, false);
      await page.goto("about:blank");
      const remote = await browser.newPage({
        baseURL: e2eOrigin,
        storageState: await context.storageState(),
      });
      try {
        await openWorkspaceForSignOut(remote, "success", path);
        await remote
          .getByRole("button", { name: "Submit review", exact: true })
          .click();
        await remote
          .getByRole("dialog")
          .getByRole("button", { name: "Submit review", exact: true })
          .click();
        await expect(
          remote.getByText("This review is submitted and locked."),
        ).toBeVisible();
      } finally {
        await remote.close();
      }
      await reopenReview(browser, assignmentId);
      await openWorkspaceForSignOut(page, "success", path);
      await expect
        .poll(() => countDraftCopies(page), { timeout: 3000 })
        .toBe(0);
      const restore = page.getByRole("button", { name: "Restore local edits" });
      await expect(
        stale.getByText("Review closed in another tab", { exact: true }),
      ).toBeVisible({ timeout: 3000 });
      await stale.close();
      await expect(restore).toBeHidden();
      await expect(
        page.getByRole("radio", { name: /No conflict/ }),
      ).not.toBeChecked();
      await expect(notes).toHaveValue("");
      const current = "Work started after reopening";
      await notes.fill(current);
      await pause.click();
      await expect.poll(() => readStoredDrafts(page)).toContain(current);
      await page.reload();
      await restore.click();
      await expect(notes).toHaveValue(current);
      await expect(
        page.getByRole("radio", { name: /No conflict/ }),
      ).not.toBeChecked();
    });
  }

  for (const reopen of [true, false]) {
    test(`reselecting a remotely submitted review shows the ${reopen ? "reopened" : "locked"} server answers and allows navigation`, async ({
      page,
      context,
      browser,
    }) => {
      await openReviewWithSecondAssignment(page);
      await completeReviewScores(page);
      const current = page.locator('.review-queue-list a[aria-current="page"]');
      const original = await current.getAttribute("href");
      if (!original) throw new Error("Missing current assignment");
      const submitted = "Submitted assessment from the other tab";
      await page.getByLabel("Private notes").fill(submitted);
      await expect(page.locator(".review-save-state")).toHaveText("Saved");
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      const stale = await context.newPage();
      await openWorkspaceForSignOut(stale, "success", original);
      const notes = stale.getByLabel("Private notes");
      await expect(notes).toHaveValue(submitted);
      await waitForReviewRecovery(stale);
      await page
        .getByRole("button", { name: "Submit review", exact: true })
        .click();
      const confirm = page
        .getByRole("dialog")
        .getByRole("button", { name: "Submit review", exact: true });
      await expect(confirm).toBeEnabled();
      await stale.clock.install();
      await stale.clock.pauseAt(new Date(Date.now() + 2000));
      await notes.fill("Unsubmitted assessment in this tab");
      await confirm.click();
      await expect(
        stale.getByText("Review closed in another tab", { exact: true }),
      ).toBeVisible();
      await stale.clock.resume();
      const selected = stale.locator(
        '.review-queue-list a[aria-current="page"]',
      );
      if (reopen)
        await reopenReview(
          browser,
          await stale
            .locator("#review-score-form input[name=assignmentId]")
            .inputValue(),
        );
      await selected.click();
      if (reopen) {
        await expect(notes).toBeEditable();
      } else {
        await expect(
          stale.getByText("This review is submitted and locked."),
        ).toBeVisible();
        await expect(notes).toBeDisabled();
      }
      await expect(notes).toHaveValue(submitted);
      await expect(
        stale.locator(".review-note-private .review-note-count"),
      ).toContainText(`${submitted.length} /`);
      if (reopen) {
        await notes.fill("New notes after reopening");
        await expect(stale.locator(".review-save-state")).toHaveText("Saved", {
          timeout: 7500,
        });
        await stale.reload();
        await expect(notes).toHaveValue("New notes after reopening");
      }
      const next = stale.locator(
        '.review-queue-list a:not([aria-current]):not([data-status="submitted"])',
      );
      const destination = await next.getAttribute("href");
      await next.click();
      await expect(selected).toHaveAttribute("href", destination!);
      await expect(notes).toBeEditable();
      await stale.close();
    });
  }

  async function submitWithWarning(route: Route, response: APIResponse) {
    // Keep the real submission, revision and destination. Simulate
    // only a downstream queue failure in the single-fetch reply.
    const stream = new Response(new Uint8Array(await response.body())).body!;
    const decoded = await UNSAFE_decodeViaTurboStream(stream, globalThis);
    await decoded.done;
    const { data } = decoded.value as {
      data: {
        revision: number;
        submittedAssignmentId: string;
        nextAssignmentId: string | null;
      };
    };
    const body = `${JSON.stringify([{ _1: 2 }, "data", { _3: 4, _5: 6, _7: 8, _9: 10, _11: 12, _13: 14 }, "ok", false, "committed", true, "message", "Simulated webhook queueing failure.", "revision", data.revision, "submittedAssignmentId", data.submittedAssignmentId, "nextAssignmentId", data.nextAssignmentId])}\n`;
    await route.fulfill({ response, status: 207, body });
  }

  for (const selection of ["explicit", "default"]) {
    test(`a discussion refresh preserves a pending review submission for the ${selection} selection`, async ({
      page,
    }) => {
      await openChairReviews(page);
      const current = page.locator('.review-queue-list a[aria-current="page"]');
      const original = await current.getAttribute("href");
      if (!original) throw new Error("Missing assigned review");
      if (selection === "explicit") {
        await current.click();
        await expect(page).toHaveURL(original);
      }
      await completeReviewScores(page);
      const next = page
        .locator(
          '.review-queue-list a:not([aria-current]):not([data-status="submitted"])',
        )
        .first();
      const destination = await next.getAttribute("href");
      if (!destination) throw new Error("Missing next review");
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let committed = false;
      await page.route("**/review/workbench.data*", async (route) => {
        if (
          new URLSearchParams(route.request().postData() ?? "").get(
            "intent",
          ) !== "submit"
        )
          return route.continue();
        const response = await route.fetch();
        expect(response.status()).toBe(200);
        committed = true;
        await held;
        return submitWithWarning(route, response);
      });
      const name =
        selection === "explicit" ? "Submit and open next" : "Submit review";
      try {
        await page.getByLabel("Private notes").fill("Chair's final assessment");
        await page.getByRole("button", { name, exact: true }).click();
        await page
          .getByRole("dialog")
          .getByRole("button", { name, exact: true })
          .click();
        await expect.poll(() => committed).toBe(true);
        await expect.poll(() => countDraftCopies(page)).toBe(1);
        if (selection === "default") await next.click();
        await postReviewDiscussion(page);
      } finally {
        release();
      }
      await expect(page).toHaveURL(destination, { timeout: 3500 });
      await expect(current).toHaveAttribute("href", destination);
      await expect(
        page
          .getByRole("status")
          .filter({ hasText: "Simulated webhook queueing failure." }),
      ).toBeVisible({ timeout: 3000 });
      await expect.poll(() => countDraftCopies(page)).toBe(0);
    });
  }

  for (const mode of [
    "stay",
    "stay with warning",
    "open next",
    "open next with warning",
    "select another",
    "rejected",
    "reopen after failed cleanup",
  ]) {
    test(`submitting from the review queue retires only a confirmed draft (${mode})`, async ({
      page,
      context,
      browser,
    }) => {
      await openReviewWithSecondAssignment(page);
      const form = page.locator("#review-score-form");
      const assignment = form.locator("input[name=assignmentId]");
      const assignmentId = await assignment.inputValue();
      await completeReviewScores(page);
      const note = "Private assessment just before submission";
      const rejected = mode === "rejected";
      const restore = page.getByRole("button", { name: "Restore local edits" });
      const discard = page.getByRole("button", {
        name: "Discard recovery copy",
      });
      if (rejected) {
        // Leave an unresolved choice visible, then submit the saved review.
        await page.getByLabel("Private notes").fill(note);
        await page.getByRole("button", { name: "Cannot review" }).click();
        await expect.poll(() => readStoredDrafts(page)).toContain(note);
        await page.reload();
        await expect(restore).toBeEnabled();
      }
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const intents: (string | null)[] = [];
      await page.route("**/review/workbench.data*", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        const payload = new URLSearchParams(route.request().postData() ?? "");
        const intent = payload.get("intent");
        intents.push(intent);
        if (intent !== "submit") return route.continue();
        if (rejected) payload.delete("conflictAffirmed");
        const response = await route.fetch(
          rejected ? { postData: payload.toString() } : {},
        );
        expect(response.status()).toBe(rejected ? 422 : 200);
        await held;
        if (mode.endsWith("with warning")) {
          return submitWithWarning(route, response);
        }
        await route.fulfill({ response });
      });
      const reopen = mode === "reopen after failed cleanup";
      const choose = mode === "select another";
      const other = page
        .locator('.review-queue-list a[data-status="submitted"]')
        .first();
      const destination = choose ? await other.getAttribute("href") : null;
      const submit =
        mode.startsWith("stay") || choose
          ? "Submit review"
          : "Submit and open next";
      try {
        if (!rejected) await page.getByLabel("Private notes").fill(note);
        await form.getByRole("button", { name: submit, exact: true }).click();
        await expect(page.getByRole("dialog")).toContainText(
          /permanently discard.*browser recovery copy/i,
        );
        await page
          .getByRole("dialog")
          .getByRole("button", { name: submit, exact: true })
          .click();
        await expect.poll(() => readStoredDrafts(page)).toContain(note);
        if (mode === "stay") {
          await expect(page.getByLabel("Private notes")).toBeDisabled();
          await expect(
            form.getByRole("radio", { name: /No conflict/ }),
          ).toBeDisabled();
          await expect(
            form.getByRole("radio", { name: "Accept" }),
          ).toBeDisabled();
          await expect(
            form.getByText("This review is submitted and locked."),
          ).toBeHidden();
        }
        if (rejected) {
          await expect(restore).toBeDisabled();
          await expect(discard).toBeDisabled();
        }
        if (choose) await other.click();
        if (reopen) await failNextDraftDelete(page);
      } finally {
        release();
      }
      if (rejected) {
        await expect(page.locator(".review-save-state")).toHaveText(
          "Save failed",
        );
        await expect(assignment).toHaveValue(assignmentId);
        await expect(page.getByLabel("Private notes")).toBeEditable();
        await expect(restore).toBeEnabled();
        await expect(discard).toBeEnabled();
        await expect.poll(() => readStoredDrafts(page)).toContain(note);
        return;
      }
      if (mode.startsWith("stay")) {
        await expect(page).toHaveURL(
          `/review/workbench?assignment=${assignmentId}`,
        );
        await expect(
          form.getByText("This review is submitted and locked."),
        ).toBeVisible();
        await expect(assignment).toHaveValue(assignmentId);
        await expect(page.getByLabel("Private notes")).toHaveValue(note);
      } else if (choose) {
        await expect
          .poll(() => intents.length > 1 || page.url().endsWith(destination!))
          .toBe(true);
        expect(intents).toEqual(["submit"]);
        await expect(page).toHaveURL(destination!);
        await expect(assignment).not.toHaveValue(assignmentId);
      } else {
        await expect(assignment).not.toHaveValue(assignmentId);
        await expect(page.getByLabel("Private notes")).toBeEditable();
      }
      if (mode.endsWith("with warning")) {
        await expect(
          page
            .getByRole("status")
            .filter({ hasText: "Simulated webhook queueing failure." }),
        ).toBeVisible();
      } else if (mode === "stay" || mode === "open next") {
        await expect(
          page
            .getByRole("status")
            .filter({ hasText: "Review submitted with a weighted score" }),
        ).toBeVisible();
      }
      if (!reopen) {
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        return;
      }
      const retry = page.getByRole("button", { name: "Retry review cleanup" });
      await expect(retry).toBeVisible();
      await reopenReview(browser, assignmentId);
      const reopened = await context.newPage();
      await openWorkspaceForSignOut(
        reopened,
        "success",
        `/review/workbench?assignment=${assignmentId}`,
      );
      await expect
        .poll(() => countDraftCopies(reopened), { timeout: 3000 })
        .toBe(0);
      await expect(
        reopened.getByRole("button", { name: "Restore local edits" }),
      ).toBeHidden();
      await expect(
        reopened.getByRole("button", { name: "Discard recovery copy" }),
      ).toBeHidden();
      const latest = "Work on the reopened assignment";
      await reopened.getByLabel("Private notes").fill(latest);
      await reopened.getByRole("button", { name: "Cannot review" }).click();
      await expect.poll(() => readStoredDrafts(page)).toContain(latest);
      await retry.click();
      await expect(retry).toBeHidden();
      expect(await readStoredDrafts(page)).toContain(latest);
      await reopened.close();
    });
  }

  for (const scenario of [
    "debounce",
    "queue navigation",
    "expired copy",
    "intervening edit",
  ]) {
    const navigate =
      scenario === "queue navigation" || scenario === "expired copy";
    test(`review autosave waits for Restore before ${scenario}`, async ({
      page,
      context,
    }) => {
      await context.addCookies([
        {
          url: e2eOrigin,
          name: "program_cue_demo_identity",
          value: "evaluator",
        },
      ]);
      await openWorkspaceForSignOut(page, "success", "/review/workbench");
      await waitForReviewRecovery(page);
      const notes = page.getByLabel("Private notes");
      const original = "Restore and save this version";
      await notes.fill(original);
      await page.getByRole("button", { name: "Cannot review" }).click();
      await expect.poll(() => readStoredDrafts(page)).toContain(original);
      await page.reload();
      const restore = page.getByRole("button", { name: "Restore local edits" });
      await expect(restore).toBeEnabled();
      const saves: (string | null)[] = [];
      page.on("request", (request) => {
        if (
          request.method() === "POST" &&
          request.url().includes("review/workbench")
        )
          saves.push(
            new URLSearchParams(request.postData() ?? "").get("privateNotes"),
          );
      });
      const current = page.locator('.review-queue-list a[aria-current="page"]');
      const href = await current.getAttribute("href");
      await page.clock.install();
      const advance =
        scenario === "expired copy" ? 2 * 24 * 60 * 60 * 1000 : 2000;
      await page.clock.pauseAt(new Date(Date.now() + advance));
      await notes.fill("Replace this text without sending it");
      await page.getByRole("radio", { name: /I have a conflict/ }).check();
      await page.evaluate(delayNextRecoveryOpen);
      await restore.click();
      await expect(
        page.getByRole("button", { name: "Discard recovery copy" }),
      ).toBeDisabled();
      await expect(
        page.getByRole("button", { name: "Declare conflict and return" }),
      ).toBeDisabled({ timeout: 1000 });
      if (navigate)
        await page
          .locator(".review-queue-list a:not([aria-current])")
          .first()
          .click();
      if (scenario === "intervening edit")
        await notes.fill("Changed while restoring");
      await page.clock.fastForward(1200);
      await page.evaluate(() =>
        window.dispatchEvent(new Event("resume-recovery")),
      );
      if (scenario === "intervening edit" || scenario === "expired copy") {
        await expect(
          page.getByText(
            scenario === "intervening edit"
              ? /You edited during the recovery check/
              : /The recovery copy changed, expired or was removed/,
          ),
        ).toBeVisible();
        await page.clock.fastForward(1500);
        await expect(current).toHaveAttribute("href", href!);
        expect(saves).toEqual([]);
        await expect(page.getByText(/Review autosave is paused/)).toBeVisible();
        if (scenario === "expired copy") {
          await page.getByRole("button", { name: "Retry recovery" }).click();
          await expect(
            page.getByRole("button", { name: "Retry recovery" }),
          ).toBeHidden();
          await page.clock.fastForward(1500);
          expect(saves).toEqual([]);
          await notes.fill("Use this reviewed text");
          await page.getByRole("button", { name: "Save draft" }).click();
          await page.clock.resume();
          await expect(current).not.toHaveAttribute("href", href!);
          expect(saves).toEqual(["Use this reviewed text"]);
          return;
        }
        await restore.click();
        await expect(notes).toHaveValue(original);
      }
      await page.clock.resume();
      await expect.poll(() => saves).toEqual([original]);
      if (navigate) await expect(current).not.toHaveAttribute("href", href!);
      else {
        await expect(notes).toHaveValue(original);
        await expect(page.locator(".review-save-state")).toHaveText("Saved");
      }
      expect(saves).toEqual([original]);
    });
  }

  for (const change of ["discarded", "replaced", "expired", "unchanged"]) {
    test(`review recovery rechecks the ${change} copy without a channel`, async ({
      page,
      context,
    }) => {
      await context.addCookies([
        {
          url: e2eOrigin,
          name: "program_cue_demo_identity",
          value: "evaluator",
        },
      ]);
      await openWorkspaceForSignOut(page, "success", "/review/workbench");
      await waitForReviewRecovery(page);
      const original = "Private notes from a previous edit";
      const notes = page.getByLabel("Private notes");
      await notes.fill(original);
      await page.getByRole("button", { name: "Cannot review" }).click();
      await expect.poll(() => readStoredDrafts(page)).toContain(original);

      const stale = await context.newPage();
      await stale.addInitScript(() => {
        Object.defineProperty(window, "BroadcastChannel", { value: undefined });
      });
      const saves: string[] = [];
      stale.on("request", (request) => {
        if (
          request.method() === "POST" &&
          request.url().includes("review/workbench")
        )
          saves.push(request.url());
      });
      await openWorkspaceForSignOut(stale, "success", "/review/workbench");
      const restore = stale.getByRole("button", {
        name: "Restore local edits",
      });
      await expect(restore).toBeVisible();
      const editor = stale.getByLabel("Private notes");
      const baseline = await editor.inputValue();
      const replacement = "Replacement from a later edit";
      if (change === "unchanged") {
        await stale.evaluate(delayNextRecoveryOpen);
        await restore.click();
        await expect(
          stale.getByRole("button", { name: "Discard recovery copy" }),
        ).toBeDisabled();
        const latest = "I typed while checking the previous notes";
        await editor.fill(latest);
        await stale.evaluate(() =>
          window.dispatchEvent(new Event("resume-recovery")),
        );
        await expect(
          stale.getByText(/You edited during the recovery check/),
        ).toBeVisible();
        await expect(editor).toHaveValue(latest);
        await expect(restore).toBeEnabled();
        return;
      }
      if (change === "expired") {
        await stale.clock.setFixedTime(
          new Date(Date.now() + 2 * 24 * 60 * 60 * 1000),
        );
      } else if (change === "replaced") {
        await page.keyboard.press("Escape");
        await notes.fill(replacement);
        await page.getByRole("button", { name: "Cannot review" }).click();
        await expect.poll(() => readStoredDrafts(page)).toContain(replacement);
      } else {
        await page.reload();
        await page
          .getByRole("button", { name: "Discard recovery copy" })
          .click();
        await expect.poll(() => countDraftCopies(page)).toBe(0);
      }
      await restore.click();
      await expect(
        stale.getByText(/The recovery copy changed, expired or was removed/),
      ).toBeVisible();
      await expect(restore).toBeHidden();
      await expect(editor).toHaveValue(baseline);
      await stale.getByRole("button", { name: "Retry recovery" }).click();
      if (change === "replaced") {
        await restore.click();
        await expect(editor).toHaveValue(replacement);
      } else {
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        await expect(restore).toBeHidden();
      }
      expect(saves).toEqual([]);
    });
  }

  for (const action of ["abstain", "conflict"]) {
    test(`rejected ${action} keeps the review reason and returns keyboard focus`, async ({
      page,
      context,
    }) => {
      await context.addCookies([
        {
          url: e2eOrigin,
          name: "program_cue_demo_identity",
          value: "evaluator",
        },
      ]);
      await openWorkspaceForSignOut(page, "success", "/review/workbench");
      const conflict = action === "conflict";
      if (conflict)
        await page.getByRole("radio", { name: /I have a conflict/ }).check();
      const trigger = page.getByRole("button", {
        name: conflict ? "Declare conflict and return" : "Cannot review",
        exact: true,
      });
      await trigger.click();
      const dialog = page.getByRole("dialog", {
        name: conflict ? "Declare a conflict" : "Cannot review this assignment",
      });
      const reason = dialog.getByLabel("Reason");
      const value = conflict ? "I know one of the speakers." : "unavailable";
      if (conflict) await reason.fill(value);
      else await reason.selectOption(value);
      let release!: () => void;
      const wait = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route("**/review/workbench.data*", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        const body = new URLSearchParams(route.request().postData() ?? "");
        body.set("reason", conflict ? "short" : "invalid");
        const response = await route.fetch({ postData: body.toString() });
        expect(response.status()).toBe(422);
        await wait;
        await route.fulfill({ response });
      });
      const response = page.waitForResponse(
        (r) =>
          r.request().method() === "POST" &&
          r.url().includes("/review/workbench.data"),
      );
      await dialog
        .getByRole("button", {
          name: conflict ? "Declare and recuse" : "Return without review",
        })
        .click();
      try {
        await expect(reason).toBeDisabled({ timeout: 2500 });
      } finally {
        release();
      }
      expect((await response).status()).toBe(422);
      await expect(dialog.getByRole("alert")).toBeFocused();
      await expect(reason).toHaveValue(value);
      await page.keyboard.press("Escape");
      await expect(trigger).toBeFocused();
    });
  }

  for (const missed of [false, true]) {
    test(`returning a review cancels a debounced write in another tab ${missed ? "without notification" : "with notification"}`, async ({
      page,
      context,
    }) => {
      await context.addCookies([
        {
          url: e2eOrigin,
          name: "program_cue_demo_identity",
          value: "evaluator",
        },
      ]);
      await openWorkspaceForSignOut(page, "success", "/review/workbench");
      const closing = await context.newPage();
      await openWorkspaceForSignOut(closing, "success", "/review/workbench");
      if (missed)
        await closing.evaluate(() => {
          BroadcastChannel.prototype.postMessage = () => {};
        });
      const queue = closing
        .getByRole("navigation", { name: "Assigned review sources" })
        .getByRole("link");
      await expect(queue).toHaveCount(2);
      await closing.getByRole("button", { name: "Cannot review" }).click();
      const dialog = closing.getByRole("dialog", {
        name: "Cannot review this assignment",
      });
      await dialog.getByLabel("Reason").selectOption("unavailable");
      await waitForReviewRecovery(page);
      await page.clock.install();
      await page.clock.pauseAt(new Date(Date.now() + 2000));
      const notes = page.getByLabel("Private notes");
      await notes.fill(
        "Private notes typed just before another tab returned the assignment",
      );
      await expect.poll(() => readStoredDrafts(page)).toBe("[]");
      await dialog
        .getByRole("button", { name: "Return without review" })
        .click();
      await expect(queue).toHaveCount(1);
      if (!missed) await expect(notes).toBeDisabled({ timeout: 2000 });
      await page.clock.fastForward(750);
      await page.clock.resume();
      await expect.poll(() => readStoredDrafts(page)).toBe("[]");
      await expect(notes).toBeDisabled({ timeout: 3000 });
      await expect(
        page.getByText("Review closed in another tab", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: "Save draft", exact: true }),
      ).toBeDisabled();
      await expect.poll(() => readStoredDrafts(page)).toBe("[]");
      await closing.close();
    });
  }

  for (const action of [
    "abstain",
    "conflict",
    "retry cleanup",
    "abstain with deployed copy",
    "abstain with warning",
    "conflict with warning",
  ]) {
    test(`returning an assignment clears its unresolved private review copy (${action})`, async ({
      page,
      context,
    }) => {
      const conflict = action.startsWith("conflict");
      const warning = action.endsWith("with warning");
      const delayed = "Assignment returned. Test-only live update warning.";
      await context.addCookies([
        {
          url: e2eOrigin,
          name: "program_cue_demo_identity",
          value: "evaluator",
        },
      ]);
      await openWorkspaceForSignOut(page, "success", "/review/workbench");
      const queue = page
        .getByRole("navigation", { name: "Assigned review sources" })
        .getByRole("link");
      await expect(queue).toHaveCount(2);
      await waitForReviewRecovery(page);
      await page
        .getByLabel("Private notes")
        .fill("Private assessment pending review");
      // Pause the server debounce without interrupting the local write.
      await page.getByRole("button", { name: "Cannot review" }).click();
      await expect
        .poll(() => readStoredDrafts(page))
        .toContain("Private assessment pending review");
      await page.reload();
      await expect(
        page.getByRole("button", { name: "Restore local edits" }),
      ).toBeVisible();
      if (action === "retry cleanup") await failNextDraftDelete(page);
      if (action === "abstain with deployed copy")
        await writeDeployedReviewKey(page, false);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const intents: (string | null)[] = [];
      let returning = false;
      await page.route("**/review/workbench.data*", async (route) => {
        if (route.request().method() === "POST") {
          intents.push(
            new URLSearchParams(route.request().postData() ?? "").get("intent"),
          );
          if (warning) {
            return returnWithWarning(route, delayed);
          }
        } else {
          const routes = new URL(route.request().url()).searchParams.get(
            "_routes",
          );
          if (
            !routes ||
            routes.split(",").includes("routes/review-workbench")
          ) {
            returning = true;
            await held;
          }
        }
        await route.continue();
      });
      if (conflict) {
        await page.getByRole("radio", { name: /I have a conflict/ }).check();
        await page
          .getByRole("button", { name: "Declare conflict and return" })
          .click();
        const dialog = page.getByRole("dialog", { name: "Declare a conflict" });
        await dialog.getByLabel("Reason").fill("I know one of the speakers.");
        await dialog
          .getByRole("button", { name: "Declare and recuse" })
          .click();
      } else {
        await page.getByRole("button", { name: "Cannot review" }).click();
        const dialog = page.getByRole("dialog", {
          name: "Cannot review this assignment",
        });
        await dialog.getByLabel("Reason").selectOption("unavailable");
        await dialog
          .getByRole("button", { name: "Return without review" })
          .click();
      }
      try {
        await expect.poll(() => returning).toBe(true);
        await expect(page.locator(".review-save-state")).not.toHaveText(
          "Saving…",
        );
        await expect(
          page.getByRole("button", { name: "Save draft" }),
        ).toBeDisabled({ timeout: 1000 });
        await page
          .locator("#review-score-form")
          .evaluate((form: HTMLFormElement) =>
            form.requestSubmit(
              form.querySelector<HTMLButtonElement>('button[value="save"]'),
            ),
          );
      } finally {
        release();
      }
      await expect(queue).toHaveCount(1);
      const message = warning
        ? delayed
        : conflict
          ? "Conflict declared. The assignment was returned for reassignment."
          : "Assignment returned without a review.";
      await expect(
        page.getByRole("status").filter({ hasText: message }),
      ).toBeVisible({ timeout: 3000 });
      expect(intents).toEqual([conflict ? "conflict" : "abstain"]);
      const retry = page.getByRole("button", { name: "Retry review cleanup" });
      if (action === "retry cleanup") {
        await expect(retry).toBeVisible();
        expect(await readStoredDrafts(page)).toContain(
          "Private assessment pending review",
        );
        await retry.click();
      }
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await expect(retry).toBeHidden();
      await expect(
        page.getByRole("button", { name: "Restore local edits" }),
      ).toBeHidden();
    });
  }

  test("slow review storage preserves feedback while the server save is pending", async ({
    page,
    context,
  }) => {
    await context.addCookies([
      { url: e2eOrigin, name: "program_cue_demo_identity", value: "evaluator" },
    ]);
    await openWorkspaceForSignOut(page, "success", "/review/workbench");
    const feedback = page.getByLabel("Applicant feedback");
    await expect(feedback).toBeEditable();
    await waitForReviewRecovery(page);
    const unlock = await holdDraftTransaction(page);
    let release!: () => void;
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    let pending = false;
    await page.route("**/review/workbench.data*", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      pending = true;
      await resume;
      await route.continue();
    });
    try {
      await feedback.fill("Pending assessment");
      await expect.poll(() => pending).toBe(true);
      await unlock.evaluate((resume) => resume());
      await expect
        .poll(() => readStoredDrafts(page))
        .toContain("Pending assessment");
    } finally {
      release();
    }
    await expect.poll(() => countDraftCopies(page)).toBe(0);
    await page.reload();
    await expect(feedback).toHaveValue("Pending assessment");
  });

  test("continued review edits retire the last acknowledged browser copy", async ({
    page,
    context,
  }) => {
    await context.addCookies([
      { url: e2eOrigin, name: "program_cue_demo_identity", value: "evaluator" },
    ]);
    await openWorkspaceForSignOut(page, "success", "/review/workbench");
    const feedback = page.getByLabel("Applicant feedback");
    const revision = page.locator("#review-score-form input[name=revision]");
    await expect(feedback).toBeEditable();
    await waitForReviewRecovery(page);
    const initial = Number(await revision.inputValue());
    let release!: () => void;
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    let saves = 0;
    await page.route("**/review/workbench.data*", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch();
      if (++saves === 1) await resume;
      await route.fulfill({ response });
    });
    try {
      await feedback.fill("First assessment");
      await expect.poll(() => saves).toBe(1);
      await feedback.fill("Updated assessment");
      await expect
        .poll(() => readStoredDrafts(page))
        .toContain("Updated assessment");
    } finally {
      release();
    }
    await expect(revision).toHaveValue(String(initial + 2), { timeout: 10000 });
    await expect.poll(() => countDraftCopies(page)).toBe(0);
    await page.reload();
    await expect(feedback).toHaveValue("Updated assessment");
    await waitForReviewRecovery(page);
    await expect(
      page.getByRole("button", { name: "Restore local edits" }),
    ).toHaveCount(0);
  });

  test("resource navigation before the first local write preserves the new editor", async ({
    page,
  }) => {
    await openWorkspaceForSignOut(page, "success", "/admin/resources");
    const start = page.getByRole("button", { name: "New resource" });
    await start.click();
    const title = page.locator("input[name=title]");
    await expect(title).toHaveValue("");
    await expect(
      page.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 2000));
    await title.fill("Unsaved work before revalidation");
    const read = page.waitForResponse(
      (response) =>
        response.request().method() === "GET" &&
        response.url().includes("admin/resources.data"),
    );
    await page.locator('a[href="/admin/resources"]:visible').first().click();
    await read;
    await expect(start).toBeEnabled();
    await expect(title).toHaveValue("Unsaved work before revalidation");
    await page.clock.fastForward(1500);
    await expect(
      page.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    await page.clock.resume();
    await page.getByRole("link", { name: /Speaker handbook/ }).click();
    await expect(title).toHaveValue("Speaker handbook");
    await start.click();
    await page.getByRole("button", { name: "Restore local edits" }).click();
    await expect(title).toHaveValue("Unsaved work before revalidation");
  });

  for (const action of [
    "switching resources",
    "leaving the resource workspace",
  ]) {
    test(`${action} preserves a recovery write already opening storage`, async ({
      page,
      context,
    }) => {
      await openWorkspaceForSignOut(page, "success", "/admin/resources");
      const leave = action === "leaving the resource workspace";
      const start = page.getByRole("button", { name: "New resource" });
      await start.click();
      const title = page.locator("input[name=title]");
      await expect(title).toHaveValue("");
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const other = await context.newPage();
      await openWorkspaceForSignOut(other, "success", "/admin/resources");
      await other.getByRole("button", { name: "New resource" }).click();
      await expect(other.locator("input[name=title]")).toHaveValue("");
      await expect(
        other.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const text = "Temporary resource with a delayed recovery write";
      await page.evaluate(delayNextRecoveryOpen);
      await title.fill(text);
      await page.waitForFunction(
        () =>
          !Object.hasOwn(indexedDB, "open") ||
          indexedDB.open.name.startsWith("bound "),
      );
      try {
        if (leave) {
          await page.getByRole("link", { name: "Program Cue home" }).click();
          await expect(page).toHaveURL(/\/admin\/command$/);
          await expect(title).toHaveCount(0);
        } else {
          await page.getByRole("link", { name: /Speaker handbook/ }).click();
          await expect(title).toHaveValue("Speaker handbook");
        }
      } finally {
        await page.evaluate(() =>
          window.dispatchEvent(new Event("resume-recovery")),
        );
      }
      await expect.poll(() => readStoredDrafts(page)).toContain(text);
      if (!leave) await expect(title).toHaveValue("Speaker handbook");
      await expect(
        other.getByRole("button", { name: "Restore local edits" }),
      ).toBeVisible({ timeout: 3000 });
      await other.close();
      if (leave) await page.goBack();
      await start.click();
      await page.getByRole("button", { name: "Restore local edits" }).click();
      await expect(title).toHaveValue(text);
    });
  }

  test("switching resources revokes ownership of unreviewed browser edits", async ({
    page,
  }) => {
    await openWorkspaceForSignOut(page, "success", "/admin/resources");
    await page.getByRole("button", { name: "New resource" }).click();
    const title = page.locator("input[name=title]");
    const save = page.getByRole("button", { name: "Save draft version" });
    const restore = page.getByRole("button", { name: "Restore local edits" });
    const checking = page.getByText("Checking recovery…", { exact: true });
    const local = page.getByText("Saved locally", { exact: true });
    await expect(checking).toBeHidden();
    await title.fill("Resource for switching");
    await page.getByLabel("Page content").fill("Resource content");
    await expect(local).toBeVisible();
    await save.click();
    await expect(page).toHaveURL(/[?&]created=1(?:&|$)/);
    await expect(checking).toBeHidden();
    await expect.poll(() => countDraftCopies(page)).toBe(0);
    await title.fill("Private unfinished edit");
    await expect(local).toBeVisible();
    await page.getByRole("link", { name: /Speaker handbook/ }).click();
    await expect(title).toHaveValue("Speaker handbook");
    await page.getByRole("link", { name: /Resource for switching/ }).click();
    await expect(title).toHaveValue("Resource for switching");
    await expect(restore).toBeVisible();
    await save.click();
    await expect(
      page.getByText("A new immutable draft version was saved."),
    ).toBeVisible();
    await expect(checking).toBeHidden();
    await page.reload();
    await restore.click();
    await expect(title).toHaveValue("Private unfinished edit");
  });

  for (const scenario of [
    "creation",
    "saving an existing record",
    "publication",
    "creation after cleanup",
  ]) {
    test(`continued resource edits survive ${scenario}`, async ({
      page,
      context,
    }) => {
      const publishing = scenario === "publication";
      const creating = !publishing && scenario !== "saving an existing record";
      const duringCleanup = scenario === "creation after cleanup";
      if (duringCleanup)
        await context.addCookies([
          { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
        ]);
      const path = "/admin/resources";
      await openWorkspaceForSignOut(page, "success", path);
      const create = page.getByRole("button", {
        name: "New resource",
        exact: true,
      });
      const title = page.locator("input[name=title]");
      const save = page.getByRole("button", { name: "Save draft version" });
      const publish = page.getByRole("button", {
        name: "Publish current draft",
      });
      const checking = page.getByText("Checking recovery…", { exact: true });
      const local = page.getByText("Saved locally", { exact: true });
      const restore = page.getByRole("button", { name: "Restore local edits" });
      if (creating) await create.click();
      await expect(checking).toBeHidden();
      await title.fill("Submitted resource");
      if (creating)
        await page.getByLabel("Page content").fill("Resource content");
      await expect(local).toBeVisible();
      if (publishing) {
        await save.click();
        await expect(publish).toBeEnabled();
      }
      let release!: () => void;
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route("**/admin/resources.data*", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        const response = await route.fetch();
        await resume;
        await route.fulfill({ response });
      });
      try {
        if (publishing) {
          await publish.click();
          await page
            .getByRole("button", { name: /^Publish version [0-9]+/ })
            .click();
        } else await save.click();
        await expect(create).toBeDisabled();
        if (duringCleanup) {
          const clear = page.getByRole("button", {
            name: "Clear all local draft copies",
          });
          await clear.click();
          await acceptConfirm(page);
          await expect(clear).toBeHidden();
          await expect.poll(() => countDraftCopies(page)).toBe(0);
        }
        await title.fill("Newer resource edits");
        await expect(local).toBeVisible();
      } finally {
        release();
      }
      if (creating) await expect(page).toHaveURL(/[?&]created=1(?:&|$)/);
      else if (publishing) {
        await expect(
          page.getByText(
            "Resource version published and acknowledgement tasks synchronised.",
          ),
        ).toBeVisible();
        await expect(
          page.getByText(/Version [0-9]+ · published/),
        ).toBeVisible();
      } else
        await expect(
          page.getByText("A new immutable draft version was saved."),
        ).toBeVisible();
      await expect(save).toBeEnabled();
      await expect(title).toHaveValue("Newer resource edits");
      await expect(publish).toBeDisabled();
      await expect(local).toBeVisible();
      await expect.poll(() => countDraftCopies(page)).toBe(1);
      await page.reload();
      await restore.click();
      await expect(title).toHaveValue("Newer resource edits");
      await save.click();
      await expect(publish).toBeEnabled();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await create.click();
      await expect(checking).toBeHidden();
      await expect(restore).toHaveCount(0);
    });
  }

  test("restoring resource edits after saving keeps publication blocked", async ({
    page,
    context,
  }) => {
    const path = "/admin/resources";
    await openWorkspaceForSignOut(page, "success", path);
    const title = page.locator("input[name=title]");
    const publish = page.getByRole("button", { name: "Publish current draft" });
    const checking = page.getByText("Checking recovery…", { exact: true });
    await expect(checking).toBeHidden();
    await title.fill("Saved version");
    await expect(
      page.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Save draft version" }).click();
    await expect(publish).toBeEnabled();
    await expect.poll(() => countDraftCopies(page)).toBe(0);
    const other = await context.newPage();
    await openWorkspaceForSignOut(other, "success", path);
    await expect(
      other.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await other.locator("input[name=title]").fill("Other tab's edits");
    await page.getByRole("button", { name: "Restore local edits" }).click();
    await expect(title).toHaveValue("Other tab's edits");
    await expect(
      page.getByText("Restored draft", { exact: true }),
    ).toBeVisible();
    await expect(publish).toBeDisabled();
    await expect(page.locator("input[type=file]").first()).toBeDisabled();
  });

  test("cleanup retry cannot restore an old resource into a new one", async ({
    page,
    context,
  }) => {
    const path = "/admin/resources";
    await openWorkspaceForSignOut(page, "success", path);
    const title = page.locator("input[name=title]");
    const checking = page.getByText("Checking recovery…", { exact: true });
    const local = page.getByText("Saved locally", { exact: true });
    await expect(checking).toBeHidden();
    await title.fill("Existing resource");
    await expect(local).toBeVisible();
    await failNextDraftDelete(page);
    await page.getByRole("button", { name: "Save draft version" }).click();
    await expect(
      page.getByText(/previous browser copy could not be removed/),
    ).toBeVisible();
    const other = await context.newPage();
    await openWorkspaceForSignOut(other, "success", path);
    await other.getByRole("button", { name: "Restore local edits" }).click();
    await expect(
      other.getByRole("button", { name: "Discard recovery copy" }),
    ).toBeHidden();
    await page.evaluate(delayNextRecoveryOpen);
    await page.getByRole("button", { name: "Retry recovery" }).click();
    await page.getByRole("button", { name: "New resource" }).click();
    await expect(title).toHaveValue("");
    await expect(checking).toBeHidden();
    await expect(
      page.getByText(/previous browser copy could not be removed/),
    ).toBeHidden();
    await other.locator("input[name=title]").fill("Changed existing resource");
    await expect(
      other.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    await page.evaluate(() =>
      window.dispatchEvent(new Event("resume-recovery")),
    );
    await expect(
      page.getByText(/previous browser copy could not be removed/),
    ).toBeHidden();
    await title.fill("A new resource");
    await expect(local).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Restore local edits" }),
    ).toHaveCount(0);
    expect(await countDraftCopies(page)).toBe(2);
  });

  for (const edit of [
    "a concurrent save",
    "a concurrent save without more edits",
    "a concurrent save with a replacement copy",
    "a concurrent save with a late first copy",
    "a concurrent save then cancellation with a late copy",
    "password protection",
    "a replacement password",
    "updated event choices",
  ]) {
    test(`continued form editing handles ${edit}`, async ({
      page,
      browser,
      context,
    }) => {
      const path = "/admin/submissions/form";
      await openWorkspaceForSignOut(page, "success", path);
      const intro = page.getByLabel("Introduction");
      const save = page.getByRole("button", {
        name: "Save draft",
        exact: true,
      });
      const mode = page.locator("select[name=accessMode]");
      const password = page.locator("input[name=accessPassword]");
      const saved = page.getByText("Draft form saved.", { exact: true });
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      await intro.fill("Submitted form");
      await page.getByText("Form properties", { exact: true }).click();
      if (edit === "a replacement password") {
        await mode.selectOption("password_protected");
        await password.fill("demo-first-passphrase");
      }
      await expect(
        page.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
      let release!: () => void;
      let commit!: () => void;
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      const committed = new Promise<void>((resolve) => {
        commit = resolve;
      });
      await page.route("**/admin/submissions/form.data*", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        const response = await route.fetch();
        commit();
        await resume;
        await route.fulfill({ response });
      });
      const concurrent = edit.startsWith("a concurrent save");
      const continued =
        edit === "a concurrent save" || edit.endsWith("replacement copy");
      const passphrase = "demo-replacement-passphrase";
      try {
        await save.click();
        await committed;
        if (concurrent) {
          if (continued) await intro.fill("Pending work in first editor");
          const other = await browser.newPage({
            baseURL: e2eOrigin,
            storageState: await context.storageState(),
          });
          try {
            await openWorkspaceForSignOut(other, "success", path);
            const otherIntro = other.getByLabel("Introduction");
            await expect(otherIntro).toHaveValue("Submitted form");
            await otherIntro.fill("Saved by the other editor");
            await other
              .getByRole("button", { name: "Save draft", exact: true })
              .click();
            await expect(
              other.getByText("Draft form saved.", { exact: true }),
            ).toBeVisible();
          } finally {
            await other.close();
          }
        } else if (edit === "updated event choices") {
          await intro.fill("Continued instructions");
          await addEventTrack(page);
        } else {
          if (edit === "password protection")
            await mode.selectOption("password_protected");
          await password.fill(passphrase);
        }
      } finally {
        release();
      }
      await expect(save).not.toHaveText("Saving…");
      if (concurrent) {
        await expect(
          page.getByRole("button", { name: "Load server version" }),
        ).toBeVisible();
        await expect(save).toBeDisabled();
        await expect(
          page.getByRole("button", { name: "Publish version", exact: true }),
        ).toBeDisabled();
        await expect(intro).toHaveValue(
          continued ? "Pending work in first editor" : "Submitted form",
        );
        if (continued)
          await expect(
            page.getByText("Saved locally", { exact: true }),
          ).toBeVisible();
        else await expect.poll(() => countDraftCopies(page)).toBe(0);
        await page.getByRole("button", { name: "Load server version" }).click();
        if (edit.endsWith("copy")) {
          const newer = await context.newPage();
          await openWorkspaceForSignOut(newer, "success", path);
          if (continued) {
            await newer
              .getByRole("button", { name: "Restore local edits" })
              .click();
            await expect(newer.getByLabel("Introduction")).toHaveValue(
              "Pending work in first editor",
            );
          } else
            await expect(
              newer.getByText("Checking recovery…", { exact: true }),
            ).toBeHidden();
          await newer.getByLabel("Introduction").fill("Newer local work");
          await expect(
            newer.getByText("Saved locally", { exact: true }),
          ).toBeVisible();
          if (edit.includes("cancellation")) {
            await expect(
              page
                .locator("button")
                .filter({ hasText: /^Load server version$/ }),
            ).toBeDisabled();
            await page.keyboard.press("Escape");
            await expect(confirmDialog(page)).toBeHidden();
            await expect(
              page.getByText(
                "Resolve the browser recovery copy before loading the server version.",
              ),
            ).toBeFocused();
          } else {
            await acceptConfirm(page);
            await expect(
              page.getByText(/The browser copy changed/),
            ).toBeVisible();
          }
          await newer.reload();
          await newer
            .getByRole("button", { name: "Restore local edits" })
            .click();
          await expect(newer.getByLabel("Introduction")).toHaveValue(
            "Newer local work",
          );
          return;
        }
        await acceptConfirm(page);
        await expect(intro).toHaveValue("Saved by the other editor");
      } else {
        await expect(saved).toBeVisible();
        await expect(
          page.getByText("Unsaved changes", { exact: true }),
        ).toBeVisible();
        if (edit === "updated event choices") {
          await expect(intro).toHaveValue("Continued instructions");
          await expect(page.locator("input[name=schema]")).toHaveValue(
            /Additional track/,
          );
          await save.click();
          await expect(
            page.getByText("Unsaved changes", { exact: true }),
          ).toBeHidden();
          await page.reload();
          await expect(intro).toHaveValue("Continued instructions");
          return;
        }
        await expect(password).toHaveValue(passphrase);
        const local = page.getByText("Saved locally", { exact: true });
        if (edit === "password protection") await expect(local).toBeVisible();
        else await expect.poll(() => countDraftCopies(page)).toBe(0);
        const stored = await readStoredDrafts(page);
        expect(stored).not.toContain("passphrase");
        await save.click();
        await expect(
          page.getByText("Unsaved changes", { exact: true }),
        ).toBeHidden();
        await expect(password).toHaveValue("");
      }
    });
  }

  for (const timing of [
    "server normalization",
    "late local deletion",
    "a delayed write open",
  ]) {
    test(`acknowledged form copies are retired after ${timing}`, async ({
      page,
    }) => {
      const path = "/admin/submissions/form";
      await openWorkspaceForSignOut(page, "success", path);
      const intro = page.getByLabel("Introduction");
      const save = page.getByRole("button", {
        name: "Save draft",
        exact: true,
      });
      const local = page.getByText("Saved locally", { exact: true });
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      const value = "Trimmed form text";
      const trim = timing === "server normalization";
      await intro.fill(trim ? `${value}   ` : value);
      await expect(local).toBeVisible();
      if (trim) {
        await page.route(
          "**/admin/submissions/form.data*",
          async (route) => {
            if (route.request().method() !== "POST") return route.continue();
            const response = await route.fetch();
            await intro.fill(value);
            await route.fulfill({ response });
          },
          { times: 1 },
        );
      } else {
        await page.evaluate(delayNextRecoveryOpen);
        if (timing === "a delayed write open") {
          const delayed = await page.evaluateHandle(() => indexedDB.open);
          await intro.fill("Newer submitted value");
          await page.waitForFunction(
            (stub) => indexedDB.open !== stub,
            delayed,
          );
        }
      }
      await save.click();
      await expect(
        page.getByText("Draft form saved.", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText("Draft saved", { exact: true }),
      ).toBeVisible();
      if (!trim) {
        if (timing === "a delayed write open") {
          expect(await countDraftCopies(page)).toBe(1);
          await expect(
            page.getByText("Checking recovery…", { exact: true }),
          ).toBeVisible({ timeout: 1000 });
          await expect(
            page.getByRole("button", { name: "Restore local edits" }),
          ).toHaveCount(0);
        }
        await expect(
          page.getByText("Saving recovery…", { exact: true }),
        ).toBeHidden();
        await page.evaluate(() =>
          window.dispatchEvent(new Event("resume-recovery")),
        );
      }
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await expect(
        page.getByText("Saving recovery…", { exact: true }),
      ).toBeHidden();
      await expect(
        page.getByRole("button", { name: "Restore local edits" }),
      ).toHaveCount(0);
      await expect(intro).toHaveValue(
        timing === "a delayed write open" ? "Newer submitted value" : value,
      );
      await intro.fill("Work after acknowledgement");
      await expect(local).toBeVisible();
      await page.reload();
      await page.getByRole("button", { name: "Restore local edits" }).click();
      await expect(intro).toHaveValue("Work after acknowledgement");
    });
  }

  test("a form correction to the original value survives a reload before acknowledgement", async ({
    page,
  }) => {
    await openWorkspaceForSignOut(page, "success", "/admin/submissions/form");
    const intro = page.getByLabel("Introduction");
    const original = await intro.inputValue();
    await expect(
      page.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await intro.fill("Text corrected while saving");
    await expect(
      page.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    let release!: () => void;
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    let committed = false;
    await page.route("**/admin/submissions/form.data*", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch();
      committed = response.ok();
      await resume;
      await route.fulfill({ response });
    });
    try {
      await page
        .getByRole("button", { name: "Save draft", exact: true })
        .click();
      await expect.poll(() => committed).toBe(true);
      await intro.fill(original);
      await expect
        .poll(async () => JSON.parse(await readStoredDrafts(page)))
        .toMatchObject([{ payload: { schema: { introduction: original } } }]);
      await expect(
        page.getByText("Unsaved changes", { exact: true }),
      ).toBeVisible();
      await page.reload();
    } finally {
      release();
    }
    await expect(intro).toHaveValue("Text corrected while saving");
    await page.getByRole("button", { name: "Restore local edits" }).click();
    await expect(intro).toHaveValue(original);
    await expect(
      page.getByRole("button", { name: "Save draft", exact: true }),
    ).toBeDisabled();
  });

  test("reverting a form while its write is committing retires the copy after leaving", async ({
    page,
  }) => {
    await openWorkspaceForSignOut(page, "success", "/admin/submissions/form");
    const intro = page.getByLabel("Introduction");
    await expect(
      page.getByText("Checking recovery…", { exact: true }),
    ).toHaveCount(0);
    const original = await intro.inputValue();
    // Keep the transaction alive after the put. At this point cancelling a
    // pending debounce or opening the database cannot revoke the write.
    const gate = await page.evaluateHandle(() => {
      const put = IDBObjectStore.prototype.put;
      let holding = true;
      let issued = false;
      IDBObjectStore.prototype.put = function (value, key) {
        const request = put.call(this, value, key);
        if (this.name === "snapshots") {
          IDBObjectStore.prototype.put = put;
          issued = true;
          const hold = () => {
            if (holding) this.get("hold").onsuccess = hold;
          };
          hold();
        }
        return request;
      };
      return {
        issued: () => issued,
        release: () => {
          holding = false;
          IDBObjectStore.prototype.put = put;
        },
      };
    });
    try {
      await intro.fill("Reverted while writing");
      await expect.poll(() => gate.evaluate((g) => g.issued())).toBe(true);
      await intro.fill(original);
      await page.getByRole("link", { name: "Program Cue home" }).click();
      await expect(page).toHaveURL(/\/admin\/command$/);
      await expect(intro).toHaveCount(0);
    } finally {
      await gate.evaluate((g) => g.release());
    }
    await expect.poll(() => countDraftCopies(page), { timeout: 3500 }).toBe(0);
    await page.goBack();
    await expect(intro).toHaveValue(original);
    await expect(
      page.getByText("Checking recovery…", { exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Restore local edits" }),
    ).toHaveCount(0);
  });

  for (const timing of ["before", "after"]) {
    test(`a password-only change retires form edits reverted ${timing} the local write`, async ({
      page,
    }) => {
      await openWorkspaceForSignOut(page, "success", "/admin/submissions/form");
      const intro = page.getByLabel("Introduction");
      const original = await intro.inputValue();
      const password = page.locator("input[name=accessPassword]");
      await page.getByText("Form properties", { exact: true }).click();
      await page
        .locator("select[name=accessMode]")
        .selectOption("password_protected");
      await password.fill("demo-first-passphrase");
      await page
        .getByRole("button", { name: "Save draft", exact: true })
        .click();
      await expect(
        page.getByText("Draft form saved.", { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      await expect(password).toHaveValue("");
      const replacement = "replacement-kept-in-memory";
      await password.fill(replacement);
      await intro.fill("Abandoned introduction");
      const saving = page.getByText("Saving recovery…", { exact: true });
      const saved = page.getByText("Saved locally", { exact: true });
      if (timing === "after") {
        await expect(saved).toBeVisible();
        expect(await readStoredDrafts(page)).not.toContain(replacement);
      } else await expect(saving).toBeVisible();
      await intro.fill(original);
      await expect(saving).toBeHidden();
      await expect(saved).toBeHidden();
      await expect(password).toHaveValue(replacement);
      await expect(
        page.getByText("Unsaved changes", { exact: true }),
      ).toBeVisible();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await page.reload();
      await expect(
        page.getByText("Checking recovery…", { exact: true }),
      ).toBeHidden();
      await expect(
        page.getByRole("button", { name: "Restore local edits" }),
      ).toHaveCount(0);
      await expect(intro).toHaveValue(original);
    });
  }

  test("discarding an older form copy keeps current edits recoverable", async ({
    page,
  }) => {
    await openWorkspaceForSignOut(page, "success", "/admin/submissions/form");
    const intro = page.getByLabel("Introduction");
    const saved = page.getByText("Saved locally", { exact: true });
    await expect(
      page.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await intro.fill("Abandoned local draft");
    await expect(saved).toBeVisible();
    await page.reload();
    const discard = page.getByRole("button", { name: "Discard recovery copy" });
    await expect(discard).toBeVisible();
    await intro.fill("New work to keep");
    const release = await holdDraftTransaction(page);
    try {
      await discard.click();
      await expect(
        page.getByRole("button", { name: "Restore local edits" }),
      ).toBeDisabled({ timeout: 1500 });
      await expect(
        page.getByRole("button", { name: "Discarding…" }),
      ).toBeDisabled({ timeout: 1500 });
      await expect(intro).toHaveValue("New work to keep");
    } finally {
      await release.evaluate((resume) => resume());
    }
    await expect(saved).toBeVisible();
    await page.reload();
    await page.getByRole("button", { name: "Restore local edits" }).click();
    await expect(intro).toHaveValue("New work to keep");
  });

  for (const scenario of [
    "cleanup",
    "cleanup followed by matching edits",
    "creation",
    "creation after local save",
    "creation followed by a revert",
  ]) {
    test(`continued edits during form submission respect ${scenario}`, async ({
      page,
      context,
    }) => {
      const creating = scenario.startsWith("creation");
      const returned = scenario === "cleanup followed by matching edits";
      const path = creating
        ? "/admin/submissions/form?new=1"
        : "/admin/submissions/form";
      if (!creating)
        await context.addCookies([
          { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
        ]);
      await openWorkspaceForSignOut(page, "success", path);
      const field = page.getByLabel("Introduction");
      const save = page.getByRole("button", {
        name: "Save draft",
        exact: true,
      });
      const checking = page.getByText("Checking recovery…", { exact: true });
      const local = page.getByText("Saved locally", { exact: true });
      await expect(checking).toBeHidden();
      await field.fill("Submitted form");
      if (creating) {
        await page.getByText("Form properties", { exact: true }).click();
        await page.locator("input[name=publicSlug]").fill("form-during-save");
      }
      await expect(local).toBeVisible();
      let release!: () => void;
      const resume = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route("**/admin/submissions/form.data*", async (route) => {
        if (route.request().method() !== "POST") return route.continue();
        const response = await route.fetch();
        await resume;
        await route.fulfill({ response });
      });
      const editing = "Private work after submission";
      try {
        await save.click();
        await field.fill(editing);
        if (scenario !== "creation") await expect(local).toBeVisible();
        if (!creating) {
          const clear = page.getByRole("button", {
            name: "Clear all local draft copies",
          });
          await clear.click();
          await acceptConfirm(page);
          await expect(clear).toBeHidden();
          await expect.poll(() => countDraftCopies(page)).toBe(0);
          if (returned) {
            await field.fill("Submitted form");
            await expect(local).toBeVisible();
          }
        }
      } finally {
        release();
      }
      if (creating) await expect(page).toHaveURL(/[?&]created=1(?:&|$)/);
      else
        await expect(
          page.getByText("Draft form saved.", { exact: true }),
        ).toBeVisible();
      await expect(save).toBeEnabled();
      if (returned) {
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        await page.reload();
        await expect(field).toHaveValue("Submitted form");
        await expect(checking).toBeHidden();
        await expect(
          page.getByText("Draft conflict", { exact: true }),
        ).toHaveCount(0);
        return;
      }
      await expect(field).toHaveValue(editing);
      if (scenario === "creation followed by a revert") {
        await field.fill("Submitted form");
        await expect(
          page.getByText("Saving recovery…", { exact: true }),
        ).toBeHidden();
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        await openWorkspaceForSignOut(page, "success", path);
        await expect(checking).toBeHidden();
        await expect(
          page.getByRole("button", { name: "Restore local edits" }),
        ).toHaveCount(0);
        return;
      }
      if (!creating) {
        await page.clock.install();
        await page.clock.fastForward(1100);
        await expect(
          page.getByText("Saving recovery…", { exact: true }),
        ).toBeHidden();
        await expect(local).toBeHidden();
        expect(await countDraftCopies(page)).toBe(0);
        await field.fill("An explicit new edit");
        await expect(local).toBeVisible();
        return;
      }
      await expect(local).toBeVisible();
      await expect.poll(() => countDraftCopies(page)).toBe(1);
      await page.reload();
      await page.getByRole("button", { name: "Restore local edits" }).click();
      await expect(field).toHaveValue(editing);
      await save.click();
      await expect(
        page.getByText("Draft form saved.", { exact: true }),
      ).toBeVisible();
      await expect.poll(() => countDraftCopies(page)).toBe(0);
      await openWorkspaceForSignOut(page, "success", path);
      await expect(checking).toBeHidden();
      await expect(
        page.getByRole("button", { name: "Restore local edits" }),
      ).toHaveCount(0);
    });
  }

  for (const kind of ["form", "resource"]) {
    for (const failed of [false, true]) {
      test(`creating a ${kind} retires only its submitted new copy${failed ? " after cleanup retry" : ""}`, async ({
        page,
      }) => {
        const form = kind === "form";
        const path = form
          ? "/admin/submissions/form?new=1"
          : "/admin/resources";
        const create = page.getByRole("button", {
          name: "New resource",
          exact: true,
        });
        const checking = page.getByText("Checking recovery…", { exact: true });
        const field = form
          ? page.getByLabel("Introduction")
          : page.locator("input[name=title]");
        const text = `New ${kind} ${crypto.randomUUID().slice(0, 8)}`;
        await openWorkspaceForSignOut(page, "success", path);
        if (!form) await create.click();
        await expect(field).toBeEditable();
        await expect(checking).toBeHidden();
        await field.fill(text);
        if (form) {
          await page.getByText("Form properties", { exact: true }).click();
          await page.locator("input[name=publicSlug]").fill("test-local-form");
        } else {
          await page.getByLabel("Page content").fill("An example resource");
        }
        await expect(
          page.getByText("Saved locally", { exact: true }),
        ).toBeVisible();
        expect(await countDraftCopies(page)).toBe(1);
        if (failed) {
          await failNextDraftDelete(page);
        }
        await page
          .getByRole("button", {
            name: form ? "Save draft" : "Save draft version",
            exact: true,
          })
          .click();
        await expect(page).toHaveURL(/[?&]created=1(?:&|$)/);
        await expect(field).toHaveValue(text);
        if (failed) {
          const warning = page.getByText(
            /previous browser copy could not be removed/,
          );
          await expect(warning).toBeVisible();
          expect(await countDraftCopies(page)).toBe(1);
          await page.getByRole("button", { name: "Retry recovery" }).click();
          await expect(warning).toBeHidden();
        }
        await expect.poll(() => countDraftCopies(page)).toBe(0);
        if (form) await openWorkspaceForSignOut(page, "success", path);
        else await create.click();
        await expect(field).not.toHaveValue(text);
        await expect(checking).toBeHidden();
        await expect(
          page.getByRole("button", { name: "Restore local edits" }),
        ).toHaveCount(0);
      });
    }
  }
});

test("sign-out preserves a newer warning recorded after its clear committed", async ({
  page,
  context,
}) => {
  const name = "program_cue_cleanup_pending";
  await context.addCookies([{ url: e2eOrigin, name, value: "prior" }]);
  await openWorkspaceForSignOut(page, "success");
  await page.evaluate(() => {
    // Simulate a later failure in a different tab between commit and completion.
    document.addEventListener(
      "program-cue-drafts-cleared",
      () => {
        // biome-ignore lint/suspicious/noDocumentCookie: Test the overlapping cleanup cookie write.
        document.cookie =
          "program_cue_cleanup_pending=later; Path=/; SameSite=Lax";
      },
      { once: true },
    );
  });
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/demo$/, { timeout: 10000 });
  expect((await context.cookies()).find((c) => c.name === name)?.value).toBe(
    "later",
  );
  await expect(
    page.getByText("Local draft copies may remain on this browser."),
  ).toBeVisible();
  await page.reload();
  await expect(
    page.getByRole("button", { name: "Clear all local draft copies" }),
  ).toBeVisible();
});

test("recovery retry saves the latest edit over the same editor's verified copy", async ({
  page,
}) => {
  await openWorkspaceForSignOut(page, "success", "/admin/submissions/form");
  await expect(
    page.getByText("Checking recovery…", { exact: true }),
  ).toBeHidden();
  const field = page.getByLabel("Introduction");
  await field.fill("First verified edit");
  await expect(page.getByText("Saved locally", { exact: true })).toBeVisible();
  await failNextDraftOpen(page);
  await field.fill("More recent edit");
  await expect(page.getByText("Draft storage unavailable")).toBeVisible();
  await page.getByRole("button", { name: "Retry recovery" }).click();
  await expect(page.getByText("Saved locally", { exact: true })).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Restore local edits" }).click();
  await expect(field).toHaveValue("More recent edit");
});

for (const existing of [false, true]) {
  test(`recovery detects a racing writer after reading ${existing ? "its own copy" : "an empty store"}`, async ({
    page,
    context,
  }) => {
    const path = "/admin/submissions/form";
    await openWorkspaceForSignOut(page, "success", path);
    await expect(
      page.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    const field = page.getByLabel("Introduction");
    if (existing) {
      await field.fill("Initial edit");
      await expect(
        page.getByText("Saved locally", { exact: true }),
      ).toBeVisible();
    }
    const other = await context.newPage();
    await other.addInitScript(() => {
      BroadcastChannel.prototype.postMessage = () => {};
    });
    await openWorkspaceForSignOut(other, "success", path);
    await expect(
      other.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    if (existing)
      await other.getByRole("button", { name: "Restore local edits" }).click();
    await failNextDraftOpen(page);
    await field.fill("Retry this text");
    await expect(page.getByText("Draft storage unavailable")).toBeVisible();
    // The second tab's edit commits between the retry's read and its write.
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 2000));
    await other.getByLabel("Introduction").fill("Newer concurrent text");
    await page.clock.fastForward(250);
    await page.getByRole("button", { name: "Retry recovery" }).click();
    await expect(
      page.getByText("Saving recovery…", { exact: true }),
    ).toBeVisible();
    await page.clock.fastForward(300);
    await expect(
      other.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    await page.clock.fastForward(400);
    await expect(
      page.getByText("Draft conflict", { exact: true }).first(),
    ).toBeVisible();
    await expect(field).toHaveValue("Retry this text");
    await page.getByRole("button", { name: "Restore local edits" }).click();
    await expect(field).toHaveValue("Newer concurrent text");
    await page.reload();
    await page.getByRole("button", { name: "Restore local edits" }).click();
    await expect(field).toHaveValue("Newer concurrent text");
  });
}

test("retry requires confirmation and works when BroadcastChannel is denied", async ({
  page,
  context,
}) => {
  await context.addCookies([
    { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
  ]);
  await page.addInitScript(() => {
    Object.defineProperty(window, "BroadcastChannel", {
      value: class {
        constructor() {
          throw new DOMException("Access denied", "SecurityError");
        }
      },
    });
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/sponsor");
  const button = page.getByRole("button", {
    name: "Clear all local draft copies",
  });
  await button.click();
  await expect(confirmDialog(page)).toContainText("every account and editor");
  await dismissConfirm(page);
  await expect(button).toBeFocused();
  expect(
    (await context.cookies()).some(
      (c) => c.name === "program_cue_cleanup_pending",
    ),
  ).toBe(true);
  await button.click();
  await acceptConfirm(page);
  await expect(button).toHaveCount(0);
  await expect(page.locator("#main")).toBeFocused();
  expect(errors).toEqual([]);
});

test("a timed-out cleanup retry returns keyboard focus to the retry control", async ({
  page,
  context,
}) => {
  await context.addCookies([
    { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
  ]);
  await openWorkspaceForSignOut(page, "success");
  const retry = page.getByRole("button", {
    name: "Clear all local draft copies",
  });
  await failNextDraftOpen(page);
  await retry.click();
  await expect(page.getByText(/Cleanup failed again/)).toBeVisible();
  await expect(confirmDialog(page)).toBeHidden();
  await expect(retry).toBeFocused();
  await retry.click();
  await expect(confirmDialog(page)).toBeVisible();
  await page.evaluate(delayNextRecoveryOpen);
  await acceptConfirm(page);
  await expect(page.getByText(/Cleanup failed again/)).toBeVisible();
  await expect(retry).toBeFocused();
});

async function blockCleanupCookieWrites(page: Page, onlyDeletion = false) {
  await page.evaluate((onlyDeletion) => {
    const cookie = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "cookie",
    );
    if (!cookie?.get || !cookie.set)
      throw new Error("Missing browser cookie API.");
    Object.defineProperty(document, "cookie", {
      get: cookie.get,
      set(value: string) {
        if (
          !value.startsWith("program_cue_cleanup_pending=") ||
          (onlyDeletion && !value.includes("Max-Age=0"))
        )
          cookie.set?.call(this, value);
      },
    });
  }, onlyDeletion);
}

for (const moment of ["retry", "confirmation", "pageshow"]) {
  test(`manual cleanup instructions survive silently blocked cookie reads at ${moment}`, async ({
    page,
    context,
  }) => {
    const name = "program_cue_cleanup_pending";
    await context.addCookies([{ url: e2eOrigin, name, value: "pending" }]);
    await page.goto("/admin/submissions/form");
    await page.locator("body[data-hydrated=true]").waitFor();
    await expect(
      page.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    await page.getByLabel("Introduction").fill("Unsaved work remains");
    await expect(
      page.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    const retry = page.getByRole("button", {
      name: "Clear all local draft copies",
    });
    await expect(retry).toBeVisible();
    if (moment === "confirmation") {
      await retry.click();
      await expect(confirmDialog(page)).toBeVisible();
    }
    await page.evaluate(() => {
      Object.defineProperty(document, "cookie", {
        get: () => "",
        set: () => {},
      });
    });
    if (moment === "retry") await retry.click();
    if (moment === "confirmation") await acceptConfirm(page);
    if (moment === "pageshow")
      await page.evaluate(() => window.dispatchEvent(new Event("pageshow")));
    await expect(
      page.getByText(/Clear site data for Program Cue/),
    ).toBeVisible();
    await expect(retry).toHaveCount(0);
    expect(await readStoredDrafts(page)).toContain("Unsaved work remains");
    expect((await context.cookies()).find((c) => c.name === name)?.value).toBe(
      "pending",
    );
  });
}
for (const moment of ["after rotation", "during deletion"]) {
  test(`cleanup keeps manual instructions when cookie reads stop ${moment}`, async ({
    page,
    context,
  }) => {
    const name = "program_cue_cleanup_pending";
    await context.addCookies([{ url: e2eOrigin, name, value: "pending" }]);
    await openWorkspaceForSignOut(page, "success");
    const retry = page.getByRole("button", {
      name: "Clear all local draft copies",
    });
    await retry.click();
    await expect(confirmDialog(page)).toBeVisible();
    await page.evaluate((moment) => {
      const cookie = Object.getOwnPropertyDescriptor(
        Document.prototype,
        "cookie",
      );
      if (!cookie?.get || !cookie.set)
        throw new Error("Missing browser cookie API.");
      let blocked = false;
      document.addEventListener(
        "program-cue-drafts-cleared",
        () => {
          if (moment === "after rotation") blocked = true;
        },
        { once: true },
      );
      Object.defineProperty(document, "cookie", {
        get() {
          return blocked ? "" : cookie.get?.call(this);
        },
        set(value: string) {
          if (
            value.startsWith("program_cue_cleanup_pending=") &&
            value.includes("Max-Age=0")
          )
            blocked = true;
          if (!blocked) cookie.set?.call(this, value);
        },
      });
    }, moment);
    await acceptConfirm(page);
    await expect(
      page.getByText(/Clear site data for Program Cue/),
    ).toBeVisible();
    await expect(retry).toHaveCount(0);
    const pending = (await context.cookies()).find((c) => c.name === name);
    expect(pending).toBeDefined();
    expect(pending?.value).not.toBe("pending");
  });
}
test("cleanup refuses a read-only retry cookie and reports blocked cookie removal", async ({
  page,
  context,
}) => {
  const name = "program_cue_cleanup_pending";
  await context.addCookies([{ url: e2eOrigin, name, value: "original" }]);
  await openWorkspaceForSignOut(page, "success");
  const retry = page.getByRole("button", {
    name: "Clear all local draft copies",
  });
  await blockCleanupCookieWrites(page);
  await retry.click();
  await acceptConfirm(page);
  await expect(page.getByText(/Cleanup failed again/)).toBeVisible();
  await expect(retry).toBeFocused();
  await page.reload();
  await blockCleanupCookieWrites(page, true);
  await retry.click();
  await acceptConfirm(page);
  await expect(retry).toHaveCount(0);
  await expect(page.getByText(/Clear site data for Program Cue/)).toBeVisible();
  const pending = (await context.cookies()).find(
    (cookie) => cookie.name === name,
  );
  expect(pending).toBeDefined();
  expect(pending?.value).not.toBe("original");
});

for (const denial of [
  "silent",
  "read error",
  "write error",
  "read-only",
] as const) {
  test(`sign-out with ${denial} cookie denial invalidates a stale cleanup confirmation`, async ({
    page,
    context,
  }) => {
    const name = "program_cue_cleanup_pending";
    await context.addCookies([{ url: e2eOrigin, name, value: "original" }]);
    await page.addInitScript(() =>
      Object.defineProperty(window, "BroadcastChannel", { value: undefined }),
    );
    await openWorkspaceForSignOut(page, "success");
    await page
      .getByRole("button", { name: "Clear all local draft copies" })
      .click();
    await expect(confirmDialog(page)).toBeVisible();
    const editing = await context.newPage();
    await openWorkspaceForSignOut(
      editing,
      "success",
      "/admin/submissions/form",
    );
    await expect(
      editing.getByText("Checking recovery…", { exact: true }),
    ).toBeHidden();
    const input = editing.getByLabel("Introduction");
    await input.fill("Earlier draft");
    await expect(
      editing.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    const signingOut = await context.newPage();
    await openWorkspaceForSignOut(signingOut, "success");
    await signingOut.evaluate((denial) => {
      const original = document.cookie;
      Object.defineProperty(document, "cookie", {
        get() {
          if (denial === "read error")
            throw new DOMException("Cookie reads blocked", "SecurityError");
          return denial === "silent" ? "" : original;
        },
        set() {
          if (denial === "write error")
            throw new DOMException("Cookie writes blocked", "SecurityError");
        },
      });
    }, denial);
    await signingOut.getByRole("button", { name: "Sign out" }).click();
    await expect(signingOut).toHaveURL(/\/demo$/);
    expect(await countDraftCopies(editing)).toBe(0);
    await input.fill("Later draft after sign-out");
    await expect(
      editing.getByText("Saved locally", { exact: true }),
    ).toBeVisible();
    await acceptConfirm(page);
    await expect(page.getByText(/Cleanup failed again/)).toBeVisible();
    expect(await readStoredDrafts(page)).toContain(
      "Later draft after sign-out",
    );
  });
}

test("sign-out invalidates an open cleanup confirmation even if cookie deletion is blocked", async ({
  page,
  context,
}) => {
  const name = "program_cue_cleanup_pending";
  await context.addCookies([{ url: e2eOrigin, name, value: "original" }]);
  const signingOut = await context.newPage();
  const editing = await context.newPage();
  await openWorkspaceForSignOut(signingOut, "success");
  await blockCleanupCookieWrites(signingOut, true);
  await openWorkspaceForSignOut(editing, "success", "/admin/submissions/form");
  await page.addInitScript(() => {
    Object.defineProperty(window, "BroadcastChannel", { value: undefined });
  });
  await openWorkspaceForSignOut(page, "success");
  await page
    .getByRole("button", { name: "Clear all local draft copies" })
    .click();
  await expect(confirmDialog(page)).toBeVisible();
  await signingOut.getByRole("button", { name: "Sign out" }).click();
  await expect(signingOut).toHaveURL(/\/demo$/);
  const pending = (await context.cookies()).find((c) => c.name === name);
  expect(pending).toBeDefined();
  expect(pending?.value).not.toBe("original");
  await editing.getByLabel("Introduction").fill("Newer text");
  await expect(
    editing.getByText("Saved locally", { exact: true }),
  ).toBeVisible();
  await acceptConfirm(page);
  expect(await countDraftCopies(page)).toBe(1);
});

for (const action of ["sign-out", "retry"]) {
  test(`manual cleanup instructions appear when UUID generation is unavailable during ${action}`, async ({
    page,
    context,
  }) => {
    const errors: Error[] = [];
    page.on("pageerror", (error) => errors.push(error));
    if (action === "retry")
      await context.addCookies([
        { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
      ]);
    await openWorkspaceForSignOut(page, "success");
    const retry = page.getByRole("button", {
      name: "Clear all local draft copies",
    });
    if (action === "retry") {
      await retry.click();
      await expect(confirmDialog(page)).toBeVisible();
    }
    await page.evaluate(() => {
      Object.defineProperty(crypto, "randomUUID", { value: undefined });
    });
    if (action === "retry") await acceptConfirm(page);
    else {
      await page.getByRole("button", { name: "Sign out" }).click();
      await expect(page).toHaveURL(/\/demo$/);
    }
    await expect(
      page.getByText(/Clear site data for Program Cue/),
    ).toBeVisible();
    await expect(retry).toHaveCount(0);
    expect(errors).toEqual([]);
  });
}

test("manual cleanup instructions survive a sign-out error when warning cookies are blocked", async ({
  page,
}) => {
  await openWorkspaceForSignOut(page, "rejected");
  await blockCleanupCookieWrites(page);
  await page.route(/\/sign-out(?:\.data)?(?:\?|$)/u, (route) =>
    route.fulfill({ status: 503, body: "Unavailable" }),
  );
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(
    page.getByRole("heading", { name: "Temporarily unavailable" }),
  ).toBeVisible();
  await expect(
    page.getByText("Local draft copies may remain on this browser."),
  ).toBeVisible();
  await expect(page.getByText(/Clear site data for Program Cue/)).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Clear all local draft copies" }),
  ).toHaveCount(0);
});

test("an edit made before the first recovery check cannot undo cleanup in another tab", async ({
  page,
  context,
}) => {
  await context.addCookies([
    { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
  ]);
  const other = await context.newPage();
  await openWorkspaceForSignOut(other, "success");
  await other.evaluate(() => {
    BroadcastChannel.prototype.postMessage = () => {};
  });
  await page.addInitScript(delayNextRecoveryOpen);
  await page.goto("/admin/submissions/form");
  await page.locator("body[data-hydrated=true]").waitFor();
  await page
    .getByLabel("Introduction")
    .fill("Private edit while opening storage");
  await expect(
    page.getByText("Checking recovery…", { exact: true }),
  ).toBeVisible();
  const button = other.getByRole("button", {
    name: "Clear all local draft copies",
  });
  await button.click();
  await acceptConfirm(other);
  await expect(button).toHaveCount(0);
  await page.evaluate(() => window.dispatchEvent(new Event("resume-recovery")));
  await expect(
    page.getByText(/You edited before the recovery check finished/),
  ).toBeVisible();
  await page.clock.install();
  await page.clock.fastForward(1500);
  expect(await countDraftCopies(page)).toBe(0);

  // Sign-out while the explicit retry is still opening storage also
  // invalidates its authorisation, even when notifications are missed.
  await page.evaluate(delayNextRecoveryOpen);
  const retry = page.getByRole("button", { name: "Retry recovery" });
  await retry.click();
  await other.getByRole("button", { name: "Sign out" }).click();
  await expect(other).toHaveURL(/\/demo$/);
  await page.evaluate(() => window.dispatchEvent(new Event("resume-recovery")));
  await expect(
    page.getByText(/Local copies were cleared during recovery/),
  ).toBeVisible();
  await page.clock.fastForward(1500);
  expect(await countDraftCopies(page)).toBe(0);
  await retry.click();
  await expect(page.getByText("Saved locally", { exact: true })).toBeVisible();
  expect(await countDraftCopies(page)).toBe(1);
});

test("a save queued behind cleanup cannot restore a deleted draft", async ({
  page,
  context,
}) => {
  await context.addCookies([
    { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
  ]);
  await page.goto("/admin/submissions/form");
  await page.locator("body[data-hydrated=true]").waitFor();
  await expect(
    page.getByText("Checking recovery…", { exact: true }),
  ).toHaveCount(0);
  const introduction = page.getByLabel("Introduction");
  await introduction.fill("First local edit");
  await expect(page.getByText("Saved locally", { exact: true })).toBeVisible();

  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 2000));
  await introduction.fill("An edit scheduled before cleanup");
  const button = page.getByRole("button", {
    name: "Clear all local draft copies",
  });
  await button.click();
  // Let the confirmation read the generation before blocking writes.
  await expect(confirmDialog(page)).toBeVisible();
  // Hold a real writer ahead of the clear and autosave. Release it once
  // both transactions are queued, independently of tab notifications.
  const queue = await page.evaluateHandle(async () => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const open = indexedDB.open("program-cue-draft-recovery", 3);
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    let count = 0;
    const store = db
      .transaction("snapshots", "readwrite")
      .objectStore("snapshots");
    const hold = () => {
      if (count < 2) store.get("hold").onsuccess = hold;
      else db.close();
    };
    hold();
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args) {
      const tx = transaction.apply(this, args);
      if (this.name === db.name && tx.mode === "readwrite") count++;
      return tx;
    };
    BroadcastChannel.prototype.postMessage = () => {};
    return () => count;
  });
  await acceptConfirm(page);
  await expect.poll(() => queue.evaluate((count) => count())).toBe(1);
  await page.clock.fastForward(750);
  await expect.poll(() => queue.evaluate((count) => count())).toBe(2);
  await expect(button).toHaveCount(0);
  expect(await countDraftCopies(page)).toBe(0);
  await page.reload();
  await page.locator("body[data-hydrated=true]").waitFor();
  await expect(
    page.getByRole("button", { name: "Restore local edits" }),
  ).toHaveCount(0);
});

test("same-tab cleanup clears saved status even without a notification channel", async ({
  page,
  context,
}) => {
  await context.addCookies([
    { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
  ]);
  await openWorkspaceForSignOut(page, "success", "/admin/submissions/form");
  await expect(
    page.getByText("Checking recovery…", { exact: true }),
  ).toHaveCount(0);
  const introduction = page.getByLabel("Introduction");
  await introduction.fill("Before local cleanup");
  const saved = page.getByText("Saved locally", { exact: true });
  await expect(saved).toBeVisible();
  // The writer needs a channel to initialize. Deny a new channel for the
  // cleanup broadcast so this editor must observe the same-document event.
  await page.evaluate(() => {
    Object.defineProperty(window, "BroadcastChannel", { value: undefined });
  });
  await page
    .getByRole("button", { name: "Clear all local draft copies" })
    .click();
  await acceptConfirm(page);
  await expect(saved).toHaveCount(0);
  expect(await countDraftCopies(page)).toBe(0);
  await introduction.fill("Updated after cleanup");
  await expect(saved).toBeVisible();
  expect(await countDraftCopies(page)).toBe(1);
});

test("a stale recovery prompt cannot discard another editor's newer copy", async ({
  page,
  context,
}) => {
  await context.addCookies([
    { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
  ]);
  await openWorkspaceForSignOut(page, "success", "/admin/submissions/form");
  await expect(
    page.getByText("Checking recovery…", { exact: true }),
  ).toHaveCount(0);
  const title = page.getByLabel("Introduction");
  await title.fill("Original content");
  await expect(page.getByText("Saved locally", { exact: true })).toBeVisible();
  const other = await context.newPage();
  await other.addInitScript(() => {
    BroadcastChannel.prototype.postMessage = () => {};
  });
  await openWorkspaceForSignOut(other, "success");
  const cleanup = other.getByRole("button", {
    name: "Clear all local draft copies",
  });
  await cleanup.click();
  await acceptConfirm(other);
  await expect(cleanup).toHaveCount(0);
  await openWorkspaceForSignOut(other, "success", "/admin/submissions/form");
  await expect(
    other.getByText("Checking recovery…", { exact: true }),
  ).toHaveCount(0);
  const newer = other.getByLabel("Introduction");
  await newer.fill("Newer copy");
  const saved = other.getByText("Saved locally", { exact: true });
  await expect(saved).toBeVisible();
  await title.fill("Edit in stale tab");
  const retry = page.getByRole("button", { name: "Retry recovery" });
  await expect(retry).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Discard browser copy" }),
  ).toHaveCount(0);
  await retry.click();
  const discard = page.getByRole("button", { name: "Discard recovery copy" });
  await expect(discard).toBeVisible();
  await newer.fill("Replacement copy");
  await expect(saved).toBeVisible();
  await discard.click();
  await expect(page.getByText(/The browser copy changed/)).toBeVisible();
  await other.reload();
  await other.getByRole("button", { name: "Restore local edits" }).click();
  await expect(newer).toHaveValue("Replacement copy");
});

test("a blocked pruning transaction times out without uncaught errors", async ({
  page,
  context,
}) => {
  const other = await context.newPage();
  await openWorkspaceForSignOut(other, "success", "/admin/submissions/form");
  await expect(
    other.getByText("Checking recovery…", { exact: true }),
  ).toBeHidden();
  const release = await holdDraftTransaction(other);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await openWorkspaceForSignOut(page, "success", "/admin/submissions/form");
  const retry = page.getByRole("button", { name: "Retry recovery" });
  await expect(retry).toBeVisible({ timeout: 8000 });
  await release.evaluate((resume) => resume());
  await retry.click();
  await expect(retry).toBeHidden();
  expect(errors).toEqual([]);
});

test("a missed cleanup notification offers explicit recovery for the first new edit", async ({
  page,
  context,
}) => {
  await context.addCookies([
    { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
  ]);
  await page.goto("/admin/submissions/form");
  await page.locator("body[data-hydrated=true]").waitFor();
  await expect(
    page.getByText("Checking recovery…", { exact: true }),
  ).toHaveCount(0);
  const introduction = page.getByLabel("Introduction");
  await introduction.fill("Private text before cleanup");
  const saved = page.getByText("Saved locally", { exact: true });
  await expect(saved).toBeVisible();
  const other = await context.newPage();
  await openWorkspaceForSignOut(other, "success");
  const held = await other.evaluateHandle(() => {
    const post = BroadcastChannel.prototype.postMessage;
    let message: { name: string; data: unknown } | undefined;
    BroadcastChannel.prototype.postMessage = function (data) {
      if (data?.type === "clear_all") {
        message = { name: this.name, data };
        BroadcastChannel.prototype.postMessage = post;
      } else post.call(this, data);
    };
    return () => {
      if (!message) throw new Error("Missing browser cleanup notification.");
      return message;
    };
  });
  const button = other.getByRole("button", {
    name: "Clear all local draft copies",
  });
  await button.click();
  await acceptConfirm(other);
  await expect(button).toHaveCount(0);
  await introduction.fill("One edit after cleanup");
  await expect(
    page.getByText(/Local copies were cleared while this editor was open/),
  ).toBeVisible();
  await expect(saved).toBeHidden();
  expect(await countDraftCopies(page)).toBe(0);
  const message = await held.evaluate((read) => read());
  const deliver = () =>
    page.evaluate(({ name, data }) => {
      // Listen after the application so the test waits for delivery.
      return new Promise<void>((resolve) => {
        const listener = new BroadcastChannel(name);
        listener.onmessage = () => {
          listener.close();
          resolve();
        };
        const sender = new BroadcastChannel(name);
        sender.postMessage(data);
        sender.close();
      });
    }, message);
  await deliver();
  const retry = page.getByRole("button", { name: "Retry recovery" });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(saved).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Restore local edits" }).click();
  await expect(introduction).toHaveValue("One edit after cleanup");

  // A second cleanup supersedes the first. Its new writes must survive
  // a stale notification from the earlier clear.
  await context.addCookies([
    { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
  ]);
  await other.reload();
  await button.click();
  await acceptConfirm(other);
  await expect(button).toHaveCount(0);
  await expect(page.getByText("Restored draft", { exact: true })).toBeHidden();
  await introduction.fill("First edit after the second clear");
  await expect(saved).toBeVisible();
  await deliver();
  await introduction.fill("Updated after an obsolete notification");
  await expect
    .poll(() => readStoredDrafts(page))
    .toContain("Updated after an obsolete notification");
  await expect(retry).toBeHidden();
});

test("a missed cleanup with a replacement copy keeps cleared text out of storage after discard", async ({
  page,
  context,
}) => {
  await context.addCookies([
    { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
  ]);
  const path = "/admin/submissions/form";
  await openWorkspaceForSignOut(page, "success", path);
  await expect(
    page.getByText("Checking recovery…", { exact: true }),
  ).toBeHidden();
  const introduction = page.getByLabel("Introduction");
  await introduction.fill("Private text before cleanup");
  const saved = page.getByText("Saved locally", { exact: true });
  await expect(saved).toBeVisible();
  const other = await context.newPage();
  await openWorkspaceForSignOut(other, "success");
  await other.evaluate(() => {
    BroadcastChannel.prototype.postMessage = () => {};
  });
  const cleanup = other.getByRole("button", {
    name: "Clear all local draft copies",
  });
  await cleanup.click();
  await acceptConfirm(other);
  await expect(cleanup).toBeHidden();
  expect(await countDraftCopies(page)).toBe(0);
  await expect(saved).toBeVisible();
  await openWorkspaceForSignOut(other, "success", path);
  await expect(
    other.getByText("Checking recovery…", { exact: true }),
  ).toBeHidden();
  await other.getByLabel("Introduction").fill("Replacement from another tab");
  await expect(other.getByText("Saved locally", { exact: true })).toBeVisible();
  await page.clock.install();
  const discard = page.getByRole("button", { name: "Discard recovery copy" });
  await discard.click();
  await expect(discard).toBeHidden();
  await page.clock.fastForward(1500);
  await other.reload();
  await other.locator("body[data-hydrated=true]").waitFor();
  expect(await countDraftCopies(other)).toBe(0);
  await expect(introduction).toHaveValue("Private text before cleanup");
  await introduction.fill("New work after discard");
  await expect(saved).toBeVisible();
  expect(await readStoredDrafts(page)).toContain("New work after discard");
});

test("clearing conflicting browser drafts pauses autosave until a new edit", async ({
  page,
  context,
}) => {
  await context.addCookies([
    { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
  ]);
  await page.goto("/admin/submissions/form");
  await page.locator("body[data-hydrated=true]").waitFor();
  await expect(
    page.getByText("Checking recovery…", { exact: true }),
  ).toHaveCount(0);
  const introduction = page.getByLabel("Introduction");
  await introduction.fill("Unsaved first version");
  await expect(page.getByText("Saved locally", { exact: true })).toBeVisible();

  const other = await context.newPage();
  await other.goto("/admin/submissions/form");
  const otherIntroduction = other.getByLabel("Introduction");
  await other.getByRole("button", { name: "Restore local edits" }).click();
  await expect(otherIntroduction).toHaveValue("Unsaved first version");
  await otherIntroduction.fill("Unsaved second version");
  await expect(other.getByText("Saved locally", { exact: true })).toBeVisible();
  const conflict = page.getByText("Draft conflict", { exact: true }).first();
  await expect(conflict).toBeVisible();

  await page.clock.install();
  await page
    .getByRole("button", { name: "Clear all local draft copies" })
    .click();
  await acceptConfirm(page);
  await expect(conflict).toBeHidden();
  await expect(introduction).toHaveValue("Unsaved first version");
  await page.clock.fastForward(1500);
  // Inspect the shared database after the first tab's debounce has elapsed.
  await other.reload();
  await other.locator("body[data-hydrated=true]").waitFor();
  await expect(
    other.getByText("Checking recovery…", { exact: true }),
  ).toHaveCount(0);
  expect(await countDraftCopies(other)).toBe(0);
  await otherIntroduction.fill("Fresh draft from the other tab");
  await expect(other.getByText("Saved locally", { exact: true })).toBeVisible();
  const discard = page.getByRole("button", { name: "Discard recovery copy" });
  await discard.click();
  await expect(discard).toBeHidden();
  await expect(introduction).toHaveValue("Unsaved first version");
  await page.clock.fastForward(1500);
  await expect(page.getByText("Saved locally", { exact: true })).toBeHidden();
  await other.reload();
  await other.locator("body[data-hydrated=true]").waitFor();
  expect(await countDraftCopies(other)).toBe(0);
  await introduction.fill("Newer edits");
  await expect(page.getByText("Saved locally", { exact: true })).toBeVisible();
  await other.getByRole("button", { name: "Restore local edits" }).click();
  await expect(otherIntroduction).toHaveValue("Newer edits");
});

test("a delayed retry cannot clear a draft saved after another tab completed cleanup", async ({
  page,
  context,
}) => {
  await context.addCookies([
    { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
  ]);
  const fast = await context.newPage();
  const button = (tab: Page) =>
    tab.getByRole("button", { name: "Clear all local draft copies" });
  for (const tab of [page, fast]) {
    await tab.goto("/sponsor");
    await button(tab).click();
    await expect(confirmDialog(tab)).toBeVisible();
  }
  // Hold just this tab's open request until the other retry is complete.
  const resume = await page.evaluateHandle(() => {
    const delayed = new EventTarget();
    const open = indexedDB.open.bind(indexedDB);
    Object.defineProperty(indexedDB, "open", { value: () => delayed });
    return async () => {
      const database = () =>
        new Promise<IDBDatabase>((resolve, reject) => {
          const request = open("program-cue-draft-recovery", 3);
          request.onsuccess = () => resolve(request.result);
          request.onerror = () => reject(request.error);
        });
      const writer = await database();
      const reader = await database();
      await new Promise<void>((resolve, reject) => {
        const tx = writer.transaction("snapshots", "readwrite");
        tx.objectStore("snapshots").put({ key: "newer-draft" });
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
      Object.assign(delayed, { result: writer });
      delayed.dispatchEvent(new Event("success"));
      // The retry resumes on the next microtask. Queue the read behind its transaction.
      await Promise.resolve();
      const read = reader
        .transaction("snapshots")
        .objectStore("snapshots")
        .get("newer-draft");
      reader.close();
      return new Promise<boolean>((resolve, reject) => {
        read.onsuccess = () => resolve(Boolean(read.result));
        read.onerror = () => reject(read.error);
      });
    };
  });
  await acceptConfirm(page);
  await acceptConfirm(fast);
  await expect(button(fast)).toHaveCount(0);
  const survived = await resume.evaluate((release) => release());
  expect(survived).toBe(true);
});

test("another tab reads the rotated cleanup cookie before retirement", async ({
  page,
  context,
}) => {
  await context.addCookies([
    { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
  ]);
  const other = await context.newPage();
  const retry = (tab: Page) =>
    tab.getByRole("button", { name: "Clear all local draft copies" });
  for (const tab of [page, other]) {
    await openWorkspaceForSignOut(tab, "success", "/admin/command");
    await expect(retry(tab)).toBeVisible();
  }
  // The generation notification may arrive while the rotated ID is still
  // present. The next cookie read sees the actual retirement.
  await other.evaluate(() => {
    const cookie = Object.getOwnPropertyDescriptor(
      Document.prototype,
      "cookie",
    )!;
    Object.defineProperty(document, "cookie", {
      configurable: true,
      get() {
        Reflect.deleteProperty(document, "cookie");
        document.body.dataset.sawRotation = "true";
        return "program_cue_cleanup_pending=rotated";
      },
      set: cookie.set,
    });
  });
  await retry(page).click();
  await acceptConfirm(page);
  await expect(retry(page)).toBeHidden();
  await expect(other.locator("body")).toHaveAttribute(
    "data-saw-rotation",
    "true",
  );
  await expect(retry(other)).toBeHidden({ timeout: 3000 });
});

test("successful draft cleanup retires the retry in other tabs and protects newer drafts", async ({
  page,
  context,
}) => {
  await context.addCookies([
    { url: e2eOrigin, name: "program_cue_cleanup_pending", value: "1" },
  ]);
  const other = await context.newPage();
  const missed = await context.newPage();
  // Even if cross-tab notification is unavailable, the retry must recheck the cookie.
  await missed.addInitScript(() => {
    Object.defineProperty(window, "BroadcastChannel", { value: undefined });
  });
  const retry = (tab: Page) =>
    tab.getByRole("button", { name: "Clear all local draft copies" });
  for (const tab of [page, other, missed]) {
    await tab.goto("/admin/command");
    await expect(retry(tab)).toBeVisible();
  }
  await retry(other).click();
  await expect(confirmDialog(other)).toBeVisible();
  await retry(page).click();
  await acceptConfirm(page);
  await expect(retry(page)).toHaveCount(0);
  await expect(retry(other)).toHaveCount(0);
  await expect(confirmDialog(other)).toBeHidden();
  await expect(other.locator("#main")).toBeFocused();

  await page.goto("/admin/submissions/form");
  await page.locator("body[data-hydrated=true]").waitFor();
  await expect(
    page.getByText("Checking recovery…", { exact: true }),
  ).toHaveCount(0);
  const introduction = page.getByLabel("Introduction");
  const newer = `Newer draft ${Date.now()}`;
  await introduction.fill(newer);
  await expect(page.getByText("Saved locally", { exact: true })).toBeVisible();
  await retry(missed).click();
  await expect(retry(missed)).toHaveCount(0);
  await page.reload();
  await page.getByRole("button", { name: "Restore local edits" }).click();
  await expect(introduction).toHaveValue(newer);
});

test("administrators can retry pending draft cleanup below fixed navigation", async ({
  page,
}) => {
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await page.context().addCookies([
      {
        name: "program_cue_cleanup_pending",
        value: "1",
        url: e2eOrigin,
      },
    ]);
    await page.goto("/admin/command");
    const warning = page
      .getByRole("alert")
      .filter({ hasText: "Local draft copies may remain" });
    await expect(warning).toBeVisible();
    const topbar = await page.locator(".topbar").boundingBox();
    const alertBox = await warning.boundingBox();
    if (!topbar || !alertBox)
      throw new Error("Missing admin navigation or warning.");
    expect(alertBox.y).toBeGreaterThanOrEqual(topbar.y + topbar.height);
    expect(alertBox.x).toBeGreaterThanOrEqual(topbar.x);
    expect(alertBox.x + alertBox.width).toBeLessThanOrEqual(width);
    await warning
      .getByRole("button", { name: "Clear all local draft copies" })
      .click();
    await acceptConfirm(page);
    await expect(warning).toHaveCount(0);
    expect(
      (await page.context().cookies()).some(
        (c) => c.name === "program_cue_cleanup_pending",
      ),
    ).toBe(false);
  }
});

test("closing the account menu during stalled cleanup still sends one sign-out", async ({
  page,
}) => {
  await openWorkspaceForSignOut(page, "stalled", "/admin/command");
  const requests: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST")
      requests.push(new URL(request.url()).pathname);
  });
  await page.getByRole("button", { name: "Open account menu" }).click();
  await page.getByRole("button", { name: /Browse anonymously/ }).click();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Account" })).toBeHidden();
  await expect(page).toHaveURL(/\/demo$/, { timeout: 10000 });
  expect(
    requests.filter((path) => /^\/sign-out(?:\.data)?$/.test(path)),
  ).toHaveLength(1);
  expect(
    (await page.context().cookies()).some(
      (c) => c.name === "program_cue_demo_identity",
    ),
  ).toBe(false);
  await expect(
    page.getByText("Local draft copies may remain on this browser."),
  ).toBeVisible();
});

for (const mode of ["success", "rejected", "stalled"] as const) {
  test(`workspace sign-out completes when draft cleanup is ${mode}`, async ({
    page,
  }) => {
    await openWorkspaceForSignOut(page, mode);
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/demo$/, { timeout: 10000 });
    expect(
      (await page.context().cookies()).some(
        (c) => c.name === "program_cue_demo_identity",
      ),
    ).toBe(false);
    const warning = page.getByText(
      "Local draft copies may remain on this browser.",
    );
    if (mode !== "success") {
      await expect(warning).toBeVisible();
      await page.reload();
      await expect(warning).toBeVisible();
      await page
        .getByRole("button", { name: "Clear all local draft copies" })
        .click();
      await acceptConfirm(page);
    }
    await expect(warning).toHaveCount(0);
  });
}

test("framework sign-out failures report the active session alongside a cleanup error", async ({
  page,
}) => {
  await openWorkspaceForSignOut(page, "rejected");
  // Exercise the real route and its framework-encoded failure in the demo
  // Worker without signing out. A rejected method must reach the boundary.
  await page.route(
    /\/sign-out\.data(?:\?|$)/u,
    async (route) => {
      const response = await route.fetch({ method: "PATCH" });
      expect(response.status()).toBe(405);
      expect(response.headers()["x-remix-response"]).toBe("yes");
      await route.fulfill({ response });
    },
    { times: 1 },
  );
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(
    page.getByText(/Your session may still be active/),
  ).toBeVisible();
  await expect(
    page.getByText("Local draft copies may remain on this browser."),
  ).toBeVisible();
  expect(
    (await page.context().cookies()).some(
      (c) => c.name === "program_cue_demo_identity",
    ),
  ).toBe(true);
  const retry = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      new URL(request.url()).pathname === "/sign-out.data",
  );
  await page.getByRole("button", { name: "Try signing out again" }).click();
  expect(
    new URLSearchParams((await retry).postData() ?? "").get("returnTo"),
  ).toBe("/sponsor");
  await expect(page).toHaveURL(/\/demo$/);
});

for (const mode of ["success", "rejected"] as const) {
  test(`server sign-out failure remains visible when local cleanup is ${mode}`, async ({
    page,
  }) => {
    await openWorkspaceForSignOut(page, mode);
    let attempts = 0;
    await page.route(/\/sign-out(?:\.data)?(?:\?|$)/u, async (route) => {
      attempts += 1;
      await route.fulfill({ status: 503, body: "Unavailable" });
    });
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(
      page.getByRole("heading", { name: "Temporarily unavailable" }),
    ).toBeVisible();
    expect(attempts).toBe(1);
    expect(
      (await page.context().cookies()).some(
        (c) => c.name === "program_cue_demo_identity",
      ),
    ).toBe(true);
    await expect(
      page.getByText("Local draft copies may remain on this browser."),
    ).toHaveCount(mode === "rejected" ? 1 : 0);
  });
}
