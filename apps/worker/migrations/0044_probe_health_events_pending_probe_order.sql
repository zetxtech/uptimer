CREATE INDEX IF NOT EXISTS idx_probe_health_events_pending_probe_order
  ON probe_health_events(probe_id, completed_at, occurred_at, event_key);
