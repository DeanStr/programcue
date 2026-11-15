import { participantResourceTaskAccessSql } from "~/modules/tasks/task-service-foundation.server";
import type { Viewer } from "~/platform/auth/authorize.server";
import {
  EVALUATION_RECIPIENT_EXCLUSION_REASON,
  evaluationRecipientPolicy,
} from "~/platform/evaluation/evaluation-outbound-policy.server";
import type {
  AudienceType,
  CommunicationCategory,
} from "./communication-schema";
import { emailDeliveryIssue } from "./email-deliverability";
import { parseManualRecipients } from "./manual-recipients";

type RecipientRow = {
  personId: string | null;
  address: string;
  name: string | null;
  sourceId: string | null;
};

export type CommunicationRecipient = {
  personId: string | null;
  address: string;
  name: string;
  sourceId: string | null;
};

export type RecipientPreview = {
  selected: number;
  deliverable: CommunicationRecipient[];
  invalid: Array<{ address: string; name: string; reason: string }>;
  suppressed: CommunicationRecipient[];
};

export class RecipientLimitError extends Error {
  constructor(readonly limit: number) {
    super(
      `The audience exceeds the current safe batch limit of ${limit.toLocaleString()} recipients. Narrow the audience and send another batch.`,
    );
    this.name = "RecipientLimitError";
  }
}

export class RecipientQuery {
  static readonly maximumBatchSize = 5_000;

  constructor(private readonly env: CloudflareEnvironment) {}

  async preview(
    viewer: Viewer,
    {
      audienceType,
      manualRecipients,
      category,
      kind,
    }: {
      audienceType: AudienceType;
      manualRecipients: string;
      category: CommunicationCategory;
      kind: "transactional" | "optional";
    },
  ): Promise<RecipientPreview> {
    const rows =
      audienceType === "manual"
        ? parseManualRecipients(manualRecipients).map((recipient) => ({
            ...recipient,
            personId: null,
            sourceId: null,
          }))
        : await this.queryAudience(viewer, audienceType);

    const byAddress = new Map<string, RecipientRow>();
    for (const row of rows) {
      const key = row.address.trim().toLocaleLowerCase("en");
      if (!byAddress.has(key))
        byAddress.set(key, { ...row, address: row.address.trim() });
    }
    if (byAddress.size > RecipientQuery.maximumBatchSize)
      throw new RecipientLimitError(RecipientQuery.maximumBatchSize);

    const invalid: RecipientPreview["invalid"] = [];
    const valid: CommunicationRecipient[] = [];
    const evaluationRecipients = await evaluationRecipientPolicy(
      this.env,
      viewer.organisationId,
    );
    for (const row of byAddress.values()) {
      const issue =
        emailDeliveryIssue(row.address, this.env.APP_ENV) ??
        (evaluationRecipients && !evaluationRecipients.allows(row.address)
          ? EVALUATION_RECIPIENT_EXCLUSION_REASON
          : null);
      if (issue) {
        invalid.push({
          address: row.address,
          name: row.name ?? "",
          reason: issue,
        });
        continue;
      }
      valid.push({
        personId: row.personId,
        address: row.address.toLocaleLowerCase("en"),
        name: row.name?.trim() || row.address,
        sourceId: row.sourceId,
      });
    }

    const suppressedAddresses = valid.length
      ? await this.getSuppressed(
          viewer,
          valid.map((recipient) => recipient.address),
          category,
          kind,
        )
      : new Set<string>();
    const suppressed = valid.filter((recipient) =>
      suppressedAddresses.has(recipient.address),
    );
    const deliverable = valid.filter(
      (recipient) => !suppressedAddresses.has(recipient.address),
    );
    return { selected: byAddress.size, deliverable, invalid, suppressed };
  }

