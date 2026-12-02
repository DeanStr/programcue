-- The previous Worker stores operation summaries and checks that starting a run
-- changes exactly one row. A view also classifies its late writes during cutover
-- without changing the payload or performing a second write.
CREATE VIEW historical_assistant_runs AS
SELECT id
  FROM operation_jobs
 WHERE type = 'ai.assistant.run'
   AND json_type(payload_json, '$.reportVersion') IS NULL
   AND json_type(payload_json, '$.requestLabel') IS NULL
   AND json_type(payload_json, '$.provider') IS 'text'
   AND json_type(payload_json, '$.model') IS 'text'
   AND json_type(payload_json, '$.instructionHash') IS 'text'
   AND json_extract(payload_json, '$.runId') = id;
