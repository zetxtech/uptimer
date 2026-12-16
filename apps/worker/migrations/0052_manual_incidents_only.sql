-- 问题 (incidents) are problems registered by operators; automatic monitor outages live in
-- outages (事件). The outage→incident mirror bridge from migrations 0035/0037 filled 问题 with
-- an automatic copy of every outage, so drop the bridge, its mirrored rows, and the bridge
-- column. Automatic events keep their lifecycle in `outages`; heartbeat escalations move from
-- the incident mirror onto the outage itself, and the acknowledgement for automatic events is
-- stored on `outages`.

DROP TRIGGER IF EXISTS trg_outage_create_incident;
DROP TRIGGER IF EXISTS trg_outage_resolve_incident;
DROP TRIGGER IF EXISTS trg_outage_remove_incident;
DROP TRIGGER IF EXISTS trg_outage_rename_incident;

ALTER TABLE outages ADD COLUMN acknowledged_at INTEGER;

CREATE TABLE heartbeat_escalations_v2 (
  outage_id INTEGER PRIMARY KEY REFERENCES outages(id) ON DELETE CASCADE,
  monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  due_at INTEGER NOT NULL,
  primary_channel_ids_json TEXT,
  critical_alert INTEGER NOT NULL DEFAULT 0 CHECK (critical_alert IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'escalated', 'cancelled')),
  created_at INTEGER NOT NULL,
  escalated_at INTEGER
);

INSERT INTO heartbeat_escalations_v2 (
  outage_id, monitor_id, due_at, primary_channel_ids_json,
  critical_alert, status, created_at, escalated_at
)
SELECT o.id, e.monitor_id, e.due_at, e.primary_channel_ids_json,
       e.critical_alert, e.status, e.created_at, e.escalated_at
FROM heartbeat_escalations e
JOIN incidents i ON i.id = e.incident_id
JOIN outages o ON o.id = i.outage_id;

DROP TABLE heartbeat_escalations;
ALTER TABLE heartbeat_escalations_v2 RENAME TO heartbeat_escalations;

CREATE INDEX idx_heartbeat_escalations_due
  ON heartbeat_escalations(status, due_at);

-- Manual incidents whose similar group was anchored on a removed automatic copy become their
-- own group again.
UPDATE incidents
SET similar_group_id = NULL
WHERE outage_id IS NULL
  AND similar_group_id IN (SELECT id FROM incidents WHERE outage_id IS NOT NULL);

DELETE FROM incident_updates
WHERE incident_id IN (SELECT id FROM incidents WHERE outage_id IS NOT NULL);

DELETE FROM incident_monitors
WHERE incident_id IN (SELECT id FROM incidents WHERE outage_id IS NOT NULL);

DELETE FROM incidents WHERE outage_id IS NOT NULL;

DROP INDEX IF EXISTS uq_incidents_outage_id;

ALTER TABLE incidents DROP COLUMN outage_id;
