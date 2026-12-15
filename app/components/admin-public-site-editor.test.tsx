import { createMemoryRouter, RouterProvider } from "react-router";
import { describe, expect, it } from "vitest";
import { renderWithStyleNonce } from "~/components/ui/scoped-style.test-support";

import { defaultPublicSiteDraft } from "~/modules/public-site/public-site";
import { AdminPublicSiteEditor } from "./admin-public-site-editor";

describe("public-site editor programme authority", () => {
  it("renders removal controls for selected IDs missing from the current programme", () => {
    const configuration = defaultPublicSiteDraft();
    configuration.featuredSpeakerIds = ["legacy-speaker"];
    configuration.featuredSessionIds = ["legacy-session"];
    const router = createMemoryRouter(
      [
        {
          path: "/admin/site",
          element: (
            <AdminPublicSiteEditor
              configuration={configuration}
              setConfiguration={() => undefined}
              draftRevision={1}
              serializedConfiguration={JSON.stringify(configuration)}
              programme={null}
              programmeReferencesAvailable={false}
              formId="public-site-draft"
              activePanel="homepage"
            />
          ),
        },
      ],
      { initialEntries: ["/admin/site"] },
    );

    const markup = renderWithStyleNonce(<RouterProvider router={router} />);

    expect(markup).toContain(
      "Remove unavailable selected speaker: legacy-speaker",
    );
    expect(markup).toContain(
      "Remove unavailable selected session: legacy-session",
    );
  });
});
