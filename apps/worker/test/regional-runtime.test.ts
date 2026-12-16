import { createRequire } from 'node:module';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { computeTodayPartialUptimeBatch, listHeartbeatsByMonitorId } from '../src/public/data';
import {
  materializeMonitorRuntimeTotals,
  readPublicMonitorRuntimeSnapshot,
  writePublicMonitorRuntimeSnapshot,
  runtimeEntryToHeartbeats,
  type PublicMonitorRuntimeSnapshot,
} from '../src/public/monitor-runtime';
import { refreshRegionalMonitorRuntimeSnapshot } from '../src/public/regional-runtime';
import { createFakeD1Database } from './helpers/fake-d1';

vi.mock('../src/public/monitor-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/public/monitor-runtime')>()),
  readPublicMonitorRuntimeSnapshot: vi.fn(),
  writePublicMonitorRuntimeSnapshot: vi.fn(),
}));

const { DatabaseSync } = createRequire(import.meta.url)(
  'node:sqlite',
) as typeof import('node:sqlite');

const DAY = 1_776_211_200;

function fixture() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(`
    CREATE TABLE check_results (
      id INTEGER PRIMARY KEY, monitor_id INTEGER, checked_at INTEGER,
      status TEXT, latency_ms INTEGER
    );
    CREATE INDEX idx_check_results_monitor_time ON check_results(monitor_id, checked_at);
    CREATE TABLE outages (monitor_id INTEGER, started_at INTEGER, ended_at INTEGER);
    CREATE INDEX idx_outages_monitor_time ON outages(monitor_id, started_at);
    CREATE TABLE monitors (id INTEGER PRIMARY KEY, interval_sec INTEGER, created_at INTEGER,
      is_active INTEGER, probe_mode TEXT);
    CREATE TABLE monitor_state (monitor_id INTEGER PRIMARY KEY, status TEXT, last_checked_at INTEGER);
  `);
  const ranges: number[][] = [];
  const plans: string[] = [];
  const historyQueries: string[] = [];
  const historyMonitorIds: number[][] = [];
  const db = createFakeD1Database([
    {
      match: () => true,
      all: (args, query) => {
        const bindings = Object.fromEntries(
          args.map((value, index) => [`?${index + 1}`, value]),
        ) as Record<string, number>;
        if (query.startsWith('with input')) ranges.push(args.slice(0, 2) as number[]);
        if (query.includes('from check_results')) {
          if (query.includes('union all')) historyQueries.push(query);
          if (query.includes('latency_ms')) {
            historyMonitorIds.push(args.slice(1).map((value) => Number(value)));
          }
          plans.push(
            ...sql
              .prepare('EXPLAIN QUERY PLAN ' + query)
              .all(bindings)
              .map((row) => String(row.detail)),
          );
        }
        const stmt = sql.prepare(query);
        return args.length ? stmt.all(bindings) : stmt.all();
      },
    },
  ]);
  return { sql, db, ranges, plans, historyQueries, historyMonitorIds };
}

