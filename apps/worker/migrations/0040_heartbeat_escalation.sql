ALTER TABLE monitors ADD COLUMN heartbeat_escalation_delay_sec INTEGER DEFAULT 180
  CHECK (heartbeat_escalation_delay_sec IS NULL OR heartbeat_escalation_delay_sec BETWEEN 60 AND 86400);
ALTER TABLE monitors ADD COLUMN heartbeat_critical_alert INTEGER NOT NULL DEFAULT 0
  CHECK (heartbeat_critical_alert IN (0, 1));

CREATE TABLE heartbeat_escalations (
  incident_id INTEGER PRIMARY KEY REFERENCES incidents(id) ON DELETE CASCADE,
  monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  due_at INTEGER NOT NULL,
  primary_channel_ids_json TEXT,
  critical_alert INTEGER NOT NULL DEFAULT 0 CHECK (critical_alert IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'escalated', 'cancelled')),
  created_at INTEGER NOT NULL,
  escalated_at INTEGER
);

CREATE INDEX idx_heartbeat_escalations_due
  ON heartbeat_escalations(status, due_at);
