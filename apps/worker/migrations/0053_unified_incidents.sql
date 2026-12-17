-- Automatic monitor outages (事件) and operator-registered problems (问题) are one record again:
-- `incidents` is the single event record, and every automatic incident links to the raw outage
-- episode it came from. This reverses migration 0052's bookkeeping (with the same shapes), but
-- this time the automatic rows are the designed model rather than a trigger-mirrored copy:
-- the scheduler/probe ingest creates the linked incident directly (src/monitor/outage-incident.ts),
-- and acknowledgements, titles, updates and attachments live on the incident only.

ALTER TABLE incidents ADD COLUMN outage_id INTEGER;

CREATE UNIQUE INDEX uq_incidents_outage_id
  ON incidents(outage_id)
  WHERE outage_id IS NOT NULL;

-- Backfill: every outage becomes an incident so history survives the merge.
-- Title falls back to the monitor name (the same fallback the events UI used), the outage's
-- custom title and acknowledgement move onto the incident, and open outages stay investigating.
INSERT INTO incidents (title, status, impact, message, started_at, resolved_at, acknowledged_at, outage_id)
SELECT
  COALESCE(NULLIF(TRIM(o.title), ''), m.name),
  CASE WHEN o.ended_at IS NULL THEN 'investigating' ELSE 'resolved' END,
  'major',
  NULL,
  o.started_at,
  o.ended_at,
  o.acknowledged_at,
  o.id
FROM outages o
JOIN monitors m ON m.id = o.monitor_id
WHERE NOT EXISTS (SELECT 1 FROM incidents i WHERE i.outage_id = o.id);

INSERT OR IGNORE INTO incident_monitors (incident_id, monitor_id, created_at)
SELECT i.id, o.monitor_id, i.started_at
FROM incidents i
JOIN outages o ON o.id = i.outage_id;

-- Human updates that lived on the outage timeline move to the incident timeline.
INSERT INTO incident_updates (incident_id, status, message, created_at, attachments)
SELECT i.id, NULL, u.body, u.created_at, u.attachments
FROM outage_updates u
JOIN incidents i ON i.outage_id = u.outage_id
WHERE NOT EXISTS (
  SELECT 1
  FROM incident_updates iu
  WHERE iu.incident_id = i.id
    AND iu.created_at = u.created_at
    AND iu.message = u.body
);

-- Heartbeat escalations track the incident they belong to, like before 0052.
CREATE TABLE heartbeat_escalations_unified (
  incident_id INTEGER PRIMARY KEY REFERENCES incidents(id) ON DELETE CASCADE,
  monitor_id INTEGER NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
  due_at INTEGER NOT NULL,
  primary_channel_ids_json TEXT,
  critical_alert INTEGER NOT NULL DEFAULT 0 CHECK (critical_alert IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'escalated', 'cancelled')),
  created_at INTEGER NOT NULL,
  escalated_at INTEGER
);

INSERT OR IGNORE INTO heartbeat_escalations_unified (
  incident_id, monitor_id, due_at, primary_channel_ids_json,
  critical_alert, status, created_at, escalated_at
)
SELECT i.id, e.monitor_id, e.due_at, e.primary_channel_ids_json,
       e.critical_alert, e.status, e.created_at, e.escalated_at
FROM heartbeat_escalations e
JOIN incidents i ON i.outage_id = e.outage_id;

DROP TABLE heartbeat_escalations;
ALTER TABLE heartbeat_escalations_unified RENAME TO heartbeat_escalations;

CREATE INDEX idx_heartbeat_escalations_due
  ON heartbeat_escalations(status, due_at);
