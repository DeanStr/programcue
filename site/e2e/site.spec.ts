import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";

import { PUBLISHED_PAGES as SITE_PAGES } from "../published-pages";

const PUBLISHED_PAGES = SITE_PAGES.map((page) => page.path);

async function openReady(page: Page, path: string) {
  const response = await page.goto(path);
  expect(response?.status(), `${path} should answer successfully`).toBe(200);
  await page.evaluate(() => document.fonts.ready);
}

async function expectContained(page: Page, label: string) {
  const dimensions = await page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(
    dimensions.scrollWidth,
    `${label} should not overflow the viewport`,
  ).toBeLessThanOrEqual(dimensions.clientWidth);
}

test("published pages and the account journey are reachable", {
  tag: "@single-viewport",
}, async ({ page }) => {
  for (const path of PUBLISHED_PAGES) {
    await openReady(page, path);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  }

  await openReady(page, "/");
  await expect(
    page.getByRole("link", { name: "Request organiser access" }).first(),
  ).toHaveAttribute(
    "href",
    "mailto:support@programcue.com?subject=Organiser%20access",
  );
  const accountAction = page.getByRole("link", { name: "Sign in" }).first();
  await expect(accountAction).toHaveAttribute(
    "href",
    "https://app.programcue.com/sign-in",
  );
  await expect(
    page.getByRole("link", { name: "GitHub", exact: true }),
  ).toHaveAttribute("href", "https://github.com/DeanStr/programcue");
  await expect(
    page.getByRole("img", {
      name: "Program Cue schedule planner showing sessions placed across rooms and times.",
    }),
  ).toBeVisible();
  const filmAction = page.getByRole("link", {
    name: "Watch the product film",
  });
  await expect(filmAction).toHaveAttribute("href", "#product-film");
  const film = page.locator("#program-cue-product-film");
  await expect(film).toHaveAttribute("controls", "");
  await expect(film).toHaveAttribute("preload", "metadata");
  await expect(film).toHaveAttribute(
    "poster",
    "/images/program-cue-product-film-poster.webp",
  );
  await expect(film.locator("source")).toHaveAttribute(
    "src",
    "https://media.programcue.com/films/program-cue-launch-3e750f9b8eb9c0f6.mp4",
  );
  await expect(film.locator("track")).toHaveAttribute(
    "src",
    "/program-cue-product-film-en.vtt",
  );
  const transcriptAction = page.getByRole("link", {
    name: "Read the film transcript",
  });
  await expect(transcriptAction).toHaveAttribute(
    "href",
    "/product-film-transcript",
  );
  await transcriptAction.click();
  await expect(page).toHaveURL(/\/product-film-transcript\/?$/);
  await expect(
    page.getByRole("heading", { level: 1, name: "Product film transcript" }),
  ).toBeVisible();
  await expect(page.locator("main")).toContainText(
    "Shared source. Visible ownership. Clear next move.",
  );

  await openReady(page, "/terms");
  await expect(page.locator("main")).toContainText(
    "GNU Affero General Public License version 3 only",
  );
  await expect(page.getByText(/reverse engineer/iu)).toHaveCount(0);
});

test("the local Worker enforces the static-site security contract", {
  tag: "@single-viewport",
}, async ({ page, request }) => {
  const response = await page.goto("/");
  const policy = response?.headers()["content-security-policy"] ?? "";
  expect(policy).toContain("script-src 'none'");
  expect(policy).toContain("connect-src 'none'");
  expect(policy).toContain("media-src 'self' https://media.programcue.com");
  expect(response?.headers()["set-cookie"]).toBeUndefined();
  await expect(page.locator("script")).toHaveCount(0);

  const writeResponse = await request.post("/", { data: "not allowed" });
  expect(writeResponse.status()).toBe(405);
  expect(writeResponse.headers().allow).toBe("GET, HEAD");
});

test("the official favicon retains its adaptive brand colours", {
  tag: "@single-viewport",
}, async ({ page }) => {
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme });
    await openReady(page, "/brand-mark.svg");
    await expect(page.locator(".ink").first()).toHaveCSS(
      "fill",
      scheme === "dark" ? "rgb(249, 250, 251)" : "rgb(17, 24, 39)",
    );
    await expect(page.locator(".accent")).toHaveCSS(
      "fill",
      scheme === "dark" ? "rgb(233, 162, 125)" : "rgb(157, 74, 49)",
    );
  }
});

