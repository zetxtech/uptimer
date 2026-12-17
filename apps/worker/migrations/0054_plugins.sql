-- Plugins: operator-written automation that hooks into monitor events (monitor down/recovered)
-- and scheduled jobs. Plugin code lives in the repository under `plugins/`; the database only
-- stores per-plugin state, so toggles and configuration survive deploys.

CREATE TABLE plugins (
  id TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 0 CHECK (enabled IN (0, 1)),
  config_json TEXT,
  updated_at INTEGER NOT NULL,
  last_run_at INTEGER,
  last_error TEXT
);

-- Deferred actions a plugin requested (for example "switch DNS if still down in 5 minutes").
-- The partial unique index makes schedule() idempotent per key while an action is pending.
CREATE TABLE plugin_jobs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  plugin_id TEXT NOT NULL,
  key TEXT NOT NULL,
  monitor_id INTEGER,
  due_at INTEGER NOT NULL,
  payload_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'running', 'done', 'failed', 'cancelled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX uq_plugin_jobs_pending_key
  ON plugin_jobs(plugin_id, key)
  WHERE status = 'pending';

CREATE INDEX idx_plugin_jobs_due
  ON plugin_jobs(status, due_at);

CREATE INDEX idx_plugin_jobs_recent
  ON plugin_jobs(plugin_id, id DESC);

-- Small per-plugin scratch space (previous DNS value, fingerprints, cursors, ...).
CREATE TABLE plugin_kv (
  plugin_id TEXT NOT NULL,
  key TEXT NOT NULL,
  value_json TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (plugin_id, key)
);
