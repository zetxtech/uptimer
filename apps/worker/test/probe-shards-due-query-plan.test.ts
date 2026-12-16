import { readFileSync } from 'node:fs';
import { DatabaseSync } from './helpers/sqlite-d1';

import { describe, expect, it } from 'vitest';

const migration = readFileSync(
  new URL('../migrations/0049_monitors_active_probe_mode_index.sql', import.meta.url),
  'utf8',
);

const dueProbeShardsSql = `
  SELECT p.id AS probe_id, (m.id % ?1) AS shard_index
  FROM probes p
  JOIN monitors m
    ON m.is_active = 1
   AND m.probe_mode = 'multi_region'
  LEFT JOIN monitor_probe_state s
    ON s.probe_id = p.id
   AND s.monitor_id = m.id
  LEFT JOIN monitor_state ms
    ON ms.monitor_id = m.id
  WHERE p.kind = 'durable_object'
    AND p.is_enabled = 1
    AND (
      m.probe_ids_json IS NULL
      OR EXISTS (
        SELECT 1 FROM json_each(m.probe_ids_json) AS selected
        WHERE selected.value = p.id
      )
    )
    AND (ms.status IS NULL OR ms.status <> 'paused')
    AND (s.last_checked_at IS NULL OR s.last_checked_at <= ?2 - m.interval_sec)
  GROUP BY p.id, shard_index
`;

describe('due probe shards query plan', () => {
  it('joins monitors through the active probe-mode index instead of an automatic index', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE probes (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          is_enabled INTEGER NOT NULL
        );
        CREATE TABLE monitors (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          is_active INTEGER NOT NULL,
          probe_mode TEXT NOT NULL,
          probe_ids_json TEXT,
          interval_sec INTEGER NOT NULL
        );
        CREATE TABLE monitor_probe_state (
          monitor_id INTEGER NOT NULL,
          probe_id TEXT NOT NULL,
          last_checked_at INTEGER,
          PRIMARY KEY (monitor_id, probe_id)
        );
        CREATE TABLE monitor_state (
          monitor_id INTEGER PRIMARY KEY,
          status TEXT NOT NULL
        );
      `);
      db.exec(migration);

      // Bind by numbered placeholder name: positional arguments for `?1`/`?2` are
      // rejected by the SQLite implementation shipped with Node 22.
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${dueProbeShardsSql}`)
        .all({ '?1': 3, '?2': 1_797_429_000 }) as Array<{ detail: string }>;

      expect(plan.some((step) => step.detail.includes('idx_monitors_active_probe_mode'))).toBe(
        true,
      );
      expect(plan.some((step) => step.detail.includes('AUTOMATIC'))).toBe(false);
    } finally {
      db.close();
    }
  });
});
