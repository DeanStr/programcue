import { createContext, type HTMLAttributes, useContext, useId } from "react";

export const StyleNonce = createContext<string | undefined>(undefined);

export function useStyleNonce() {
  const nonce =
    useContext(StyleNonce) ??
    (typeof document !== "undefined"
      ? document.querySelector<HTMLMetaElement>('meta[property="csp-nonce"]')
          ?.nonce
      : undefined);
  if (!nonce?.trim()) throw new Error("A document style nonce is required.");
  return nonce;
}

type Values = Record<string, string | number>;

// A nonce authorises the whole rule. Only emit colours, tokens and bounded
// layout syntax, never a caller-supplied declaration list or selector.
function validValue(value: string) {
  return (
    /^#[a-f0-9]{6}$/i.test(value) ||
    /^var\(--[a-z0-9-]+\)$/.test(value) ||
    /^\d+(?:\.\d+)?(?:%|px)?$/.test(value) ||
    /^\d+ \/ (?:span )?\d+$/.test(value) ||
    /^auto repeat\(\d+, 2\.5px\)$/.test(value) ||
    /^(?:5\.5rem|4\.5rem) repeat\(\d+, minmax\((?:12rem|144px), 1fr\)\)$/.test(
      value,
    )
  );
}

function declarations(values: Values, image?: string | null) {
  const rules: string[] = [];
  for (const [property, value] of Object.entries(values)) {
    if (value === undefined)
      throw new Error(`Missing scoped style value for ${property}.`);
    const name = property.replace(
      /[A-Z]/g,
      (letter) => `-${letter.toLowerCase()}`,
    );
    if (!/^(?:--)?[a-z][a-z0-9-]*$/.test(name) || !validValue(String(value))) {
      throw new Error("Invalid scoped style value.");
    }
    rules.push(`${name}:${value}`);
  }
  if (image) {
    if (
      !/^\/(?:images|public\/brand)\//.test(image) &&
      !image.startsWith("https://")
    )
      throw new Error("Invalid style image URL.");
    // Keep even URL fragments inside a single CSS string and out of HTML markup.
    const url = image.replace(/["\\<>\r\n\f]/g, encodeURIComponent);
    rules.push(`--hero-image:url("${url}")`);
  }
  return rules.join(";");
}

export function ScopedStyle({
  as: Tag,
  values = {},
  image,
  ...props
}: Omit<HTMLAttributes<HTMLElement>, "style"> & {
  as: "article" | "section" | "main" | "div" | "span";
  values?: Values;
  image?: string | null;
}) {
  const id = useId();
  const nonce = useStyleNonce();
  const css = declarations(values, image);
  return (
    <>
      {/* The browser hides the nonce attribute after parsing the response. */}
      {css && (
        <style
          nonce={nonce}
          suppressHydrationWarning
        >{`[data-pc-style="${id}"]{${css}}`}</style>
      )}
      <Tag {...props} data-pc-style={id} />
    </>
  );
}
