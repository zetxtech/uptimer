import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { incidentStatementsForOutageAction } from '../src/monitor/outage-incident';
import { DatabaseSync, sqliteD1 } from './helpers/sqlite-d1';

const migrationsDir = new URL('../migrations/', import.meta.url);
const migrations = readdirSync(migrationsDir)
  .filter((file) => file.endsWith('.sql'))
  .sort();

function applyRange(
  database: InstanceType<typeof DatabaseSync>,
  pred: (name: string) => boolean,
): void {
  for (const name of migrations.filter(pred)) {
    database.exec(readFileSync(new URL(name, migrationsDir), 'utf8'));
  }
}

function columnNames(database: InstanceType<typeof DatabaseSync>, table: string): string[] {
  return (database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(
    (row) => row.name,
  );
}

describe('outage/incident lifecycle', () => {
  it('links an incident to the outage that opened it and resolves it on recovery', async () => {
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
          "INSERT INTO outages (monitor_id, started_at, initial_error, last_error) VALUES (1, 1700000000, 'HTTP 500', 'HTTP 500')",
        )
        .run();
      const d1 = sqliteD1(database);

      await d1.batch(incidentStatementsForOutageAction(d1, 'open', 1, 1700000000));

      const opened = database
        .prepare(
          'SELECT title, status, impact, started_at, resolved_at, outage_id, show_on_status_page FROM incidents',
        )
        .all();
      expect(opened).toEqual([
        {
          title: 'App',
          status: 'investigating',
          impact: 'major',
          started_at: 1700000000,
          resolved_at: null,
          outage_id: 1,
          show_on_status_page: 0,
        },
      ]);
      expect(
        database.prepare('SELECT incident_id, monitor_id FROM incident_monitors').all(),
      ).toEqual([{ incident_id: 1, monitor_id: 1 }]);

      // A repeated open statement (scheduler retry, probe replay) must not duplicate the incident.
      await d1.batch(incidentStatementsForOutageAction(d1, 'open', 1, 1700000000));
      expect(database.prepare('SELECT COUNT(*) AS count FROM incidents').get()).toMatchObject({
        count: 1,
      });

      database.prepare('UPDATE outages SET ended_at = 1700000300 WHERE id = 1').run();
      await d1.batch(incidentStatementsForOutageAction(d1, 'close', 1, 1700000300));

      expect(database.prepare('SELECT status, resolved_at FROM incidents').get()).toMatchObject({
        status: 'resolved',
        resolved_at: 1700000300,
      });

      // Replaying the close keeps the original resolution time.
      await d1.batch(incidentStatementsForOutageAction(d1, 'close', 1, 1700000300));
      expect(database.prepare('SELECT status, resolved_at FROM incidents').get()).toMatchObject({
        status: 'resolved',
        resolved_at: 1700000300,
      });

      // Operator-registered incidents are never touched by the automatic lifecycle.
      database
        .prepare(
          "INSERT INTO incidents (title, status, impact, started_at) VALUES ('Manual problem', 'investigating', 'minor', 1700000400)",
        )
        .run();
      database
        .prepare(
          "INSERT INTO outages (monitor_id, started_at, initial_error) VALUES (1, 1700000500, 'HTTP 404')",
        )
        .run();
      await d1.batch(incidentStatementsForOutageAction(d1, 'open', 1, 1700000500));
      const titles = database
        .prepare('SELECT title, status, outage_id FROM incidents ORDER BY id')
        .all();
      expect(titles).toEqual([
        { title: 'App', status: 'resolved', outage_id: 1 },
        { title: 'Manual problem', status: 'investigating', outage_id: null },
        { title: 'App', status: 'investigating', outage_id: 2 },
      ]);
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

      // 0052 is immutable history: the range stops there, so this pins the intermediate state
      // the later unification migration builds on.
      applyRange(database, (name) => name >= '0052' && name < '0053');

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
