-- Per-heartbeat server timezone and the next expected deadline.
-- The deadline is materialized when a ping arrives so the scheduler can wake only when needed.
ALTER TABLE monitors ADD COLUMN server_timezone TEXT;
ALTER TABLE monitors ADD COLUMN heartbeat_deadline_at INTEGER;

UPDATE monitors
SET failures_to_down_from_up = NULL,
    successes_to_up_from_down = NULL,
    confirmation_period_sec = NULL,
    recovery_period_sec = NULL
WHERE type = 'heartbeat';

UPDATE monitors
SET heartbeat_deadline_at = last_heartbeat_at + CASE
  WHEN heartbeat_grace_sec IS NOT NULL THEN interval_sec + heartbeat_grace_sec
  ELSE MAX(300, interval_sec * 2)
END
WHERE type = 'heartbeat' AND last_heartbeat_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_monitors_heartbeat_deadline
  ON monitors(heartbeat_deadline_at)
  WHERE type = 'heartbeat' AND heartbeat_deadline_at IS NOT NULL;
