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

describe('migration 0053 unified incidents', () => {
  it('backfills every outage into a linked incident and re-points escalations at incidents', () => {
    const database = new DatabaseSync(':memory:');
    try {
      for (const name of files.filter((file) => file < '0053')) apply(database, name);

      database.exec(`
        INSERT INTO monitors (name, type, target, created_at, updated_at)
        VALUES ('API', 'http', 'https://example.com', 1, 1)
      `);
      database.exec(`
        INSERT INTO outages (id, monitor_id, started_at, ended_at, initial_error, last_error, title, acknowledged_at)
        VALUES (1, 1, 100, NULL, 'timeout', 'timeout', NULL, NULL),
               (2, 1, 200, 260, 'HTTP 500', 'HTTP 500', 'Custom title', 240)
      `);
      database.exec(`
        INSERT INTO outage_updates (outage_id, body, created_at, attachments)
        VALUES (2, 'Investigating the 500s', 230, '[{"name":"log.txt","data":"aGk="}]')
      `);
      database.exec(`
        INSERT INTO heartbeat_escalations (
          outage_id, monitor_id, due_at, primary_channel_ids_json, critical_alert, status, created_at
        ) VALUES (1, 1, 300, '[4]', 0, 'pending', 110)
      `);
      database.exec(`
        INSERT INTO incidents (id, title, status, impact, message, started_at)
        VALUES (9, 'Manual report', 'investigating', 'minor', 'Body', 150)
      `);
      database.exec(
        'INSERT INTO incident_monitors (incident_id, monitor_id, created_at) VALUES (9, 1, 150)',
      );

      for (const name of files.filter((file) => file >= '0053')) apply(database, name);

      const incidents = database
        .prepare(
          `SELECT id, title, status, impact, message, started_at, resolved_at, acknowledged_at, outage_id
           FROM incidents ORDER BY id`,
        )
        .all() as Array<Record<string, unknown>>;
      expect(incidents).toHaveLength(3);
      const byOutage = new Map(incidents.map((row) => [row.outage_id as number | null, row]));
      const openBackfill = byOutage.get(1);
      expect(openBackfill).toMatchObject({
        title: 'API',
        status: 'investigating',
        impact: 'major',
        message: null,
        started_at: 100,
        resolved_at: null,
        acknowledged_at: null,
      });
      const resolvedBackfill = byOutage.get(2);
      expect(resolvedBackfill).toMatchObject({
        title: 'Custom title',
        status: 'resolved',
        impact: 'major',
        message: null,
        started_at: 200,
        resolved_at: 260,
        acknowledged_at: 240,
      });
      expect(byOutage.get(null)).toMatchObject({
        id: 9,
        title: 'Manual report',
        status: 'investigating',
        impact: 'minor',
        message: 'Body',
      });

      const links = database
        .prepare('SELECT incident_id, monitor_id FROM incident_monitors ORDER BY incident_id')
        .all();
      expect(links).toEqual(
        [9, openBackfill?.id, resolvedBackfill?.id]
          .sort((a, b) => (a as number) - (b as number))
          .map((incidentId) => ({
            incident_id: incidentId,
            monitor_id: 1,
          })),
      );

      const updates = database
        .prepare(
          'SELECT incident_id, status, message, created_at, attachments FROM incident_updates',
        )
        .all();
      expect(updates).toEqual([
        {
          incident_id: resolvedBackfill?.id,
          status: null,
          message: 'Investigating the 500s',
          created_at: 230,
          attachments: '[{"name":"log.txt","data":"aGk="}]',
        },
      ]);

      const escalationColumns = (
        database.prepare('PRAGMA table_info(heartbeat_escalations)').all() as Array<{
          name: string;
        }>
      ).map((column) => column.name);
      expect(escalationColumns[0]).toBe('incident_id');
      const escalations = database
        .prepare('SELECT incident_id, monitor_id, due_at, status FROM heartbeat_escalations')
        .all();
      expect(escalations).toEqual([
        { incident_id: openBackfill?.id, monitor_id: 1, due_at: 300, status: 'pending' },
      ]);
    } finally {
      database.close();
    }
  });
});
