import { expect, test } from "@playwright/test";

test("a per-response CSP nonce authorises hydration without inline-script fallback", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.addInitScript(() => {
    const violations: string[] = [];
    Object.assign(window, { __programCueCspViolations: violations });
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(`${event.effectiveDirective}:${event.blockedURI}`);
    });
  });

  const response = await page.goto("/admin/review");
  expect(response?.ok()).toBe(true);
  await page.locator("body[data-hydrated='true']").waitFor();

  const policy = response?.headers()["content-security-policy"] ?? "";
  const nonce = policy.match(/script-src[^;]*'nonce-([A-Za-z0-9_-]+)'/u)?.[1];
  expect(nonce).toMatch(/^[A-Za-z0-9_-]{16,128}$/u);
  expect(policy).not.toContain("script-src 'self' 'unsafe-inline'");
  expect(policy).toContain("script-src-attr 'none'");
  const styleNonce = await page
    .locator('meta[property="csp-nonce"]')
    .evaluate((el) => (el as HTMLMetaElement).nonce);
  expect(styleNonce).toMatch(/^[A-Za-z0-9_-]{16,128}$/u);
  expect(styleNonce).not.toBe(nonce);
  expect(policy).toContain(`style-src 'self' 'nonce-${styleNonce}'`);
  expect(policy).not.toContain("'unsafe-inline'");
  expect(policy).not.toContain("require-trusted-types-for 'script'");

  const inlineNonces = await page
    .locator("script:not([src])")
    .evaluateAll((scripts) =>
      scripts.map((script) => (script as HTMLScriptElement).nonce),
    );
  expect(inlineNonces.length).toBeGreaterThan(0);
  expect(new Set(inlineNonces)).toEqual(new Set([nonce]));

  // Opening a modal injects Radix's scroll-lock sheet after hydration.
  await page.getByRole("button", { name: "Open account menu" }).click();
  await expect(page.getByRole("dialog", { name: "Account" })).toBeVisible();
  await expect(page.locator("body")).toHaveCSS("overflow", "hidden");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("dialog", { name: "Account" })).toBeHidden();
  await expect(page.locator("body")).not.toHaveCSS("overflow", "hidden");

  const violations = await page.evaluate(
    () =>
      (
        window as typeof window & {
          __programCueCspViolations?: string[];
        }
      ).__programCueCspViolations ?? [],
  );
  // Playwright's injected selector/evaluation utility probes `eval`; the CSP
  // correctly blocks that probe. It is not application script execution.
  expect(
    violations.filter((violation) => violation !== "script-src:eval"),
  ).toEqual([]);
  expect(pageErrors).toEqual([]);

  const nextResponse = await page.request.get("/admin/review");
  const nextPolicy = nextResponse.headers()["content-security-policy"] ?? "";
  const nextNonce = nextPolicy.match(
    /script-src[^;]*'nonce-([A-Za-z0-9_-]+)'/u,
  )?.[1];
  expect(nextNonce).toMatch(/^[A-Za-z0-9_-]{16,128}$/u);
  expect(nextNonce).not.toBe(nonce);
});

test("conditional embed navigation retains the cached representation nonce", async ({
  page,
}) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await page.addInitScript(() => {
    const violations: string[] = [];
    Object.assign(window, { __programCueCspViolations: violations });
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(`${event.effectiveDirective}:${event.blockedURI}`);
    });
  });

  const sessionsUrl = "/embed/future-of-events-2027/sessions";
  for (const path of [
    sessionsUrl,
    "/embed/future-of-events-2027/speakers",
    sessionsUrl,
  ]) {
    const response = await page.goto(path);
    expect(response?.ok(), `${path} should load`).toBe(true);
    await page.locator("body[data-hydrated='true']").waitFor();
  }

  const violations = await page.evaluate(
    () =>
      (
        window as typeof window & {
          __programCueCspViolations?: string[];
        }
      ).__programCueCspViolations ?? [],
  );
  expect(
    violations.filter((violation) => violation !== "script-src:eval"),
  ).toEqual([]);
  expect(pageErrors).toEqual([]);
});

test("the API theme and app layouts use authorised styles only", async ({
  page,
}) => {
  await page.addInitScript(() => {
    document.addEventListener("securitypolicyviolation", (event) => {
      if (event.effectiveDirective.startsWith("style-src"))
        document.documentElement.dataset.blockedStyle =
          event.effectiveDirective;
    });
  });
  for (const path of [
    "/admin/schedule",
    "/admin/resources",
    "/admin/site",
    "/admin/submissions/form",
    "/api/docs",
    "/api/docs#POST/api/v1/events/{eventId}/sessions/direct",
  ]) {
    await page.goto(path);
    await page.locator("body[data-hydrated=true]").waitFor();
    if (path.startsWith("/api/docs")) {
      if (path.includes("#")) {
        const sample = page
          .locator("code.hljs:has(> .line:nth-child(10))")
          .first();
        await expect(sample).toHaveCSS("--line-digits", "2");
        const widths = await sample.evaluate((code) =>
          Array.from(code.querySelectorAll(":scope > .line"), (line) =>
            Number.parseFloat(getComputedStyle(line, "::before").width),
          ),
        );
        expect(widths.length).toBeGreaterThanOrEqual(10);
        // Browser text metrics can round a two-character width by 1/64px.
        expect(Math.abs(widths[0] - widths[9])).toBeLessThan(0.5);
      }
      await expect(
        page.getByRole("button", { name: "Download OpenAPI document as JSON" }),
      ).toBeVisible();
      await expect(
        page.locator("button.scalar-code-copy").first(),
      ).toHaveAttribute("aria-label", "Copy code");
    } else if (path === "/admin/resources" || path === "/admin/site") {
      await expect(
        page.locator("style[data-tiptap-style]").first(),
      ).toBeAttached();
    } else {
      await expect(page.locator("style[nonce]").first()).toBeAttached();
    }
    expect(
      await page.locator("html").getAttribute("data-blocked-style"),
      path,
    ).toBeNull();
    expect(
      await page.evaluate(() =>
        Array.from(document.querySelectorAll("style")).every((sheet) =>
          Boolean(sheet.sheet),
        ),
      ),
      path,
    ).toBe(true);
  }
  // An unrelated declaration must still be rejected even on the API page.
  await page.evaluate(() => {
    const sample = document.createElement("span");
    sample.setAttribute("style", "display:none");
    document.body.appendChild(sample);
  });
  await expect(page.locator("html")).toHaveAttribute(
    "data-blocked-style",
    "style-src-attr",
  );
});
