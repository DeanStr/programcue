import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ensureDemoProgramme } from "~/platform/demo/seed.server";
import { PublishedHeadshotService } from "./published-headshot-service.server";

describe("published headshot lookup", () => {
  it("resolves a full 100-speaker public page within D1's bound-parameter limit", async () => {
    const testEnv = env as unknown as CloudflareEnvironment;
    await ensureDemoProgramme(testEnv);
    const published = await testEnv.DB.prepare(
      `SELECT event.id AS eventId, event.slug, version.id AS versionId
         FROM schedule_versions version
         JOIN events event ON event.id = version.event_id
        WHERE event.id = 'evt-foe-2025' AND version.status = 'published'
        ORDER BY version.version_number DESC
        LIMIT 1`,
    ).first<{ eventId: string; slug: string; versionId: string }>();
    if (!published) throw new Error("The demo programme is not published.");
    const speakers = [
      "person-demo-speaker",
      ...Array.from(
        { length: 99 },
        (_, index) => `headshot-page-speaker-${index}`,
      ),
    ].map((id) => ({
      id,
      displayName: id,
      imageUrl: null,
      biography: null,
      pronunciation: null,
      organisationName: null,
      jobTitle: null,
      sessionIds: [],
    }));
    const service = new PublishedHeadshotService(testEnv);
    const event = { id: published.eventId, slug: published.slug };
    const version = { id: published.versionId };

    const page = await service.withPublishedPageHeadshotUrls(
      event,
      version,
      speakers,
    );
    const preview = await service.withPublishedPreviewHeadshotUrls(
      event,
      version,
      speakers,
    );

    for (const result of [page, preview]) {
      expect(result.map((speaker) => speaker.id)).toEqual(
        speakers.map((speaker) => speaker.id),
      );
      expect(result[0]?.imageUrl).toBe("/images/demo-speakers/priya-shah.webp");
      expect(
        result.slice(1).every((speaker) => speaker.imageUrl === null),
      ).toBe(true);
    }
  });
});
