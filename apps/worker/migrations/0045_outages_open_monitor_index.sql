CREATE INDEX IF NOT EXISTS idx_outages_open_monitor
  ON outages(monitor_id)
  WHERE ended_at IS NULL;
