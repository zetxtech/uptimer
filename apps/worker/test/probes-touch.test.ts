import { describe, expect, it } from 'vitest';

import { touchProbe } from '../src/probes/core';
import { DatabaseSync, sqliteD1 } from './helpers/sqlite-d1';

describe('probe presence writes', () => {
  it('throttles presence updates while preserving newer result timestamps', async () => {
    const database = new DatabaseSync(':memory:');
    database.exec(`
      CREATE TABLE probes (
        id TEXT PRIMARY KEY,
        is_enabled INTEGER NOT NULL,
        offline_after_sec INTEGER NOT NULL,
        last_seen_at INTEGER,
        last_result_at INTEGER,
        updated_at INTEGER NOT NULL
      )
    `);
    database
      .prepare(
        'INSERT INTO probes (id, is_enabled, offline_after_sec, last_seen_at, last_result_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run('cn', 1, 900, 700, null, 700);
    const db = sqliteD1(database);

    await touchProbe(db, 'cn', 1000, null);
    await touchProbe(db, 'cn', 1100, null);
    let row = await db
      .prepare('SELECT last_seen_at, last_result_at, updated_at FROM probes WHERE id = ?1')
      .bind('cn')
      .first<{ last_seen_at: number; last_result_at: number | null; updated_at: number }>();
    expect(row).toEqual({ last_seen_at: 1000, last_result_at: null, updated_at: 1000 });

    await touchProbe(db, 'cn', 1100, 1100);
    await touchProbe(db, 'cn', 1100, 1100);
    row = await db
      .prepare('SELECT last_seen_at, last_result_at, updated_at FROM probes WHERE id = ?1')
      .bind('cn')
      .first<{ last_seen_at: number; last_result_at: number | null; updated_at: number }>();
    expect(row).toEqual({ last_seen_at: 1000, last_result_at: 1100, updated_at: 1100 });

    database.close();
  });
});
