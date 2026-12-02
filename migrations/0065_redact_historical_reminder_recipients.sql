-- One-time cleanup of reminder previews written before the December containment
-- release. Wrangler applies this migration in a transaction. The target set is
-- also valid on an older restored database that contains only some of the rows.
CREATE TABLE migration_0065_reminders (
  id TEXT PRIMARY KEY,
  eligible INTEGER NOT NULL CONSTRAINT reminder_event_must_be_unheld_and_counts_known CHECK (eligible = 1)
);

INSERT INTO migration_0065_reminders (id, eligible)
SELECT audit.id, event.id IS NOT NULL AND event.file_retention_hold_at IS NULL
       AND json_type(audit.metadata_json, '$.preview.reminder.recipients.deliverable') IS 'array'
       AND json_type(audit.metadata_json, '$.preview.reminder.recipients.suppressed') IS 'array'
       AND json_type(audit.metadata_json, '$.preview.reminder.recipients.invalid') IS 'array'
  FROM audit_events audit
  LEFT JOIN events event ON event.id = audit.event_id AND event.organisation_id = audit.organisation_id
 WHERE audit.action = 'assistant.proposal.previewed'
   AND audit.entity_type = 'assistant_proposal'
   AND audit.created_at < unixepoch('2026-12-02')
   AND json_extract(audit.metadata_json, '$.toolName') = 'propose_reminder_send'
   AND json_type(audit.metadata_json, '$.preview.reminder.recipients') = 'object';

DROP TRIGGER audit_events_no_update;

-- A null snapshot reference means there is no executable or displayable
-- preview. Existing readers already omit it. The audit keeps its provenance.
UPDATE audit_events
   SET metadata_json = json_object(
     'version', json_extract(metadata_json, '$.version'),
     'runId', json_extract(metadata_json, '$.runId'),
     'toolName', 'propose_reminder_send',
     'snapshotOperationId', NULL,
     'redactionReason', 'historical_reminder_recipients',
     'deliverable', json_array_length(metadata_json, '$.preview.reminder.recipients.deliverable'),
     'suppressed', json_array_length(metadata_json, '$.preview.reminder.recipients.suppressed'),
     'invalid', json_array_length(metadata_json, '$.preview.reminder.recipients.invalid')
   )
 WHERE id IN (SELECT id FROM migration_0065_reminders);

CREATE TRIGGER audit_events_no_update BEFORE UPDATE ON audit_events BEGIN
  SELECT RAISE(ABORT, 'audit events are append-only');
END;

DROP TABLE migration_0065_reminders;
