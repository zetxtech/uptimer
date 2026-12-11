import { describe, expect, it } from 'vitest';

import {
  readPublicSnapshotFragments,
  writePublicSnapshotFragments,
} from '../src/snapshots/public-fragments';
import { DatabaseSync, sqliteD1 } from './helpers/sqlite-d1';

describe('public snapshot fragments', () => {
  it('does not rewrite unchanged fragment bodies for newer snapshot generations', async () => {
    const database = new DatabaseSync(':memory:');
    database.exec(`
      CREATE TABLE public_snapshot_fragments (
        snapshot_key TEXT NOT NULL,
        fragment_key TEXT NOT NULL,
        generated_at INTEGER NOT NULL,
        body_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (snapshot_key, fragment_key)
      )
    `);
    const db = sqliteD1(database);
    const first = {
      snapshotKey: 'homepage:monitors',
      fragmentKey: 'monitor:1',
      generatedAt: 100,
      bodyJson: '{"id":1,"status":"up"}',
      updatedAt: 100,
    };

    await writePublicSnapshotFragments(db, [first]);
    await writePublicSnapshotFragments(db, [{ ...first, generatedAt: 160, updatedAt: 160 }]);

    await expect(readPublicSnapshotFragments(db, first.snapshotKey)).resolves.toEqual([
      {
        fragment_key: first.fragmentKey,
        generated_at: first.generatedAt,
        body_json: first.bodyJson,
        updated_at: first.updatedAt,
      },
    ]);

    await writePublicSnapshotFragments(db, [
      { ...first, generatedAt: 160, updatedAt: 160, bodyJson: '{"id":1,"status":"down"}' },
    ]);

    await expect(readPublicSnapshotFragments(db, first.snapshotKey)).resolves.toMatchObject([
      { generated_at: 160, body_json: '{"id":1,"status":"down"}', updated_at: 160 },
    ]);
    database.close();
  });
});