  private async queryAudience(
    viewer: Viewer,
    audienceType: Exclude<AudienceType, "manual">,
  ) {
    const queries: Record<
      typeof audienceType,
      { sql: string; bindings: unknown[] }
    > = {
      submitted_applicants: {
        sql: `
          SELECT personId, address, name, sourceId
            FROM (
              SELECT s.submitter_person_id AS personId,
                     COALESCE(p.email, s.submitter_email, '') AS address,
                     COALESCE(p.display_name, s.submitter_email, '') AS name,
                     s.id AS sourceId,
                     ROW_NUMBER() OVER (
                       PARTITION BY lower(COALESCE(p.email, s.submitter_email, ''))
                       ORDER BY s.updated_at DESC, s.id
                     ) AS recipientRank
                FROM submissions s
                JOIN events e ON e.id = s.event_id AND e.organisation_id = ?
                LEFT JOIN people p ON p.id = s.submitter_person_id
               WHERE s.event_id = ?
                 AND s.status IN ('submitted','assigned','in_review','decision_ready')
                 AND COALESCE(p.email, s.submitter_email) IS NOT NULL
            ) recipients
           WHERE recipientRank = 1
           LIMIT ?
        `,
        bindings: [
          viewer.organisationId,
          viewer.eventId,
          RecipientQuery.maximumBatchSize + 1,
        ],
      },
      decision_recipients: {
        sql: `
          SELECT personId, address, name, sourceId
            FROM (
              SELECT s.submitter_person_id AS personId,
                     COALESCE(p.email, s.submitter_email, '') AS address,
                     COALESCE(p.display_name, s.submitter_email, '') AS name,
                     s.id AS sourceId,
                     ROW_NUMBER() OVER (
                       PARTITION BY lower(COALESCE(p.email, s.submitter_email, ''))
                       ORDER BY s.updated_at DESC, s.id
                     ) AS recipientRank
                FROM submissions s
                JOIN events e ON e.id = s.event_id AND e.organisation_id = ?
                LEFT JOIN people p ON p.id = s.submitter_person_id
               WHERE s.event_id = ?
                 AND s.status IN ('accepted','waitlisted','rejected')
                 AND EXISTS (
                   SELECT 1
                     FROM submission_decisions decision
                    WHERE decision.submission_id = s.id
                      AND decision.event_id = s.event_id
                      AND decision.status = 'published'
                 )
                 AND COALESCE(p.email, s.submitter_email) IS NOT NULL
            ) recipients
           WHERE recipientRank = 1
           LIMIT ?
        `,
        bindings: [
          viewer.organisationId,
          viewer.eventId,
          RecipientQuery.maximumBatchSize + 1,
        ],
      },
      accepted_speakers: {
        sql: `
          SELECT personId, address, name, sourceId
            FROM (
              SELECT candidates.*,
                     ROW_NUMBER() OVER (
                       PARTITION BY lower(candidates.address)
                       ORDER BY candidates.sourcePriority, candidates.sourceId
                     ) AS recipientRank
                FROM (
                  SELECT ss.person_id AS personId, ss.email AS address,
                         ss.display_name AS name, ss.submission_id AS sourceId,
                         0 AS sourcePriority
                    FROM submission_speakers ss
                    JOIN submissions s ON s.id = ss.submission_id AND s.event_id = ss.event_id
                    JOIN events e ON e.id = ss.event_id AND e.organisation_id = ?
                   WHERE ss.event_id = ? AND s.status = 'accepted'
                     AND (ss.is_primary = 1 OR ss.invitation_status = 'claimed')
                  UNION ALL
                  SELECT p.id AS personId, p.email AS address,
                         p.display_name AS name, sp.session_id AS sourceId,
                         1 AS sourcePriority
                    FROM session_speakers sp
                    JOIN people p ON p.id = sp.person_id
                    JOIN sessions s ON s.id = sp.session_id AND s.event_id = sp.event_id
                    JOIN events e ON e.id = sp.event_id AND e.organisation_id = ?
                   WHERE sp.event_id = ? AND s.status IN ('unscheduled','scheduled','published')
                     AND sp.participation_status = 'confirmed'
                ) candidates
            ) recipients
           WHERE recipientRank = 1 AND trim(address) <> ''
           LIMIT ?
        `,
        bindings: [
          viewer.organisationId,
          viewer.eventId,
          viewer.organisationId,
          viewer.eventId,
          RecipientQuery.maximumBatchSize + 1,
        ],
      },
      active_speakers: {
        sql: `
          SELECT person.id AS personId, person.email AS address,
                 person.display_name AS name, NULL AS sourceId
            FROM event_speaker_workflows workflow
            JOIN people person ON person.id = workflow.person_id
            JOIN events event
              ON event.id = workflow.event_id AND event.organisation_id = ?
           WHERE workflow.event_id = ?
             AND workflow.status IN ('prospect','invited','confirmed')
             AND trim(person.email) <> ''
           ORDER BY person.display_name, person.id
           LIMIT ?
        `,
        bindings: [
          viewer.organisationId,
          viewer.eventId,
          RecipientQuery.maximumBatchSize + 1,
        ],
      },
      incomplete_speakers: {
        sql: `
          SELECT personId, address, name, sourceId
            FROM (
              SELECT p.id AS personId, p.email AS address,
                     p.display_name AS name, t.id AS sourceId,
                     CASE
                       WHEN t.status = 'overdue'
                         OR (t.due_at IS NOT NULL AND t.due_at < unixepoch()) THEN 0
                       WHEN t.due_at IS NOT NULL THEN 1
                       ELSE 2
                     END AS urgencyRank,
                     t.due_at AS dueAt,
                     ROW_NUMBER() OVER (
                       PARTITION BY p.id
                       ORDER BY
                         CASE
                           WHEN t.status = 'overdue'
                             OR (t.due_at IS NOT NULL AND t.due_at < unixepoch()) THEN 0
                           WHEN t.due_at IS NOT NULL THEN 1
                           ELSE 2
                         END,
                         t.due_at,
                         t.id
                     ) AS recipientRank
                FROM task_instances t
                JOIN people p ON p.id = t.target_id
                JOIN events e ON e.id = t.event_id AND e.organisation_id = ?
                JOIN event_speaker_workflows workflow
                  ON workflow.event_id = t.event_id AND workflow.person_id = p.id
                 AND workflow.status IN ('prospect','invited','confirmed')
               WHERE t.event_id = ?
                 AND t.target_type = 'speaker'
                 AND t.status NOT IN ('completed','waived')
                 AND ${participantResourceTaskAccessSql("t")}
                 AND trim(p.email) <> ''
            ) recipients
           WHERE recipientRank = 1
           ORDER BY urgencyRank, dueAt, sourceId
           LIMIT ?
        `,
        bindings: [
          viewer.organisationId,
          viewer.eventId,
          RecipientQuery.maximumBatchSize + 1,
        ],
      },
      due_speakers: {
        sql: `
          SELECT personId, address, name, sourceId
            FROM (
              SELECT p.id AS personId, p.email AS address,
                     p.display_name AS name, t.id AS sourceId,
                     ROW_NUMBER() OVER (
                       PARTITION BY p.id ORDER BY t.due_at, t.id
                     ) AS recipientRank
                FROM task_instances t
                JOIN people p ON p.id = t.target_id
                JOIN events e ON e.id = t.event_id AND e.organisation_id = ?
                JOIN event_speaker_workflows workflow
                  ON workflow.event_id = t.event_id AND workflow.person_id = p.id
                 AND workflow.status IN ('prospect','invited','confirmed')
               WHERE t.event_id = ? AND t.target_type = 'speaker'
                 AND t.status NOT IN ('submitted','completed','waived','overdue')
                 AND ${participantResourceTaskAccessSql("t")}
                 AND t.due_at >= unixepoch()
                 AND t.due_at < unixepoch() + 86400
                 AND trim(p.email) <> ''
            ) recipients
           WHERE recipientRank = 1
           ORDER BY sourceId
           LIMIT ?
        `,
        bindings: [
          viewer.organisationId,
          viewer.eventId,
          RecipientQuery.maximumBatchSize + 1,
        ],
      },
      overdue_speakers: {
        sql: `
          SELECT personId, address, name, sourceId
            FROM (
              SELECT p.id AS personId, p.email AS address,
                     p.display_name AS name, t.id AS sourceId,
                     ROW_NUMBER() OVER (
                       PARTITION BY p.id ORDER BY t.due_at, t.id
                     ) AS recipientRank
                FROM task_instances t
                JOIN people p ON p.id = t.target_id
                JOIN events e ON e.id = t.event_id AND e.organisation_id = ?
                JOIN event_speaker_workflows workflow
                  ON workflow.event_id = t.event_id AND workflow.person_id = p.id
                 AND workflow.status IN ('prospect','invited','confirmed')
               WHERE t.event_id = ? AND t.target_type = 'speaker'
                 AND t.status NOT IN ('submitted','completed','waived')
                 AND ${participantResourceTaskAccessSql("t")}
                 AND t.due_at < unixepoch()
                 AND trim(p.email) <> ''
            ) recipients
           WHERE recipientRank = 1
           ORDER BY sourceId
           LIMIT ?
        `,
        bindings: [
          viewer.organisationId,
          viewer.eventId,
          RecipientQuery.maximumBatchSize + 1,
        ],
      },
      draft_applicants: {
        sql: `
          SELECT personId, address, name, sourceId
            FROM (
              SELECT person.id AS personId, person.email AS address,
                     person.display_name AS name, submission.id AS sourceId,
                     ROW_NUMBER() OVER (
                       PARTITION BY person.id
                       ORDER BY form.closes_at, submission.updated_at, submission.id
                     ) AS recipientRank
                FROM submissions submission
                JOIN form_versions version
                  ON version.id = submission.form_version_id
                 AND version.event_id = submission.event_id
                JOIN form_definitions form
                  ON form.id = version.form_id AND form.event_id = version.event_id
                JOIN people person ON person.id = submission.submitter_person_id
                JOIN events event
                  ON event.id = submission.event_id AND event.organisation_id = ?
               WHERE submission.event_id = ? AND submission.status = 'draft'
                 AND form.status = 'published'
                 AND (form.opens_at IS NULL OR form.opens_at <= unixepoch())
                 AND (form.closes_at IS NULL OR form.closes_at >= unixepoch())
                 AND (
                   form.submission_limit IS NULL
                   OR (
                     SELECT COUNT(*)
                       FROM submissions counted_submission
                       JOIN form_versions counted_version
                         ON counted_version.id = counted_submission.form_version_id
                        AND counted_version.event_id = counted_submission.event_id
                      WHERE counted_version.form_id = form.id
                        AND counted_submission.event_id = form.event_id
                        AND counted_submission.status <> 'draft'
                   ) < form.submission_limit
                 )
                 AND (
                   form.per_person_submission_limit IS NULL
                   OR (
                     SELECT COUNT(*)
                       FROM submissions person_submission
                       JOIN form_versions person_version
                         ON person_version.id = person_submission.form_version_id
                        AND person_version.event_id = person_submission.event_id
                      WHERE person_version.form_id = form.id
                        AND person_submission.event_id = form.event_id
                        AND person_submission.submitter_person_id = person.id
                        AND person_submission.status <> 'withdrawn'
                        AND person_submission.id <> submission.id
                   ) < form.per_person_submission_limit
                 )
                 AND trim(person.email) <> ''
            ) recipients
           WHERE recipientRank = 1
           ORDER BY sourceId
           LIMIT ?
        `,
        bindings: [
          viewer.organisationId,
          viewer.eventId,
          RecipientQuery.maximumBatchSize + 1,
        ],
      },
      pending_participants: {
        sql: `
          SELECT personId, address, name, sourceId
            FROM (
              SELECT person.id AS personId, person.email AS address,
                     person.display_name AS name, role.session_id AS sourceId,
                     ROW_NUMBER() OVER (
                       PARTITION BY person.id
                       ORDER BY session.title, role.session_id, role.role
                     ) AS recipientRank
                FROM session_participant_roles role
                JOIN people person ON person.id = role.person_id
                JOIN sessions session
                  ON session.id = role.session_id AND session.event_id = role.event_id
                JOIN events event
                  ON event.id = role.event_id AND event.organisation_id = ?
               WHERE role.event_id = ? AND role.participation_status = 'pending'
                 AND session.status IN ('unscheduled','scheduled','published')
                 AND trim(person.email) <> ''
            ) recipients
           WHERE recipientRank = 1
           ORDER BY sourceId
           LIMIT ?
        `,
        bindings: [
          viewer.organisationId,
          viewer.eventId,
          RecipientQuery.maximumBatchSize + 1,
        ],
      },
      event_administrators: {
        sql: `
          SELECT personId, address, name, NULL AS sourceId
            FROM (
              SELECT p.id AS personId, p.email AS address, p.display_name AS name,
                     ROW_NUMBER() OVER (
                       PARTITION BY lower(p.email)
                       ORDER BY CASE m.role WHEN 'owner' THEN 0 ELSE 1 END, m.id
                     ) AS recipientRank
                FROM memberships m
                JOIN people p ON p.id = m.person_id
                JOIN events e ON e.organisation_id = m.organisation_id
               WHERE e.id = ? AND e.organisation_id = ?
                 AND (
                   m.event_id = e.id
                   OR (m.event_id IS NULL AND m.role IN ('owner','administrator'))
                 )
                 AND m.role IN ('owner','administrator')
                 AND m.accepted_at IS NOT NULL AND m.revoked_at IS NULL
            ) recipients
           WHERE recipientRank = 1
           LIMIT ?
        `,
        bindings: [
          viewer.eventId,
          viewer.organisationId,
          RecipientQuery.maximumBatchSize + 1,
        ],
      },
    };
    const query = queries[audienceType];
    const result = await this.env.DB.prepare(query.sql)
      .bind(...query.bindings)
      .all<RecipientRow>();
    if (result.results.length > RecipientQuery.maximumBatchSize)
      throw new RecipientLimitError(RecipientQuery.maximumBatchSize);
    return result.results;
  }

  private async getSuppressed(
    viewer: Viewer,
    addresses: string[],
    category: CommunicationCategory,
    kind: "transactional" | "optional",
  ) {
    const result = await this.env.DB.prepare(
      `
      SELECT lower(u.address) AS address
        FROM communication_unsubscribes u
        JOIN events e ON e.id = u.event_id AND e.organisation_id = ?
       WHERE u.event_id = ? AND u.revoked_at IS NULL
         AND (u.category = '*' OR (? = 'optional' AND u.category = ?))
         AND lower(u.address) IN (SELECT lower(value) FROM json_each(?))
    `,
    )
      .bind(
        viewer.organisationId,
        viewer.eventId,
        kind,
        category,
        JSON.stringify(addresses),
      )
      .all<{ address: string }>();
    return new Set(result.results.map((row) => row.address));
  }
}
