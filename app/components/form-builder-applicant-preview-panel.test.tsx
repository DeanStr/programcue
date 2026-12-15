import { describe, expect, it } from "vitest";
import { renderWithStyleNonce } from "~/components/ui/scoped-style.test-support";
import {
  DEFAULT_FORM_SCHEMA,
  routingSchema,
  type SaveFormInput,
} from "~/modules/submissions/submission-schema";
import { ApplicantPreviewPanel } from "./form-builder-applicant-preview-panel";

const input: SaveFormInput = {
  name: "Call for speakers",
  kind: "submission",
  publicSlug: "call-for-speakers",
  closeDate: null,
  submissionLimit: null,
  minSpeakers: 1,
  maxSpeakers: 4,
  accessMode: "email_verified",
  accessPassword: "",
  schema: DEFAULT_FORM_SCHEMA,
  routing: routingSchema.parse({ trackIds: {}, trackNames: {} }),
};

function renderPreview(brandAccent?: string) {
  return renderWithStyleNonce(
    <ApplicantPreviewPanel input={input} brandAccent={brandAccent} />,
  );
}

describe("applicant preview branding", () => {
  it("allows a new form with no workspace accent", () => {
    const markup = renderPreview();
    expect(markup).toContain("Call for speakers");
    expect(markup).not.toContain("background-color:");
  });

  it("uses the supplied event accent when it provides sufficient contrast", () => {
    expect(renderPreview("#123456")).toContain("background-color:#123456");
  });

  it.each(["", "broken"])(
    "rejects a malformed supplied accent (%s)",
    (accent) => {
      expect(() => renderPreview(accent)).toThrow(
        "Programme accent must be a six-digit hexadecimal colour.",
      );
    },
  );
});
