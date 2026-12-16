import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { DatabaseSync } from './helpers/sqlite-d1';

const migrationsDir = new URL('../migrations/', import.meta.url);
const migrations = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.sql'))
  .sort();

function applyRange(database: DatabaseSync, pred: (name: string) => boolean): void {
  for (const name of migrations.filter(pred)) {
    database.exec(readFileSync(new URL(name, migrationsDir), 'utf8'));
  }
}

function columnNames(database: DatabaseSync, table: string): string[] {
  return (database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

describe('automatic events stay in outages, incidents stay manual', () => {
  it('never creates an incident for an automatic outage', () => {
    const database = new DatabaseSync(':memory:');
    try {
      applyRange(database, () => true);
      database
        .prepare(
          "INSERT INTO monitors (name, type, target) VALUES ('App', 'http', 'https://example.com')",
        )
        .run();
      database
        .prepare(
          "INSERT INTO outages (monitor_id, started_at, initial_error) VALUES (1, 1700000000, 'HTTP 500')",
        )
        .run();
      database.prepare('UPDATE outages SET ended_at = 1700000300 WHERE id = 1').run();

      expect(database.prepare('SELECT COUNT(*) AS count FROM incidents').get()).toMatchObject({
        count: 0,
      });

      database
        .prepare(
          "INSERT INTO incidents (title, status, impact, started_at) VALUES ('Manual problem', 'investigating', 'major', 1700000400)",
        )
        .run();
      expect(database.prepare('SELECT COUNT(*) AS count FROM incidents').get()).toMatchObject({
        count: 1,
      });
    } finally {
      database.close();
    }
  });

  it('migration 0052 purges mirrored rows and re-homes heartbeat escalations onto the outage', () => {
    const database = new DatabaseSync(':memory:');
    try {
      applyRange(database, (name) => name < '0052');
      database
        .prepare(
          "INSERT INTO monitors (name, type, target) VALUES ('App', 'http', 'https://example.com')",
        )
        .run();
      const outageId = Number(
        database
          .prepare(
            "INSERT INTO outages (monitor_id, started_at, initial_error) VALUES (1, 1700000000, 'HTTP 500')",
          )
          .run().lastInsertRowid,
      );

      const mirror = database
        .prepare('SELECT id FROM incidents WHERE outage_id = ?')
        .get(outageId) as { id: number } | undefined;
      expect(mirror).toBeDefined();

      database
        .prepare(
          "INSERT INTO incident_updates (incident_id, status, message) VALUES (?, NULL, 'Investigating')",
        )
        .run(mirror?.id);
      database
        .prepare('INSERT OR IGNORE INTO incident_monitors (incident_id, monitor_id) VALUES (?, 1)')
        .run(mirror?.id);
      const manualId = Number(
        database
          .prepare(
            "INSERT INTO incidents (title, status, impact, started_at, similar_group_id) VALUES ('Manual problem', 'investigating', 'major', 1700000400, ?)",
          )
          .run(mirror?.id).lastInsertRowid,
      );
      database
        .prepare(
          "INSERT INTO heartbeat_escalations (incident_id, monitor_id, due_at, status, created_at) VALUES (?, 1, 1700000600, 'pending', 1700000500)",
        )
        .run(mirror?.id);
      database
        .prepare(
          "INSERT INTO heartbeat_escalations (incident_id, monitor_id, due_at, status, created_at) VALUES (?, 1, 1700000700, 'pending', 1700000500)",
        )
        .run(manualId);

      applyRange(database, (name) => name >= '0052');

      // Automatic copies are gone; the manual registration survives with a fresh group.
      const incidents = database
        .prepare('SELECT id, title, similar_group_id FROM incidents ORDER BY id')
        .all() as Array<{ id: number; title: string; similar_group_id: number | null }>;
      expect(incidents).toEqual([
        { id: manualId, title: 'Manual problem', similar_group_id: null },
      ]);
      expect(
        database
          .prepare('SELECT COUNT(*) AS count FROM incident_updates WHERE incident_id = ?')
          .get(mirror?.id),
      ).toMatchObject({ count: 0 });
      expect(
        database
          .prepare('SELECT COUNT(*) AS count FROM incident_monitors WHERE incident_id = ?')
          .get(mirror?.id),
      ).toMatchObject({ count: 0 });

      // Escalations now point at the outage itself; the manual-incident one is dropped.
      expect(
        database
          .prepare('SELECT outage_id, status FROM heartbeat_escalations ORDER BY outage_id')
          .all(),
      ).toEqual([{ outage_id: outageId, status: 'pending' }]);

      // The bridge column and triggers are gone, and outages gained the acknowledgement state.
      expect(columnNames(database, 'incidents')).not.toContain('outage_id');
      expect(columnNames(database, 'outages')).toContain('acknowledged_at');
      expect(columnNames(database, 'heartbeat_escalations')).toContain('outage_id');
      expect(
        database
          .prepare(
            "SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'trg_outage%'",
          )
          .all(),
      ).toEqual([]);
    } finally {
      database.close();
    }
  });
});
