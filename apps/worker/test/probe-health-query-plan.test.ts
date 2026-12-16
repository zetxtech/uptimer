import { readFileSync } from 'node:fs';
import { DatabaseSync } from './helpers/sqlite-d1';

import { describe, expect, it } from 'vitest';

const probeOrderMigration = readFileSync(
  new URL('../migrations/0044_probe_health_events_pending_probe_order.sql', import.meta.url),
  'utf8',
);
const pendingAgeMigration = readFileSync(
  new URL('../migrations/0048_probe_health_events_pending_age_index.sql', import.meta.url),
  'utf8',
);

const listPendingSql = `
  SELECT e.event_key, e.probe_id, e.event_type, e.occurred_at, e.last_seen_at,
         e.probe_name, e.scope, e.region
  FROM probe_health_events e JOIN probes p ON p.id = e.probe_id
  WHERE e.completed_at IS NULL AND e.occurred_at >= ?1 AND p.is_enabled = 1
    AND NOT EXISTS (
      SELECT 1 FROM probe_health_events earlier
      WHERE earlier.probe_id = e.probe_id AND earlier.completed_at IS NULL
        AND earlier.occurred_at >= ?1
        AND (earlier.occurred_at < e.occurred_at OR
          (earlier.occurred_at = e.occurred_at AND earlier.event_key < e.event_key))
    )
  ORDER BY e.last_attempt_at, e.occurred_at, e.event_key
  LIMIT ?2
`;

describe('probe health event query plan', () => {
  it('scopes the pending scan to the delivery window and the earlier lookup to the probe', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE probes (
          id TEXT PRIMARY KEY,
          is_enabled INTEGER NOT NULL
        );
        CREATE TABLE probe_health_events (
          event_key TEXT PRIMARY KEY,
          probe_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          occurred_at INTEGER NOT NULL,
          last_seen_at INTEGER,
          probe_name TEXT NOT NULL,
          scope TEXT NOT NULL,
          region TEXT NOT NULL,
          last_attempt_at INTEGER,
          completed_at INTEGER
        );
        CREATE INDEX idx_probe_health_events_pending
          ON probe_health_events(completed_at, last_attempt_at, occurred_at);
      `);
      db.exec(probeOrderMigration);
      db.exec(pendingAgeMigration);

      // Bind by numbered placeholder name: positional arguments for `?1`/`?2` are
      // rejected by the SQLite implementation shipped with Node 22.
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${listPendingSql}`)
        .all({ '?1': 0, '?2': 5 }) as Array<{ detail: string }>;

      // The outer pending scan seeks (completed_at IS NULL, occurred_at >= ?1) through the
      // age index instead of touching every pending event ever recorded.
      expect(plan.some((step) => step.detail.includes('idx_probe_health_events_pending_age'))).toBe(
        true,
      );
      // The earlier-event probe for a given event stays on the probe-scoped index.
      expect(
        plan.some((step) => step.detail.includes('idx_probe_health_events_pending_probe_order')),
      ).toBe(true);
    } finally {
      db.close();
    }
  });
});
