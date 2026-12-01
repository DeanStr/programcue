// Historical proposals stored their complete preview in the audit row.
export function proposalMetadataSql(alias: "a" | "proposal" | "audit_events") {
  return `CASE WHEN json_type(${alias}.metadata_json, '$.snapshotOperationId') IS NULL
    THEN ${alias}.metadata_json ELSE (
      SELECT snapshot.result_json FROM operation_jobs snapshot
       WHERE snapshot.id = json_extract(${alias}.metadata_json, '$.snapshotOperationId')
         AND snapshot.type = 'ai.reminder.preview' AND snapshot.status = 'completed'
         AND snapshot.organisation_id = ${alias}.organisation_id
         AND snapshot.event_id = ${alias}.event_id
         AND snapshot.requested_by_person_id = ${alias}.actor_person_id
         AND json_extract(snapshot.result_json, '$.redacted') IS NOT 1
    ) END`;
}
