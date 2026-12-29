/**
 * Automatic outages and manual reports are one record now: an incident.
 *
 * The scheduler and the probe ingest open/close `outages` inside their own batches; directly
 * after each of those writes these statements keep the linked incident in step: opening an
 * outage creates the incident that references it (title falls back to the monitor name, the
 * fallback the events UI used), closing one resolves that incident. Every statement is guarded,
 * so re-running a batch neither duplicates incidents nor reopens resolved ones.
 */
import type { OutageAction } from './state-machine';

const OPEN_INCIDENT_SQL = `
  INSERT INTO incidents (title, status, impact, started_at, outage_id, show_on_status_page)
  SELECT m.name, 'investigating', 'major', o.started_at, o.id, 0
  FROM outages o
  JOIN monitors m ON m.id = o.monitor_id
  WHERE o.monitor_id = ?1
    AND o.ended_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM incidents i WHERE i.outage_id = o.id)
`;

const LINK_INCIDENT_MONITOR_SQL = `
  INSERT OR IGNORE INTO incident_monitors (incident_id, monitor_id, created_at)
  SELECT i.id, o.monitor_id, i.started_at
  FROM incidents i
  JOIN outages o ON o.id = i.outage_id
  WHERE o.monitor_id = ?1 AND o.ended_at IS NULL
`;

const RESOLVE_INCIDENT_SQL = `
  UPDATE incidents
  SET status = 'resolved',
      resolved_at = COALESCE(resolved_at, ?2)
  WHERE status != 'resolved'
    AND outage_id IN (SELECT id FROM outages WHERE monitor_id = ?1 AND ended_at = ?2)
`;

type CachedStatements = {
  open: D1PreparedStatement;
  linkMonitor: D1PreparedStatement;
  resolve: D1PreparedStatement;
};

const statementsByDb = new WeakMap<D1Database, CachedStatements>();

function cachedStatements(db: D1Database): CachedStatements {
  let cached = statementsByDb.get(db);
  if (!cached) {
    cached = {
      open: db.prepare(OPEN_INCIDENT_SQL),
      linkMonitor: db.prepare(LINK_INCIDENT_MONITOR_SQL),
      resolve: db.prepare(RESOLVE_INCIDENT_SQL),
    };
    statementsByDb.set(db, cached);
  }
  return cached;
}

/**
 * Incident statements to append to the batch that just wrote the outage.
 * `at` is the timestamp the outage write used for `ended_at` (the close paths bind the same
 * value), so the resolve matches exactly the interval that was closed.
 */
export function incidentStatementsForOutageAction(
  db: D1Database,
  action: OutageAction,
  monitorId: number,
  at: number,
): D1PreparedStatement[] {
  const statements = cachedStatements(db);
  if (action === 'open') {
    return [statements.open.bind(monitorId), statements.linkMonitor.bind(monitorId)];
  }
  if (action === 'close') {
    return [statements.resolve.bind(monitorId, at)];
  }
  return [];
}
