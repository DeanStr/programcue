import type { Page } from "@playwright/test";

// Screenshot-only adjustments use the current document's CSP like app styles.
export function addVisualStyle(page: Page, { content }: { content: string }) {
  return page.evaluateHandle((css) => {
    const nonce = document.querySelector<HTMLMetaElement>(
      'meta[property="csp-nonce"]',
    )?.nonce;
    if (!nonce) throw new Error("Missing document nonce for visual check");
    const style = document.createElement("style");
    style.nonce = nonce;
    style.textContent = css;
    document.head.append(style);
    if (!style.sheet) throw new Error("Visual check style blocked");
    return style;
  }, content);
}
