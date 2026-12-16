import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';

vi.mock('../src/monitor/tcp', () => ({ runTcpCheck: vi.fn() }));

import type { Env } from '../src/env';
import { handleError } from '../src/middleware/errors';
import { adminRoutes } from '../src/routes/admin';
import { adminAnalyticsRoutes } from '../src/routes/admin-analytics';
import { createFakeD1Database } from './helpers/fake-d1';
import { DatabaseSync, sqliteD1 } from './helpers/sqlite-d1';

describe('probe history API', () => {
  it('returns independent time series and bounded bucket sizes', async () => {
    const now = 1_800_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    let queryArgs: unknown[] = [];
    const env = {
      DB: createFakeD1Database([
        { match: 'select id, type from monitors', first: () => ({ id: 1, type: 'http' }) },
        {
          match: 'left join probe_check_results',
          all: (args) => {
            queryArgs = args;
            return [
              {
                probe_id: 'cn',
                probe_name: 'China',
                scope: 'domestic',
                region: 'cn',
                bucket_at: now - 300,
                avg_latency_ms: 80,
                checks_up: 2,
                checks_down: 1,
                checks_unknown: 0,
              },
              {
                probe_id: 'us',
                probe_name: 'US',
                scope: 'overseas',
                region: 'us',
                bucket_at: now - 300,
                avg_latency_ms: 200,
                checks_up: 1,
                checks_down: 0,
                checks_unknown: 0,
              },
            ];
          },
        },
      ]),
    } as Env;

    try {
      const response = await adminAnalyticsRoutes.request(
        '/monitors/1/probe-history?range=24h',
        {},
        env,
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(queryArgs).toEqual([1, 300, now - 86400, now]);
      expect(body).toMatchObject({
        monitor_id: 1,
        bucket_seconds: 300,
        truncated: false,
        probes: [
          { probe_id: 'cn', points: [{ avg_latency_ms: 80, checks_down: 1 }] },
          { probe_id: 'us', points: [{ avg_latency_ms: 200, checks_down: 0 }] },
        ],
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('supports the one-hour region history range', async () => {
    const now = 1_800_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    let queryArgs: unknown[] = [];
    const env = {
      DB: createFakeD1Database([
        { match: 'select id, type from monitors', first: () => ({ id: 1, type: 'http' }) },
        {
          match: 'left join probe_check_results',
          all: (args) => {
            queryArgs = args;
            return [];
          },
        },
      ]),
    } as Env;

    try {
      const response = await adminAnalyticsRoutes.request(
        '/monitors/1/probe-history?range=1h',
        {},
        env,
      );
      expect(response.status).toBe(200);
      expect(queryArgs).toEqual([1, 60, now - 3600, now]);
      expect(await response.json()).toMatchObject({
        range: '1h',
        start: now - 3600,
        end: now,
        bucket_seconds: 60,
        probes: [],
      });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('rejects an invalid range and a missing monitor', async () => {
    const env = {
      DB: createFakeD1Database([{ match: 'select id, type from monitors', first: () => null }]),
    } as Env;
    const missing = await adminAnalyticsRoutes.request('/monitors/123/probe-history', {}, env);
    expect(missing.status).toBe(404);
    const invalid = await adminAnalyticsRoutes.request(
      '/monitors/1/probe-history?range=1y',
      {},
      env,
    );
    expect(invalid.status).toBe(400);
  });

  it('aggregates each probe independently against SQLite', async () => {
    const now = 1_800_000_000;
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    const database = new DatabaseSync(':memory:');
    database.exec(`CREATE TABLE monitors (id INTEGER PRIMARY KEY, type TEXT NOT NULL, probe_ids_json TEXT); INSERT INTO monitors VALUES (1, 'http', NULL);
      CREATE TABLE probes (id TEXT PRIMARY KEY, name TEXT, kind TEXT NOT NULL, scope TEXT, region TEXT, is_enabled INTEGER NOT NULL DEFAULT 1);
      INSERT INTO probes VALUES ('apac-ne', 'Asia-Pacific Northeast', 'durable_object', 'overseas', 'apac-ne', 1), ('cn', 'China', 'edgeone', 'domestic', 'cn', 1), ('us', 'US', 'durable_object', 'overseas', 'us', 1), ('cf-do', 'Retired global probe', 'durable_object', 'overseas', 'legacy-global', 0);`);
    database.exec(
      readFileSync(new URL('../migrations/0016_probe_check_results.sql', import.meta.url), 'utf8'),
    );
    const insert = database.prepare(`INSERT INTO probe_check_results
      (monitor_id, probe_id, checked_at, status, latency_ms) VALUES (?, ?, ?, ?, ?)`);
    insert.run(1, 'cn', now - 40, 'up', 80);
    insert.run(1, 'cn', now - 30, 'up', 120);
    insert.run(1, 'cn', now - 20, 'down', null);
    insert.run(1, 'us', now - 10, 'up', 250);
    insert.run(1, 'cf-do', now - 5, 'up', 90);
    try {
      const env = { DB: sqliteD1(database) } as Env;
      const response = await adminAnalyticsRoutes.request(
        '/monitors/1/probe-history?range=7d',
        {},
        env,
      );
      const body = await response.json();
      expect(body.bucket_seconds).toBe(600);
      expect(body.probes.map((probe: { probe_id: string }) => probe.probe_id)).toEqual([
        'apac-ne',
        'cn',
        'us',
      ]);
      expect(body.probes).toMatchObject([
        { probe_id: 'apac-ne', points: [] },
        { probe_id: 'cn', points: [{ avg_latency_ms: 100, checks_up: 2, checks_down: 1 }] },
        { probe_id: 'us', points: [{ avg_latency_ms: 250, checks_up: 1, checks_down: 0 }] },
      ]);

      // The monitor's probe selection narrows the comparison chart to the selected probes.
      database.prepare(`UPDATE monitors SET probe_ids_json = '["cn","us"]' WHERE id = 1`).run();
      const scoped = await adminAnalyticsRoutes.request(
        '/monitors/1/probe-history?range=7d',
        {},
        env,
      );
      const scopedBody = await scoped.json();
      expect(scopedBody.probes.map((probe: { probe_id: string }) => probe.probe_id)).toEqual([
        'cn',
        'us',
      ]);
    } finally {
      database.close();
      vi.restoreAllMocks();
    }
  });

  it('requires an administrator token through the real admin router', async () => {
    const app = new Hono<{ Bindings: Env }>();
    app.onError(handleError);
    app.route('/api/v1/admin', adminRoutes);
    const env = { ADMIN_TOKEN: 'test-admin', DB: createFakeD1Database([]) } as Env;
    const response = await app.request('/api/v1/admin/analytics/monitors/1/probe-history', {}, env);
    expect(response.status).toBe(401);
  });
});
