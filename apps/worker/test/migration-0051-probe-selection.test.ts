import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { DatabaseSync } from './helpers/sqlite-d1';

const migrationsDir = new URL('../migrations/', import.meta.url);
const files = readdirSync(migrationsDir)
  .filter((name) => name.endsWith('.sql'))
  .sort();

function apply(database: DatabaseSync, name: string): void {
  database.exec(readFileSync(new URL(name, migrationsDir), 'utf8'));
}

describe('migration 0051 per-monitor probe selection', () => {
  it('pins existing multi-region monitors to the two-region default and re-enables the regional probes', () => {
    const database = new DatabaseSync(':memory:');
    try {
      for (const name of files.filter((file) => file < '0051')) apply(database, name);

      database.exec(`
        INSERT INTO monitors (name, type, target, probe_mode, created_at, updated_at)
        VALUES ('Existing', 'http', 'https://example.com', 'multi_region', 1, 1),
               ('Worker', 'http', 'https://example.com', 'worker', 1, 1)
      `);

      for (const name of files.filter((file) => file >= '0051')) apply(database, name);

      const rows = database
        .prepare('SELECT name, probe_mode, probe_ids_json FROM monitors ORDER BY id')
        .all() as Array<{ name: string; probe_mode: string; probe_ids_json: string | null }>;
      expect(rows).toEqual([
        {
          name: 'Existing',
          probe_mode: 'multi_region',
          probe_ids_json: '["worker-overseas","edgeone-cn"]',
        },
        { name: 'Worker', probe_mode: 'worker', probe_ids_json: null },
      ]);

      const enabled = database
        .prepare("SELECT COUNT(*) AS count FROM probes WHERE id LIKE 'cf-do-%' AND is_enabled = 1")
        .get() as { count: number };
      expect(enabled.count).toBe(7);
    } finally {
      database.close();
    }
  });
});