describe('public runtime database efficiency', () => {
  afterEach(() => vi.resetAllMocks());

  it('limits each indexed history lookup before combining monitor rows', async () => {
    const { sql, db, plans, historyQueries } = fixture();
    try {
      const insert = sql.prepare('INSERT INTO check_results VALUES (NULL, ?, ?, ?, ?)');
      for (let i = 0; i < 5_000; i++) {
        for (let monitorId = 1; monitorId <= 8; monitorId++) {
          insert.run(monitorId, i, 'up', i);
        }
      }
      insert.run(1, 4_999, 'down', null);
      const rows = await listHeartbeatsByMonitorId(db, [1, 2, 3, 4, 5, 6, 7, 8, 1], 3);
      expect(rows.get(1)).toEqual([
        { checked_at: 4_999, status: 'down', latency_ms: null },
        { checked_at: 4_999, status: 'up', latency_ms: 4_999 },
        { checked_at: 4_998, status: 'up', latency_ms: 4_998 },
      ]);
      expect(rows.get(2)).toHaveLength(3);
      expect(rows.get(8)).toHaveLength(3);
      expect(historyQueries).toHaveLength(2);
      expect(historyQueries.map((query) => (query.match(/union all/gi) ?? []).length)).toEqual([
        4, 2,
      ]);
      expect(plans.filter((line) => line.includes('idx_check_results_monitor_time'))).toHaveLength(
        8,
      );
      expect(plans.some((line) => line.includes('SCAN check_results'))).toBe(false);
      expect(await listHeartbeatsByMonitorId(db, [1], 0)).toEqual(new Map());
    } finally {
      sql.close();
    }
  });

  it('refreshes regional history and computes only the elapsed interval after a checkpoint', async () => {
    const { sql, db, ranges } = fixture();
    try {
      sql.prepare("INSERT INTO monitors VALUES (1, 60, ?, 1, 'multi_region')").run(DAY - 3_600);
      const insert = sql.prepare('INSERT INTO check_results VALUES (NULL, 1, ?, ?, ?)');
      insert.run(DAY - 60, 'up', 20);
      insert.run(DAY, 'up', 21);
      insert.run(DAY + 60, 'up', 22);
      sql.prepare("INSERT INTO monitor_state VALUES (1, 'up', ?)").run(DAY + 60);
      let snapshot: PublicMonitorRuntimeSnapshot = {
        version: 1,
        generated_at: DAY,
        day_start_at: DAY,
        monitors: [],
      };
      vi.mocked(readPublicMonitorRuntimeSnapshot).mockImplementation(async () => snapshot);
      vi.mocked(writePublicMonitorRuntimeSnapshot).mockImplementation(async (_, next) => {
        snapshot = next;
      });
      await expect(refreshRegionalMonitorRuntimeSnapshot(db, DAY + 65)).resolves.toBe(true);
      expect(ranges).toEqual([[DAY, DAY + 60]]);
      expect(snapshot.monitors[0]).toMatchObject({ materialized_at: DAY + 60, uptime_sec: 60 });

      insert.run(DAY + 120, 'down', null);
      sql.prepare('INSERT INTO outages VALUES (1, ?, NULL)').run(DAY + 120);
      sql.prepare("UPDATE monitor_state SET status = 'down', last_checked_at = ?").run(DAY + 120);
      await expect(refreshRegionalMonitorRuntimeSnapshot(db, DAY + 125)).resolves.toBe(true);
      expect(ranges).toEqual([
        [DAY, DAY + 60],
        [DAY + 60, DAY + 120],
      ]);
      expect(snapshot.monitors[0]).toMatchObject({ materialized_at: DAY + 120, uptime_sec: 120 });
      expect(runtimeEntryToHeartbeats(snapshot.monitors[0]!)[0]).toMatchObject({
        checked_at: DAY + 120,
        status: 'down',
      });
      const exact = await computeTodayPartialUptimeBatch(
        db,
        [{ id: 1, interval_sec: 60, created_at: DAY - 3_600, last_checked_at: DAY + 120 }],
        DAY,
        DAY + 125,
      );
      expect(materializeMonitorRuntimeTotals(snapshot.monitors[0]!, DAY + 125)).toEqual(
        exact.get(1),
      );
    } finally {
      sql.close();
    }
  });

  it('does not re-read history for monitors whose state has not advanced', async () => {
    const { sql, db, historyMonitorIds } = fixture();
    try {
      sql.prepare("INSERT INTO monitors VALUES (1, 60, ?, 1, 'multi_region')").run(DAY - 7_200);
      sql.prepare("INSERT INTO monitors VALUES (2, 3_600, ?, 1, 'multi_region')").run(DAY - 7_200);
      const insert = sql.prepare('INSERT INTO check_results VALUES (NULL, ?, ?, ?, ?)');
      insert.run(1, DAY - 120, 'up', 10);
      insert.run(1, DAY - 60, 'up', 11);
      insert.run(2, DAY - 3_600, 'up', 12);
      sql.prepare('INSERT INTO monitor_state VALUES (?, ?, ?)').run(1, 'up', DAY - 60);
      sql.prepare('INSERT INTO monitor_state VALUES (?, ?, ?)').run(2, 'up', DAY - 3_600);

      let snapshot: PublicMonitorRuntimeSnapshot = {
        version: 1,
        generated_at: DAY,
        day_start_at: DAY,
        monitors: [],
      };
      vi.mocked(readPublicMonitorRuntimeSnapshot).mockImplementation(async () => snapshot);
      vi.mocked(writePublicMonitorRuntimeSnapshot).mockImplementation(async (_, next) => {
        snapshot = next;
      });

      await expect(refreshRegionalMonitorRuntimeSnapshot(db, DAY)).resolves.toBe(true);
      expect(historyMonitorIds.flat().sort((a, b) => a - b)).toEqual([1, 2]);

      // Only monitor 1 receives a new check; monitor 2 keeps its stored entry untouched.
      insert.run(1, DAY + 60, 'up', 13);
      sql
        .prepare('UPDATE monitor_state SET last_checked_at = ? WHERE monitor_id = ?')
        .run(DAY + 60, 1);
      historyMonitorIds.length = 0;

      await expect(refreshRegionalMonitorRuntimeSnapshot(db, DAY + 120)).resolves.toBe(true);
      expect(historyMonitorIds.flat()).toEqual([1]);
      expect(snapshot.monitors.map((entry) => entry.monitor_id)).toEqual([1, 2]);
    } finally {
      sql.close();
    }
  });

  it('aligns checkpoints to the minute so same-minute monitors share one batch call', async () => {
    const { sql, db, ranges } = fixture();
    try {
      sql.prepare("INSERT INTO monitors VALUES (1, 60, ?, 1, 'multi_region')").run(DAY - 7_200);
      sql.prepare("INSERT INTO monitors VALUES (2, 60, ?, 1, 'multi_region')").run(DAY - 7_200);
      const insert = sql.prepare('INSERT INTO check_results VALUES (NULL, ?, ?, ?, ?)');
      insert.run(1, DAY - 35, 'up', 10);
      insert.run(1, DAY + 35, 'up', 11);
      insert.run(2, DAY - 11, 'up', 12);
      insert.run(2, DAY + 49, 'up', 13);
      sql.prepare('INSERT INTO monitor_state VALUES (?, ?, ?)').run(1, 'up', DAY + 35);
      sql.prepare('INSERT INTO monitor_state VALUES (?, ?, ?)').run(2, 'up', DAY + 49);

      let snapshot: PublicMonitorRuntimeSnapshot = {
        version: 1,
        generated_at: DAY,
        day_start_at: DAY,
        monitors: [],
      };
      vi.mocked(readPublicMonitorRuntimeSnapshot).mockImplementation(async () => snapshot);
      vi.mocked(writePublicMonitorRuntimeSnapshot).mockImplementation(async (_, next) => {
        snapshot = next;
      });

      // The first refresh only observes sub-minute checks: the aligned checkpoint is still the
      // day start, so nothing needs a batch call.
      await expect(refreshRegionalMonitorRuntimeSnapshot(db, DAY + 60)).resolves.toBe(true);
      expect(ranges).toEqual([]);
      expect(snapshot.monitors.map((entry) => entry.materialized_at)).toEqual([DAY, DAY]);

      insert.run(1, DAY + 95, 'up', 14);
      insert.run(2, DAY + 110, 'up', 15);
      sql
        .prepare('UPDATE monitor_state SET last_checked_at = ? WHERE monitor_id = ?')
        .run(DAY + 95, 1);
      sql
        .prepare('UPDATE monitor_state SET last_checked_at = ? WHERE monitor_id = ?')
        .run(DAY + 110, 2);

      // Both monitors advanced in the same minute: a single batch call covers both.
      await expect(refreshRegionalMonitorRuntimeSnapshot(db, DAY + 120)).resolves.toBe(true);
      expect(ranges).toEqual([[DAY, DAY + 60]]);
      expect(snapshot.monitors.map((entry) => entry.materialized_at)).toEqual([DAY + 60, DAY + 60]);

      const exact = await computeTodayPartialUptimeBatch(
        db,
        [
          { id: 1, interval_sec: 60, created_at: DAY - 7_200, last_checked_at: DAY + 95 },
          { id: 2, interval_sec: 60, created_at: DAY - 7_200, last_checked_at: DAY + 110 },
        ],
        DAY,
        DAY + 120,
      );
      for (const entry of snapshot.monitors) {
        expect(materializeMonitorRuntimeTotals(entry, DAY + 120)).toEqual(
          exact.get(entry.monitor_id),
        );
      }
    } finally {
      sql.close();
    }
  });
});
