import type { CommunicationPreview } from "../communication-service-shared";

// Delivery keeps React Email's inline styles. The sandboxed browser preview
// inherits the page CSP and needs a stylesheet before the first render.
export async function browserPreview(preview: CommunicationPreview) {
  const rules: string[] = [];
  const rewritten = new HTMLRewriter().on("[style]", {
    element(element) {
      const declarations = element.getAttribute("style");
      // The fixed template only uses simple lengths, colours and fonts.
      if (!declarations || !/^[a-z0-9 :;#.,%_'"-]+$/i.test(declarations))
        throw new Error("Unexpected email template styles.");
      const id = String(rules.length);
      element.removeAttribute("style");
      element.setAttribute("data-email-style", id);
      rules.push(`[data-email-style="${id}"]{${declarations}}`);
    },
  });
  const html = await rewritten
    .transform(new Response(preview.rendered.html))
    .text();
  if (!html.includes("</head>") || !rules.length)
    throw new Error("Expected a complete styled email preview.");
  return {
    recipients: preview.recipients,
    confirmation: preview.confirmation,
    provider: {
      configured: preview.provider.configured,
      queueConfigured: preview.provider.queueConfigured,
    },
    html,
    styles: rules.join("\n"),
  };
}

export type BrowserPreview = Awaited<ReturnType<typeof browserPreview>>;
