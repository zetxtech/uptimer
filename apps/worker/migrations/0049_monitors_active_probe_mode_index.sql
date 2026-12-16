-- The due-probe dispatch prefilter joins monitors by (is_active, probe_mode) every cron tick;
-- without a real index SQLite builds an automatic covering index for each execution.
CREATE INDEX IF NOT EXISTS idx_monitors_active_probe_mode
  ON monitors(is_active, probe_mode);
