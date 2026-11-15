import type { OrganisationAdministrator } from "~/platform/auth/organisation.server";

const EMAIL_RELATIONSHIP_LOOKUP_SIZE = 90;

/* Whether a person already relates to the organisation: a directory contact,
   an accepted membership, or a speaker, applicant or speaker workflow on one
   of its active events. The speaker directory and event speaker rosters both
   refuse to link an existing person from outside the organisation. */
export const existingPersonOrganisationRelationshipSql = `(
  EXISTS (
    SELECT 1 FROM organisation_contacts existing_contact
     WHERE existing_contact.organisation_id = ?
       AND existing_contact.person_id = person.id
  )
  OR EXISTS (
    SELECT 1 FROM memberships membership
     WHERE membership.organisation_id = ?
       AND membership.person_id = person.id
       AND membership.accepted_at IS NOT NULL
       AND membership.revoked_at IS NULL
       AND (
         membership.event_id IS NULL
         OR EXISTS (
           SELECT 1 FROM events membership_event
            WHERE membership_event.id = membership.event_id
              AND membership_event.organisation_id = membership.organisation_id
              AND membership_event.activation_status = 'active'
         )
       )
  )
  OR EXISTS (
    SELECT 1 FROM session_speakers speaker
    JOIN events event ON event.id = speaker.event_id
     WHERE event.organisation_id = ? AND event.activation_status = 'active'
       AND speaker.person_id = person.id
  )
  OR EXISTS (
    SELECT 1 FROM submission_speakers speaker
    JOIN events event ON event.id = speaker.event_id
     WHERE event.organisation_id = ? AND event.activation_status = 'active'
       AND speaker.person_id = person.id
  )
  OR EXISTS (
    SELECT 1 FROM submissions submission
    JOIN events event ON event.id = submission.event_id
     WHERE event.organisation_id = ? AND event.activation_status = 'active'
       AND submission.submitter_person_id = person.id
  )
  OR EXISTS (
    SELECT 1 FROM event_speaker_workflows workflow
    JOIN events event ON event.id = workflow.event_id
     WHERE event.organisation_id = ? AND event.activation_status = 'active'
       AND workflow.person_id = person.id
  )
)`;

export function organisationRelationshipBindings(
  viewer: OrganisationAdministrator,
) {
  return Array(6).fill(viewer.organisationId);
}

export async function unavailableExistingEmails(
  env: CloudflareEnvironment,
  viewer: OrganisationAdministrator,
  emails: string[],
) {
  if (!emails.length) return new Set<string>();
  const normalizedEmails = [
    ...new Set(emails.map((email) => email.toLowerCase())),
  ];
  const unavailable = new Set<string>();
  for (
    let offset = 0;
    offset < normalizedEmails.length;
    offset += EMAIL_RELATIONSHIP_LOOKUP_SIZE
  ) {
    const batch = normalizedEmails.slice(
      offset,
      offset + EMAIL_RELATIONSHIP_LOOKUP_SIZE,
    );
    const placeholders = batch.map(() => "?").join(",");
    const rows = await env.DB.prepare(
      `SELECT lower(person.email) AS email
         FROM people person
        WHERE lower(person.email) IN (${placeholders})
          AND NOT ${existingPersonOrganisationRelationshipSql}`,
    )
      .bind(...batch, ...organisationRelationshipBindings(viewer))
      .all<{ email: string }>();
    rows.results.forEach((row) => {
      unavailable.add(row.email);
    });
  }
  return unavailable;
}
