import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ScopedStyle, StyleNonce } from "./scoped-style";
import { renderWithStyleNonce } from "./scoped-style.test-support";

describe("scoped server-rendered styles", () => {
  it.each([undefined, "", "  "])(
    "rejects a missing or blank nonce (%s)",
    (nonce) => {
      expect(() =>
        renderToStaticMarkup(
          <StyleNonce value={nonce}>
            <ScopedStyle as="span" values={{ width: "50%" }} />
          </StyleNonce>,
        ),
      ).toThrow("A document style nonce is required.");
    },
  );
  it("rejects undefined declarations instead of omitting them", () => {
    expect(() =>
      renderWithStyleNonce(
        // @ts-expect-error Verify the runtime guard for malformed input too.
        <ScopedStyle as="span" values={{ width: "50%", color: undefined }} />,
      ),
    ).toThrow("Missing scoped style value for color.");
  });
  it("binds a rule to the intended element and document nonce", () => {
    const markup = renderToStaticMarkup(
      <StyleNonce value="response-nonce">
        <ScopedStyle
          as="section"
          values={{ "--event-accent": "#102030", gridColumn: 2 }}
        />
      </StyleNonce>,
    );
    const id = markup.match(/<section data-pc-style="([^"]+)"/)?.[1];
    expect(id).toBeTruthy();
    expect(markup).toContain(
      `<style nonce="response-nonce">[data-pc-style="${id}"]{--event-accent:#102030;grid-column:2}</style>`,
    );
  });
  it("rejects unexpected CSS and image sources", () => {
    expect(() =>
      renderWithStyleNonce(
        <ScopedStyle as="span" values={{ width: "1%;display:none" }} />,
      ),
    ).toThrow("Invalid scoped style");
    expect(() =>
      renderWithStyleNonce(
        <ScopedStyle as="section" image="http://example.test/hero" />,
      ),
    ).toThrow("Invalid style image");
  });
  it("keeps image URL punctuation inside a single quoted CSS value", () => {
    const markup = renderWithStyleNonce(
      <ScopedStyle
        as="section"
        image={'https://example.test/header?caption="small"&#<tag>'}
      />,
    );
    expect(markup).toContain(
      'url("https://example.test/header?caption=%22small%22&#%3Ctag%3E")',
    );
  });
});
