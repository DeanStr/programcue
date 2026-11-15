import { describe, expect, it } from "vitest";

import { EVALUATION_SESSION_COOKIE } from "~/platform/evaluation/evaluation-session.server";
import {
  publishedProgrammeCacheHeaders,
  publishedProgrammeNotModified,
} from "./api-public-programme.server";

const pageUrl =
  "https://programcue.test/public/programme/future-of-events-2027/pages/about";
const programme = { contentRevision: "content-1" };
const build = (revision: string) => ({
  APP_ENV: "production",
  SOURCE_REVISION: revision,
});

describe("published programme cache headers", () => {
  it("keeps a document carrying an evaluation session out of shared caches", async () => {
    const anonymous = new Request(pageUrl);
    const evaluator = new Request(pageUrl, {
      headers: { cookie: `${EVALUATION_SESSION_COOKIE}=signed.value` },
    });

    const shared = await publishedProgrammeCacheHeaders(
      anonymous,
      build("9b6a5c3"),
      programme,
    );
    const personalised = await publishedProgrammeCacheHeaders(
      evaluator,
      build("9b6a5c3"),
      programme,
    );
    const live = await publishedProgrammeCacheHeaders(
      evaluator,
      build("9b6a5c3"),
      programme,
      "",
      "live",
    );

    expect(shared["cache-control"]).toContain("s-maxage=300");
    expect(personalised["cache-control"]).toBe("private, no-store");
    expect(live["cache-control"]).toBe("private, no-store");

    // An anonymous copy cached before a persona was chosen must not be
    // revalidated into a response that hides the evaluation banner.
    const revalidating = new Request(pageUrl, {
      headers: {
        cookie: `${EVALUATION_SESSION_COOKIE}=signed.value`,
        "if-none-match": shared.etag,
      },
    });
    expect(publishedProgrammeNotModified(revalidating, shared.etag)).toBe(
      false,
    );
    expect(
      publishedProgrammeNotModified(
        new Request(pageUrl, { headers: { "if-none-match": shared.etag } }),
        shared.etag,
      ),
    ).toBe(true);
  });

  it("changes the validator when a new build is deployed", async () => {
    const request = new Request(pageUrl);
    const before = await publishedProgrammeCacheHeaders(
      request,
      build("9b6a5c3"),
      programme,
    );
    const same = await publishedProgrammeCacheHeaders(
      request,
      build("9b6a5c3"),
      programme,
    );
    const after = await publishedProgrammeCacheHeaders(
      request,
      build("a1b2c3d"),
      programme,
    );

    expect(same.etag).toBe(before.etag);
    expect(after.etag).not.toBe(before.etag);
    expect(
      publishedProgrammeNotModified(
        new Request(pageUrl, { headers: { "if-none-match": before.etag } }),
        after.etag,
      ),
    ).toBe(false);
  });

  it("fails instead of issuing a validator without a deployed build revision", async () => {
    await expect(
      publishedProgrammeCacheHeaders(
        new Request(pageUrl),
        { APP_ENV: "production", SOURCE_REVISION: "" },
        programme,
      ),
    ).rejects.toThrow("SOURCE_REVISION");
  });
});
