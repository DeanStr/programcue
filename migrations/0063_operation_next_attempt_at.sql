-- A provider retry releases its operation back to `queued` together with the
-- time its next attempt is due. Queue consumers refuse to claim the operation
-- before then, so a duplicate or early message cannot call the provider during
-- its backoff or spend the retry budget.
ALTER TABLE operation_jobs ADD COLUMN next_attempt_at INTEGER;
