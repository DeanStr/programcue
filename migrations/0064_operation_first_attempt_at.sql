-- When automatic work on an operation began: its first worker claim since the
-- operation was created or last retried by an operator. Unlike `updated_at`,
-- recovery and retries never move it, so automatic email work can be bounded
-- to a window inside the provider's idempotency-key lifetime.
ALTER TABLE operation_jobs ADD COLUMN first_attempt_at INTEGER;

-- Operations already attempted take their earliest recorded start, which is
-- never later than the true first attempt.
UPDATE operation_jobs
   SET first_attempt_at = COALESCE(started_at, created_at)
 WHERE attempt_count > 0;
