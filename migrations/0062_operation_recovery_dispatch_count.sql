-- Stalled-operation recovery re-dispatches durable Queue work whose message
-- was lost (a crash between commit and send, a maintenance window or an
-- expired claim lease). The count bounds that automatic recovery so a poison
-- operation fails honestly instead of being re-dispatched forever. Generic
-- operator retry resets it.
ALTER TABLE operation_jobs
  ADD COLUMN recovery_dispatch_count INTEGER NOT NULL DEFAULT 0
  CHECK (recovery_dispatch_count >= 0);
