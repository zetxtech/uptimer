-- Speed up the today-uptime batch scan: downtime segments are collected per monitor via
-- `ended_at > window_start` (closed outages) or `ended_at IS NULL` (open outages); without
-- this index SQLite rescans the monitor's full outage history on every refresh.
CREATE INDEX IF NOT EXISTS idx_outages_monitor_end
  ON outages(monitor_id, ended_at);
