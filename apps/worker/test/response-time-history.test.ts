import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../src/env';
import { adminAnalyticsRoutes } from '../src/routes/admin-analytics';
import { DatabaseSync, sqliteD1 } from './helpers/sqlite-d1';
import type { MonitorAnalyticsDayPoint } from '../../web/src/api/types';
import {
  buildDailyLatencyRows,
  buildLatencyRows,
  defaultResponseTimeRange,
} from '../../web/src/utils/latencyHistory';

describe('response time history', () => {
  afterEach(() => vi.restoreAllMocks());

  it('retains failed responses, isolated points, and missing data separately', () => {
    expect(
      buildLatencyRows([
        { checked_at: 1, status: 'up', latency_ms: 995 },
        { checked_at: 2, status: 'down', latency_ms: 2132 },
        { checked_at: 3, status: 'unknown', latency_ms: null },
        { checked_at: 4, status: 'down', latency_ms: 0 },
      ]),
    ).toEqual([
      { time: 1, latency: 995, failed_latency: null },
      { time: 2, latency: null, failed_latency: 2132 },
      { time: 3, latency: null, failed_latency: null },
      { time: 4, latency: null, failed_latency: 0 },
    ]);
    expect(defaultResponseTimeRange(86400)).toBe('7d');
    expect(defaultResponseTimeRange(43200)).toBe('7d');
    expect(defaultResponseTimeRange(300)).toBe('24h');
  });

  it('backfills retained failed checks and returns distinct historical and current-day series', async () => {
    const today = 1_800_000_000 - (1_800_000_000 % 86400);
    const now = today + 3600;
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    const database = new DatabaseSync(':memory:');
    try {
      database.exec(`
        CREATE TABLE monitors (id INTEGER PRIMARY KEY, name TEXT, type TEXT, interval_sec INTEGER, created_at INTEGER);
        INSERT INTO monitors VALUES (1, 'API', 'http', 300, ${today - 10 * 86400});
        CREATE TABLE outages (monitor_id INTEGER, started_at INTEGER, ended_at INTEGER);
        CREATE TABLE check_results (monitor_id INTEGER, checked_at INTEGER, status TEXT, latency_ms INTEGER);
        CREATE TABLE probes (id TEXT PRIMARY KEY, name TEXT, scope TEXT, region TEXT);
        CREATE TABLE probe_check_results (monitor_id INTEGER, probe_id TEXT, checked_at INTEGER, status TEXT, latency_ms INTEGER);
        INSERT INTO check_results VALUES
          (1, ${today - 3600}, 'down', 100),
          (1, ${today - 3300}, 'down', 300),
          (1, ${today - 3000}, 'unknown', NULL),
          (1, ${today + 300}, 'down', 2132),
          (1, ${today + 600}, 'down', 98),
          (1, ${today + 900}, 'unknown', NULL);
        INSERT INTO probes VALUES ('cn', 'China', 'domestic', 'cn'), ('cf', 'Cloudflare', 'overseas', 'global');
        INSERT INTO probe_check_results VALUES
          (1, 'cn', ${today + 300}, 'up', 995),
          (1, 'cf', ${today + 300}, 'down', 2132),
          (1, 'cf', ${today + 600}, 'unknown', NULL);
      `);
      database.exec(
        readFileSync(new URL('../migrations/0003_daily_rollups.sql', import.meta.url), 'utf8'),
      );
      database.exec(`
        INSERT INTO monitor_daily_rollups (
          monitor_id,day_start_at,total_sec,downtime_sec,unknown_sec,uptime_sec,
          checks_total,checks_up,checks_down,checks_unknown,checks_maintenance,
          avg_latency_ms,p50_latency_ms,p95_latency_ms,latency_histogram_json
        ) VALUES (1,${today - 86400},86400,86400,0,0,3,0,2,1,0,NULL,NULL,NULL,NULL);
      `);
      database.exec(
        readFileSync(
          new URL('../migrations/0038_failed_latency_rollups.sql', import.meta.url),
          'utf8',
        ),
      );
      expect(
        database
          .prepare('SELECT avg_failed_latency_ms, avg_latency_ms FROM monitor_daily_rollups')
          .get(),
      ).toMatchObject({ avg_failed_latency_ms: 200, avg_latency_ms: null });
      const env = { DB: sqliteD1(database) } as Env;
      for (const range of ['7d', '30d']) {
        const response = await adminAnalyticsRoutes.request('/monitors/1?range=' + range, {}, env);
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
          daily: MonitorAnalyticsDayPoint[];
          avg_latency_ms: number | null;
        };
        expect(body.avg_latency_ms).toBeNull();
        expect(buildDailyLatencyRows(body.daily)).toEqual(
          expect.arrayContaining([
            {
              day: today - 86400,
              p50_latency_ms: null,
              p95_latency_ms: null,
              avg_failed_latency_ms: 200,
            },
            { day: today, p50_latency_ms: null, p95_latency_ms: null, avg_failed_latency_ms: 1115 },
          ]),
        );
      }
      const response = await adminAnalyticsRoutes.request(
        '/monitors/1/probe-history?range=24h',
        {},
        env,
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        probes: [
          {
            probe_id: 'cf',
            points: [
              { avg_latency_ms: 2132, checks_up: 0, checks_down: 1 },
              { avg_latency_ms: null },
            ],
          },
          { probe_id: 'cn', points: [{ avg_latency_ms: 995, checks_up: 1, checks_down: 0 }] },
        ],
      });
    } finally {
      database.close();
    }
  });
});
