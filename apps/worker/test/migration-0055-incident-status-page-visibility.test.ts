import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { incidentStatementsForOutageAction } from '../src/monitor/outage-incident';
import { DatabaseSync, sqliteD1 } from './helpers/sqlite-d1';

const migrationsDir = new URL('../migrations/', import.meta.url);

describe('migration 0055 incident status-page visibility', () => {
  it('hides historical and new automatic incidents and shows manual incidents by default', async () => {
    const database = new DatabaseSync(':memory:');
    try {
      for (const name of readdirSync(migrationsDir)
        .filter((file) => file.endsWith('.sql') && file < '0055')
        .sort()) {
        database.exec(readFileSync(new URL(name, migrationsDir), 'utf8'));
      }

      database.exec(`
        INSERT INTO monitors (id, name, type, target, created_at)
        VALUES (1, 'API', 'http', 'https://example.com', 100);
        INSERT INTO outages (id, monitor_id, started_at)
        VALUES (1, 1, 110);
        INSERT INTO incidents (id, title, status, impact, started_at, outage_id)
        VALUES (1, 'Automatic event', 'investigating', 'major', 110, 1);
        INSERT INTO incidents (id, title, status, impact, started_at)
        VALUES (2, 'Manual report', 'investigating', 'minor', 120);
      `);

      database.exec(
        readFileSync(new URL('0055_incident_status_page_visibility.sql', migrationsDir), 'utf8'),
      );

      const rows = database
        .prepare('SELECT id, show_on_status_page FROM incidents ORDER BY id')
        .all<{ id: number; show_on_status_page: number }>();
      expect(rows).toEqual([
        { id: 1, show_on_status_page: 0 },
        { id: 2, show_on_status_page: 1 },
      ]);

      database.exec(
        `
          INSERT INTO incidents (id, title, status, impact, started_at)
          VALUES (3, 'New manual report', 'investigating', 'minor', 130);
        `,
      );
      const newRows = database
        .prepare('SELECT id, show_on_status_page FROM incidents WHERE id = 3')
        .all<{ id: number; show_on_status_page: number }>();
      expect(newRows).toEqual([{ id: 3, show_on_status_page: 1 }]);

      database.exec(`
        INSERT INTO outages (id, monitor_id, started_at)
        VALUES (2, 1, 140);
      `);
      const d1 = sqliteD1(database);
      await d1.batch(incidentStatementsForOutageAction(d1, 'open', 1, 140));

      const automatic = database
        .prepare('SELECT show_on_status_page FROM incidents WHERE outage_id = 2')
        .get<{ show_on_status_page: number }>();
      expect(automatic).toEqual({ show_on_status_page: 0 });
    } finally {
      database.close();
    }
  });
});
