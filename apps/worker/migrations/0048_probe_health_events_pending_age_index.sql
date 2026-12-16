-- The pending-event scan filters `completed_at IS NULL AND occurred_at >= ?1`, but the
-- (completed_at, last_attempt_at, occurred_at) index cannot range-filter occurred_at through
-- the middle column, so every refresh touched every pending event ever recorded.
-- Ordering by last_attempt_at no longer needs the old index: NULL sorts first, matching the
-- previous COALESCE(last_attempt_at, 0) for non-negative epoch values.
CREATE INDEX IF NOT EXISTS idx_probe_health_events_pending_age
  ON probe_health_events(completed_at, occurred_at);

DROP INDEX IF EXISTS idx_probe_health_events_pending;
