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

function createDatabase(): DatabaseSync {
  const database = new DatabaseSync(':memory:');
  for (const name of files.filter((file) => file < '0054')) apply(database, name);
  apply(database, '0054_plugins.sql');
  return database;
}

describe('migration 0054 plugins', () => {
  it('creates the plugin state, job and key-value tables', () => {
    const database = createDatabase();
    try {
      const tables = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all<{ name: string }>()
        .map((row) => row.name);
      expect(tables).toContain('plugins');
      expect(tables).toContain('plugin_jobs');
      expect(tables).toContain('plugin_kv');

      database.exec(`
        INSERT INTO plugins (id, enabled, config_json, updated_at)
        VALUES ('demo', 0, '{"a":1}', 100)
      `);
      const plugin = database
        .prepare('SELECT id, enabled, config_json FROM plugins WHERE id = ?')
        .get<{ id: string; enabled: number; config_json: string }>('demo');
      expect(plugin).toEqual({ id: 'demo', enabled: 0, config_json: '{"a":1}' });

      database.exec(`
        INSERT INTO plugin_kv (plugin_id, key, value_json, updated_at)
        VALUES ('demo', 'cursor', '{"page":2}', 100)
        ON CONFLICT(plugin_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `);
      database.exec(`
        INSERT INTO plugin_kv (plugin_id, key, value_json, updated_at)
        VALUES ('demo', 'cursor', '{"page":3}', 200)
        ON CONFLICT(plugin_id, key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
      `);
      const kv = database
        .prepare('SELECT value_json, updated_at FROM plugin_kv WHERE plugin_id = ? AND key = ?')
        .get<{ value_json: string; updated_at: number }>('demo', 'cursor');
      expect(kv).toEqual({ value_json: '{"page":3}', updated_at: 200 });
    } finally {
      database.close();
    }
  });

  it('keeps one pending job per plugin key and rejects unknown statuses', () => {
    const database = createDatabase();
    try {
      const insertJob = (key: string, dueAt: number) => {
        database.exec(`
          INSERT INTO plugin_jobs (plugin_id, key, due_at, status, created_at, updated_at)
          VALUES ('demo', '${key}', ${dueAt}, 'pending', ${dueAt}, ${dueAt})
        `);
      };

      insertJob('dns:example.com', 100);
      expect(() => insertJob('dns:example.com', 200)).toThrow(/UNIQUE/i);

      // The uniqueness only covers pending jobs: a finished job releases the key.
      database.exec("UPDATE plugin_jobs SET status = 'done' WHERE key = 'dns:example.com'");
      insertJob('dns:example.com', 300);
      const pending = database
        .prepare("SELECT COUNT(*) AS count FROM plugin_jobs WHERE status = 'pending'")
        .get<{ count: number }>();
      expect(pending?.count).toBe(1);

      expect(() =>
        database.exec(`
          INSERT INTO plugin_jobs (plugin_id, key, due_at, status, created_at, updated_at)
          VALUES ('demo', 'other', 1, 'bogus', 1, 1)
        `),
      ).toThrow(/CHECK/i);
    } finally {
      database.close();
    }
  });
});
