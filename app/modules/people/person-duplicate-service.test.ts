import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

import type { Viewer } from "~/platform/auth/authorize.server";
import { ensureDemoData } from "~/platform/demo/seed.server";
import { PersonDuplicateService } from "./person-duplicate-service.server";

const viewer: Viewer = {
  personId: "person-demo-admin",
  name: "Jordan Alvarez",
  email: "sbek-organizer@example.com",
  role: "administrator",
  organisationId: "org-future-events",
  eventId: "evt-foe-2025",
  demo: true,
};

beforeEach(async () => {
  await ensureDemoData(env as unknown as CloudflareEnvironment);
  await env.DB.prepare(
    "UPDATE events SET duplicate_person_warnings = 1 WHERE id = ?",
  )
    .bind(viewer.eventId)
    .run();
});

describe("likely duplicate person checks", () => {
  it("searches only organisation-scoped people by name or email", async () => {
    const service = new PersonDuplicateService(
      env as unknown as CloudflareEnvironment,
    );
    await expect(
      service.searchOrganisationPeople(viewer, "Priya"),
    ).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          personId: "person-demo-speaker",
          name: "Priya Shah",
          currentEventSpeakerStatus: "invited",
        }),
      ]),
    );
    await expect(
      service.searchOrganisationPeople(viewer, "Jordan Alvarez"),
    ).resolves.toEqual([
      expect.objectContaining({
        personId: "person-demo-admin",
        currentEventSpeakerStatus: null,
      }),
    ]);
    await expect(
      service.searchOrganisationPeople(viewer, "isolated@example.com"),
    ).resolves.toEqual([]);
  });

  it("returns inactive event workflow state so callers can offer restoration", async () => {
    const suffix = crypto.randomUUID();
    const personId = `person-declined-${suffix}`;
    const email = `declined-${suffix.slice(0, 8)}@example.com`;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO people (
           id, email, display_name, email_verified, profile_status,
           created_at, updated_at
         ) VALUES (?, ?, 'Declined Speaker', 1, 'draft', unixepoch(), unixepoch())`,
      ).bind(personId, email),
      env.DB.prepare(
        `INSERT INTO event_speaker_workflows (
           event_id, person_id, status, source, last_operation_id,
           updated_by_person_id, created_at, updated_at
         ) VALUES (?, ?, 'declined', 'manual', ?, ?, unixepoch(), unixepoch())`,
      ).bind(
        viewer.eventId,
        personId,
        `declined-lookup:${suffix}`,
        viewer.personId,
      ),
    ]);

    await expect(
      new PersonDuplicateService(
        env as unknown as CloudflareEnvironment,
      ).searchOrganisationPeople(viewer, email),
    ).resolves.toEqual([
      expect.objectContaining({
        personId,
        currentEventSpeakerStatus: "declined",
      }),
    ]);
  });

  it("matches an organiser-entered roster identity using the organisation's name", async () => {
    const personId = crypto.randomUUID();
    const email = `roster-${personId}@example.com`;
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO people (id, email, display_name) VALUES (?, ?, 'Personal Alias')",
      ).bind(personId, email),
      env.DB.prepare(
        "INSERT INTO organisation_contacts (organisation_id, person_id, source) VALUES (?, ?, 'manual')",
      ).bind(viewer.organisationId, personId),
      env.DB.prepare(
        "INSERT INTO organisation_contact_profiles (organisation_id, person_id, display_name, source) VALUES (?, ?, 'Roster Name', 'manual')",
      ).bind(viewer.organisationId, personId),
      env.DB.prepare(
        `INSERT INTO event_speaker_workflows (event_id, person_id, status, source, last_operation_id, updated_by_person_id)
         VALUES (?, ?, 'prospect', 'manual', ?, ?)`,
      ).bind(viewer.eventId, personId, crypto.randomUUID(), viewer.personId),
    ]);
    const service = new PersonDuplicateService(
      env as unknown as CloudflareEnvironment,
    );
    const matches = await service.findLikelyDuplicates(viewer, [
      { name: "Other name", email },
    ]);
    expect(matches.matches).toEqual([
      expect.objectContaining({
        personId,
        name: "Roster Name",
        reasons: ["same_email"],
      }),
    ]);
    expect(
      await service.searchOrganisationPeople(viewer, "Roster Name"),
    ).toEqual([expect.objectContaining({ personId, name: "Roster Name" })]);
    expect(
      await service.searchOrganisationPeople(viewer, "Personal Alias"),
    ).toEqual([]);
    const unrelated = await service.findLikelyDuplicates(viewer, [
      { name: "Personal Alias", email: "someone-else@example.com" },
    ]);
    expect(unrelated.matches).toEqual([]);
  });

  it("treats SQL escape characters in person searches literally", async () => {
    const suffix = crypto.randomUUID();
    const personId = `person-backslash-${suffix}`;
    const email = `backslash-${suffix.slice(0, 8)}@example.com`;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO people (
           id, email, display_name, email_verified, profile_status,
           created_at, updated_at
         ) VALUES (?, ?, ?, 1, 'draft', unixepoch(), unixepoch())`,
      ).bind(personId, email, "Back\\Slash Person"),
      env.DB.prepare(
        `INSERT INTO memberships (
           id, organisation_id, event_id, person_id, role, accepted_at,
           created_at
         ) VALUES (?, ?, NULL, ?, 'administrator', unixepoch(), unixepoch())`,
      ).bind(`membership-backslash-${suffix}`, viewer.organisationId, personId),
    ]);

    await expect(
      new PersonDuplicateService(
        env as unknown as CloudflareEnvironment,
      ).searchOrganisationPeople(viewer, "Back\\Slash"),
    ).resolves.toEqual([
      expect.objectContaining({
        personId,
        name: "Back\\Slash Person",
      }),
    ]);
  });

  it("accepts complete email-length searches and rejects oversized queries", async () => {
    const service = new PersonDuplicateService(
      env as unknown as CloudflareEnvironment,
    );
    const longEmail = `${"a".repeat(64)}@${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(60)}`;
    expect(longEmail.length).toBe(253);
    await expect(
      service.searchOrganisationPeople(viewer, longEmail),
    ).resolves.toEqual([]);
    await expect(
      service.searchOrganisationPeople(viewer, "a".repeat(121)),
    ).rejects.toThrow(
      "Search terms longer than 120 characters must be a complete email address.",
    );
    await expect(
      service.searchOrganisationPeople(viewer, "a".repeat(255)),
    ).rejects.toThrow("Search terms cannot exceed 254 characters.");
  });

  it("reports existing identities by email and normalised name", async () => {
    const result = await new PersonDuplicateService(
      env as unknown as CloudflareEnvironment,
    ).findLikelyDuplicates(viewer, [
      { name: "J. Alvarez", email: "sbek-organizer@example.com" },
      { name: "Priya   Shah", email: "different-priya@example.com" },
    ]);

    expect(result.enabled).toBe(true);
    expect(result.matches).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          personId: "person-demo-admin",
          reasons: ["same_email"],
          currentEvent: true,
        }),
        expect.objectContaining({
          personId: "person-demo-speaker",
          reasons: ["same_name"],
          currentEvent: true,
        }),
      ]),
    );
  });

  it("needs no review for a candidate that is exactly one existing person", async () => {
    const service = new PersonDuplicateService(
      env as unknown as CloudflareEnvironment,
    );
    expect(
      await service.findLikelyDuplicates(viewer, [
        { name: "Priya  Shah", email: "PRIYA.speaker@example.com" },
      ]),
    ).toEqual({ enabled: true, matches: [], truncated: false });
    // Another candidate in the same request is still checked.
    const mixed = await service.findLikelyDuplicates(viewer, [
      { name: "Priya Shah", email: "priya.speaker@example.com" },
      { name: "Jordan Alvarez", email: "another-jordan@example.com" },
    ]);
    expect(mixed.matches).toEqual([
      expect.objectContaining({
        personId: "person-demo-admin",
        reasons: ["same_name"],
      }),
    ]);
  });

  it("does not disclose a matching identity from another organisation", async () => {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT OR IGNORE INTO organisations (id, name, slug) VALUES ('org-duplicate-isolation', 'Other organisation', 'other-duplicate-isolation')",
      ),
      env.DB.prepare(
        "INSERT OR IGNORE INTO people (id, email, display_name, email_verified, profile_status) VALUES ('person-duplicate-isolation', 'isolated@example.com', 'Isolated Person', 1, 'draft')",
      ),
      env.DB.prepare(
        `INSERT OR IGNORE INTO memberships (
           id, organisation_id, event_id, person_id, role, accepted_at
         ) VALUES (
           'membership-duplicate-isolation', 'org-duplicate-isolation', NULL,
           'person-duplicate-isolation', 'administrator', unixepoch()
         )`,
      ),
    ]);

    const result = await new PersonDuplicateService(
      env as unknown as CloudflareEnvironment,
    ).findLikelyDuplicates(viewer, [
      { name: "Isolated Person", email: "isolated@example.com" },
    ]);
    expect(result.matches).toEqual([]);
    await expect(
      new PersonDuplicateService(
        env as unknown as CloudflareEnvironment,
      ).searchOrganisationPeople(viewer, "isolated@example.com"),
    ).resolves.toEqual([]);
  });

  it("honours an event setting that explicitly disables warnings", async () => {
    await env.DB.prepare(
      "UPDATE events SET duplicate_person_warnings = 0 WHERE id = ?",
    )
      .bind(viewer.eventId)
      .run();
    const result = await new PersonDuplicateService(
      env as unknown as CloudflareEnvironment,
    ).findLikelyDuplicates(viewer, [
      { name: "Jordan Alvarez", email: "sbek-organizer@example.com" },
    ]);
    expect(result).toEqual({ enabled: false, matches: [], truncated: false });
  });
});