test("public pages have no detectable WCAG A or AA violations", async ({
  page,
}) => {
  for (const path of [...PUBLISHED_PAGES, "/missing"]) {
    const response = await page.goto(path);
    expect(response?.status()).toBe(path === "/missing" ? 404 : 200);
    const result = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(
      result.violations,
      `${path} accessibility violations:\n${result.violations
        .map((violation) => `${violation.id}: ${violation.help}`)
        .join("\n")}`,
    ).toEqual([]);
  }
});

test("responsive documents remain contained", async ({ page }, testInfo) => {
  for (const path of [...PUBLISHED_PAGES, "/missing"]) {
    await page.goto(path);
    await expectContained(page, `${path} in ${testInfo.project.name}`);
  }

  if (testInfo.project.name === "site-mobile-chromium") {
    await page.setViewportSize({ width: 320, height: 568 });
    for (const path of PUBLISHED_PAGES) {
      await page.goto(path);
      await expectContained(page, `${path} at 320 CSS pixels`);
    }
  }
});

test("keyboard visitors can skip directly to the page content", {
  tag: "@single-viewport",
}, async ({ page }) => {
  await openReady(page, "/");
  await page.keyboard.press("Tab");
  const skipLink = page.getByRole("link", { name: "Skip to main content" });
  await expect(skipLink).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#main$/);
});

test("sticky navigation leaves section headings visible", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openReady(page, "/");

  for (const id of ["workflow", "capabilities", "roles"] as const) {
    await page.locator(`.site-nav a[href="#${id}"]`).click();
    const geometry = await page.evaluate((sectionId) => {
      const header = document.querySelector(".site-header");
      const intro = document.querySelector(`#${sectionId} .section-intro`);
      if (!(header instanceof HTMLElement) || !(intro instanceof HTMLElement)) {
        throw new Error(`Missing navigation geometry for ${sectionId}`);
      }
      return {
        headerBottom: header.getBoundingClientRect().bottom,
        introTop: intro.getBoundingClientRect().top,
      };
    }, id);
    expect(
      geometry.introTop,
      `${id} heading should clear the sticky header`,
    ).toBeGreaterThanOrEqual(geometry.headerBottom);
  }
});

test("homepage retains its responsive marketing hierarchy", async ({
  page,
}) => {
  await openReady(page, "/");
  await expect(page.locator("body")).toHaveScreenshot("public-home.png");
  await expectContained(page, "public homepage visual");
});

test("privacy introduction and contents remain readable", async ({ page }) => {
  await openReady(page, "/privacy");
  await expect(page.locator(".page-head")).toHaveScreenshot(
    "public-privacy.png",
  );
  await expect(page.locator(".contents")).toHaveScreenshot(
    "public-privacy-contents.png",
  );
  await expectContained(page, "public privacy visual");
});

test("the product guide hub lists every topic and opens an article", async ({
  page,
}) => {
  await openReady(page, "/guide");
  await expect(
    page.getByRole("heading", { level: 1, name: "Product guide" }),
  ).toBeVisible();
  const topicLinks = page.locator(".guide-card a");
  await expect(topicLinks).toHaveCount(10);
  await expect(
    page.getByRole("heading", { name: "If you were asked to take part" }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "If you run the event" }),
  ).toBeVisible();
  await expect(page.locator("main")).toContainText("Programme setup");
  await expect(page.locator("main")).toContainText("19 August 2026");
  await expect(page.locator(".page-head")).toHaveScreenshot("public-guide.png");
  await expectContained(page, "public guide visual");

  await topicLinks.filter({ hasText: "Review assigned proposals" }).click();
  await expect(page).toHaveURL(/\/guide\/reviewers\/?$/);
  await expect(
    page.getByRole("heading", {
      level: 1,
      name: "Review assigned proposals",
    }),
  ).toBeVisible();
  await expect(
    page.getByRole("heading", { name: "Answer the conflict question" }),
  ).toBeVisible();
  await expect(
    page.getByRole("link", { name: "Also Accounts and access" }),
  ).toBeVisible();
});
