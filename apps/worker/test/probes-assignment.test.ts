import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/monitor/tcp', () => ({ runTcpCheck: vi.fn() }));

import {
  filterDueMonitors,
  loadAssignedMonitors,
  monitorSupportsProbeKind,
  probeKindSupportsTcp,
  selectShardMonitors,
  type AssignedMonitor,
} from '../src/probes/assignment';
import { runProbeShard } from '../src/probes/shard-task';
import type { Env } from '../src/env';
import { createFakeD1Database } from './helpers/fake-d1';
import { DatabaseSync, sqliteD1 } from './helpers/sqlite-d1';

function monitor(id: number, overrides: Partial<AssignedMonitor> = {}): AssignedMonitor {
  return {
    id,
    name: `monitor-${id}`,
    type: 'http',
    target: 'https://example.com',
    intervalSec: 300,
    timeoutMs: 10_000,
    stateStatus: null,
    http: null,
    ...overrides,
  };
}

describe('probe assignment helpers', () => {
  it('keeps edge probes HTTP-only', () => {
    expect(probeKindSupportsTcp('edgeone')).toBe(false);
    expect(probeKindSupportsTcp('durable_object')).toBe(true);
    expect(monitorSupportsProbeKind('edgeone', 'http')).toBe(true);
    expect(monitorSupportsProbeKind('edgeone', 'tcp')).toBe(false);
  });

  it('spreads monitors across shards without overlap or gaps', () => {
    const monitors = [monitor(1), monitor(2), monitor(3), monitor(4), monitor(5)];

    const shard0 = selectShardMonitors(monitors, 0, 2).map((m) => m.id);
    const shard1 = selectShardMonitors(monitors, 1, 2).map((m) => m.id);

    expect(shard0).toEqual([2, 4]);
    expect(shard1).toEqual([1, 3, 5]);
    expect([...shard0, ...shard1].sort()).toEqual([1, 2, 3, 4, 5]);
  });

  it('returns every monitor when there is a single shard', () => {
    const monitors = [monitor(1), monitor(2)];
    expect(selectShardMonitors(monitors, 0, 1)).toHaveLength(2);
  });

  it('normalizes out-of-range shard indexes', () => {
    const monitors = [monitor(1), monitor(2), monitor(3)];
    expect(selectShardMonitors(monitors, 3, 3).map((m) => m.id)).toEqual([3]);
    // -1 wraps to the last shard (index 2), which owns ids where id % 3 === 2.
    expect(selectShardMonitors(monitors, -1, 3).map((m) => m.id)).toEqual([2]);
  });

  it('caches assigned monitor rows briefly between probe tasks', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    let queryCount = 0;
    const db = createFakeD1Database([
      {
        match: 'from monitors m',
        all: () => {
          queryCount += 1;
          return [
            {
              id: 1,
              name: 'API',
              type: 'http',
              target: 'https://example.com',
              interval_sec: 60,
              timeout_ms: 10_000,
              state_status: 'up',
              http_method: 'GET',
              http_headers_json: null,
              http_body: null,
              follow_redirects: 1,
              keep_cookies: 0,
              expected_status_json: null,
              forbidden_status_json: null,
              response_keyword: null,
              response_keyword_mode: null,
              response_forbidden_keyword: null,
              response_forbidden_keyword_mode: null,
            },
          ];
        },
      },
    ]);

    try {
      await loadAssignedMonitors(db, { id: 'cf-do-apac-ne', kind: 'durable_object' });
      await loadAssignedMonitors(db, { id: 'cf-do-apac-ne', kind: 'durable_object' });
      expect(queryCount).toBe(1);

      vi.advanceTimersByTime(15_001);
      await loadAssignedMonitors(db, { id: 'cf-do-apac-ne', kind: 'durable_object' });
      expect(queryCount).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('excludes paused monitors from the served assignment', async () => {
    const sql = new DatabaseSync(':memory:');
    try {
      sql.exec(`
        CREATE TABLE monitors (
          id INTEGER PRIMARY KEY, name TEXT, type TEXT, target TEXT, interval_sec INTEGER,
          timeout_ms INTEGER, is_active INTEGER, probe_mode TEXT, probe_ids_json TEXT,
          http_method TEXT,
          http_headers_json TEXT, http_body TEXT, follow_redirects INTEGER, keep_cookies INTEGER,
          expected_status_json TEXT, forbidden_status_json TEXT, response_keyword TEXT,
          response_keyword_mode TEXT, response_forbidden_keyword TEXT,
          response_forbidden_keyword_mode TEXT
        );
        CREATE TABLE monitor_state (monitor_id INTEGER PRIMARY KEY, status TEXT);
      `);
      const insertMonitor = sql.prepare(`
        INSERT INTO monitors (id, name, type, target, interval_sec, timeout_ms, is_active,
          probe_mode, probe_ids_json, follow_redirects, keep_cookies)
        VALUES (?, ?, 'http', 'https://example.com', 300, 10000, 1, 'multi_region',
          '["worker-overseas","edgeone-cn"]', 1, 0)
      `);
      insertMonitor.run(1, 'API');
      insertMonitor.run(2, 'Paused API');
      sql.exec("INSERT INTO monitor_state VALUES (1, 'up'), (2, 'paused')");

      const assigned = await loadAssignedMonitors(sqliteD1(sql), {
        id: 'edgeone-cn',
        kind: 'edgeone',
      });
      expect(assigned.map((monitor) => monitor.id)).toEqual([1]);
    } finally {
      sql.close();
    }
  });

  it('only serves monitors that selected the probe', async () => {
    const sql = new DatabaseSync(':memory:');
    try {
      sql.exec(`
        CREATE TABLE monitors (
          id INTEGER PRIMARY KEY, name TEXT, type TEXT, target TEXT, interval_sec INTEGER,
          timeout_ms INTEGER, is_active INTEGER, probe_mode TEXT, probe_ids_json TEXT,
          http_method TEXT,
          http_headers_json TEXT, http_body TEXT, follow_redirects INTEGER, keep_cookies INTEGER,
          expected_status_json TEXT, forbidden_status_json TEXT, response_keyword TEXT,
          response_keyword_mode TEXT, response_forbidden_keyword TEXT,
          response_forbidden_keyword_mode TEXT
        );
        CREATE TABLE monitor_state (monitor_id INTEGER PRIMARY KEY, status TEXT);
      `);
      const insertMonitor = sql.prepare(`
        INSERT INTO monitors (id, name, type, target, interval_sec, timeout_ms, is_active,
          probe_mode, probe_ids_json, follow_redirects, keep_cookies)
        VALUES (?, ?, 'http', 'https://example.com', 300, 10000, 1, 'multi_region', ?, 1, 0)
      `);
      insertMonitor.run(1, 'Default two regions', '["worker-overseas","edgeone-cn"]');
      insertMonitor.run(2, 'Picked a region', '["worker-overseas","edgeone-cn","cf-do-weur"]');
      insertMonitor.run(3, 'Legacy row', null);
      insertMonitor.run(4, 'Corrupt row', 'not-json');
      sql.exec("INSERT INTO monitor_state VALUES (1, 'up'), (2, 'up'), (3, 'up'), (4, 'up')");

      const regional = await loadAssignedMonitors(sqliteD1(sql), {
        id: 'cf-do-weur',
        kind: 'durable_object',
      });
      expect(regional.map((monitor) => monitor.id)).toEqual([2, 3, 4]);

      const overseas = await loadAssignedMonitors(sqliteD1(sql), {
        id: 'worker-overseas',
        kind: 'worker',
      });
      expect(overseas.map((monitor) => monitor.id)).toEqual([1, 2, 3, 4]);
    } finally {
      sql.close();
    }
  });

  it('probes monitors that have never been checked', () => {
    const due = filterDueMonitors([monitor(1, { intervalSec: 300 })], new Map(), 1_800_000_000);
    expect(due.map((m) => m.id)).toEqual([1]);
  });

  it('skips monitors checked within their interval', () => {
    const now = 1_800_000_000;
    const due = filterDueMonitors(
      [monitor(1, { intervalSec: 300 }), monitor(2, { intervalSec: 60 })],
      new Map([
        [1, now - 100],
        [2, now - 100],
      ]),
      now,
    );
    expect(due.map((m) => m.id)).toEqual([2]);
  });

  it('never probes paused monitors', () => {
    const due = filterDueMonitors(
      [monitor(1, { stateStatus: 'paused' })],
      new Map([[1, null]]),
      1_800_000_000,
    );
    expect(due).toHaveLength(0);
  });

  it('leaves heartbeat persistence to the dispatcher when a shard has no due checks', async () => {
    const db = createFakeD1Database([
      {
        match: 'from probes where id',
        first: () => ({
          id: 'cf-do',
          name: 'Cloudflare',
          kind: 'durable_object',
          scope: 'overseas',
          region: 'us',
          is_required: 1,
          config_version: 1,
        }),
      },
      { match: 'from monitors m left join monitor_state', all: () => [] },
    ]);
    const result = await runProbeShard({ DB: db } as Env, {} as ExecutionContext, {
      probeId: 'cf-do',
      shardIndex: 0,
      shardCount: 1,
    });
    expect(result.probed).toBe(0);
  });
});
