import { readFileSync } from 'node:fs';
import { DatabaseSync } from './helpers/sqlite-d1';

import { describe, expect, it } from 'vitest';

const migration = readFileSync(
  new URL('../migrations/0045_outages_open_monitor_index.sql', import.meta.url),
  'utf8',
);

const openOutageSql = `
  SELECT id
  FROM outages
  WHERE monitor_id = ?1 AND ended_at IS NULL
`;

describe('open outage query plan', () => {
  it('uses the partial index for the current outage lookup', () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`
        CREATE TABLE outages (
          id INTEGER PRIMARY KEY,
          monitor_id INTEGER NOT NULL,
          started_at INTEGER NOT NULL,
          ended_at INTEGER,
          last_error TEXT
        );
        CREATE INDEX idx_outages_monitor_start
          ON outages(monitor_id, started_at);
      `);
      db.exec(migration);

      // Bind by numbered placeholder name: a positional argument for `?1` is rejected
      // by the SQLite implementation shipped with Node 22.
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${openOutageSql}`).all({ '?1': 7 }) as Array<{
        detail: string;
      }>;

      expect(plan.some((step) => step.detail.includes('idx_outages_open_monitor'))).toBe(true);
    } finally {
      db.close();
    }
  });
});
