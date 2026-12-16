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
  clipTimeBands,
  failedCheckBands,
  failedProbeBands,
  subtractTimeBands,
  successfulLatencyRows,
  outageFaults,
  checkFaults,
  probeFaults,
  selectFault,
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

  it('clips outages, merges adjacent bands and excludes confirmed outages from failed-check shading', () => {
    const outages = clipTimeBands(
      [
        { start: 0, end: 150 },
        { start: 140, end: 220 },
        { start: 400, end: 700 },
      ],
      100,
      500,
    );
    expect(outages).toEqual([
      { start: 100, end: 220 },
      { start: 400, end: 500 },
    ]);
    const failures = failedCheckBands(
      [
        { checked_at: 200, status: 'down', latency_ms: 50 },
        { checked_at: 230, status: 'unknown', latency_ms: null },
        { checked_at: 300, status: 'down', latency_ms: null },
      ],
      60,
      100,
      500,
    );
    expect(failures).toEqual([
      { start: 200, end: 230 },
      { start: 300, end: 360 },
    ]);
    expect(subtractTimeBands(failures, outages)).toEqual([
      { start: 220, end: 230 },
      { start: 300, end: 360 },
    ]);
  });

  it('highlights failures only for visible probes and preserves missing buckets', () => {
    const history = {
      monitor_id: 1,
      range: '1h' as const,
      start: 100,
      end: 300,
      bucket_seconds: 60,
      truncated: false,
      probes: [
        {
          probe_id: 'cn',
          name: 'China',
          scope: 'domestic',
          region: 'cn',
          points: [
            {
              checked_at: 60,
              avg_latency_ms: null,
              checks_up: 0,
              checks_down: 1,
              checks_unknown: 0,
            },
            {
              checked_at: 180,
              avg_latency_ms: 90,
              checks_up: 1,
              checks_down: 0,
              checks_unknown: 0,
            },
          ],
        },
        {
          probe_id: 'cf',
          name: 'Global',
          scope: 'overseas',
          region: 'global',
          points: [
            {
              checked_at: 120,
              avg_latency_ms: null,
              checks_up: 0,
              checks_down: 1,
              checks_unknown: 0,
            },
            {
              checked_at: 240,
              avg_latency_ms: null,
              checks_up: 0,
              checks_down: 0,
              checks_unknown: 1,
            },
          ],
        },
      ],
    };
    expect(failedProbeBands(history, ['cn'])).toEqual([{ start: 100, end: 120 }]);
    expect(failedProbeBands(history, ['cn', 'cf'])).toEqual([{ start: 100, end: 180 }]);
    expect(failedProbeBands(history, [])).toEqual([]);
  });

  it('never plots failed checks or successful points inside confirmed outages, and breaks the curve across outages without measurements', () => {
    expect(
      successfulLatencyRows(
        [
          { checked_at: 100, status: 'up', latency_ms: 20 },
          { checked_at: 200, status: 'down', latency_ms: 500, error: 'HTTP 500' },
          { checked_at: 300, status: 'up', latency_ms: 25 },
          { checked_at: 400, status: 'up', latency_ms: 40 },
          { checked_at: 500, status: 'up', latency_ms: 60 },
        ],
        0,
        600,
        [
          { start: 250, end: 350 },
          { start: 425, end: 450 },
        ],
      ),
    ).toEqual([
      { time: 100, latency: 20 },
      { time: 200, latency: null },
      { time: 250, latency: null },
      { time: 300, latency: null },
      { time: 400, latency: 40 },
      { time: 425, latency: null },
      { time: 500, latency: 60 },
    ]);
  });

  it('uses the recorded reason for the hovered failure and falls back to the latest fault', () => {
    const failures = checkFaults(
      [
        { checked_at: 100, status: 'down', latency_ms: 50, error: 'HTTP 500' },
        { checked_at: 160, status: 'down', latency_ms: null, error: 'Timeout' },
        { checked_at: 220, status: 'up', latency_ms: 40 },
      ],
      60,
      0,
      300,
    );
    const outages = outageFaults(
      [{ start: 90, end: 160 }],
      [{ start: 90, end: 160, error: 'HTTP 503' }],
      0,
      300,
    );
    const details = [...outages, ...failures];
    expect(selectFault(details, 120)?.error).toBe('HTTP 503');
    expect(selectFault(details, 190)?.error).toBe('Timeout');
    expect(selectFault(details, null)?.error).toBe('Timeout');
    expect(selectFault(details, 250)).toBeUndefined();
    expect(
      probeFaults(
        {
          monitor_id: 1,
          range: '1h',
          start: 0,
          end: 300,
          bucket_seconds: 60,
          truncated: false,
          probes: [
            {
              probe_id: 'cn',
              name: 'China',
              scope: 'domestic',
              region: 'cn',
              points: [
                {
                  checked_at: 120,
                  avg_latency_ms: null,
                  checks_up: 0,
                  checks_down: 1,
                  checks_unknown: 0,
                  failure_error: 'HTTP 404',
                },
              ],
            },
            {
              probe_id: 'cf',
              name: 'Global',
              scope: 'overseas',
              region: 'global',
              points: [
                {
                  checked_at: 120,
                  avg_latency_ms: null,
                  checks_up: 0,
                  checks_down: 1,
                  checks_unknown: 0,
                  failure_error: 'Timeout',
                },
              ],
            },
          ],
        },
        ['cn'],
      ),
    ).toEqual([{ start: 120, end: 180, kind: 'probe', source: 'China', error: 'HTTP 404' }]);
  });

  it('backfills retained failed checks and returns distinct historical and current-day series', async () => {
    const today = 1_800_000_000 - (1_800_000_000 % 86400);
    const now = today + 3600;
    vi.spyOn(Date, 'now').mockReturnValue(now * 1000);
    const database = new DatabaseSync(':memory:');
    try {
      database.exec(`
        CREATE TABLE monitors (id INTEGER PRIMARY KEY, name TEXT, type TEXT, interval_sec INTEGER, created_at INTEGER, probe_ids_json TEXT);
        INSERT INTO monitors VALUES (1, 'API', 'http', 300, ${today - 10 * 86400}, NULL);
        CREATE TABLE outages (monitor_id INTEGER, started_at INTEGER, ended_at INTEGER, initial_error TEXT, last_error TEXT);
        INSERT INTO outages VALUES (1, ${today - 7200}, ${today + 1200}, 'HTTP 500', 'HTTP 503'), (1, ${today + 1800}, NULL, 'Request timeout', NULL);
        CREATE TABLE check_results (monitor_id INTEGER, checked_at INTEGER, status TEXT, latency_ms INTEGER, error TEXT, http_status INTEGER);
        CREATE TABLE probes (id TEXT PRIMARY KEY, name TEXT, kind TEXT, scope TEXT, region TEXT, is_enabled INTEGER NOT NULL DEFAULT 1);
        CREATE TABLE probe_check_results (monitor_id INTEGER, probe_id TEXT, checked_at INTEGER, status TEXT, latency_ms INTEGER, error TEXT, http_status INTEGER);
        INSERT INTO check_results VALUES
          (1, ${today - 3600}, 'down', 100, 'HTTP 500', 500),
          (1, ${today - 3300}, 'down', 300, 'HTTP 503', 503),
          (1, ${today - 3000}, 'unknown', NULL, NULL, NULL),
          (1, ${today + 300}, 'down', 2132, 'Unexpected HTTP status: 500', 500),
          (1, ${today + 600}, 'down', 98, NULL, 404),
          (1, ${today + 900}, 'unknown', NULL, NULL, NULL);
        INSERT INTO probes VALUES ('cn', 'China', 'edgeone', 'domestic', 'cn', 1), ('cf', 'Cloudflare', 'durable_object', 'overseas', 'global', 1);
        INSERT INTO probe_check_results VALUES
          (1, 'cn', ${today + 300}, 'up', 995, NULL, 200),
          (1, 'cf', ${today + 300}, 'down', 2132, 'Unexpected HTTP status: 500', 500),
          (1, 'cf', ${today + 600}, 'unknown', NULL, NULL, NULL);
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
      const detailed = await adminAnalyticsRoutes.request(
        '/monitors/1?range=7d&response_history=1',
        {},
        env,
      );
      expect(detailed.status).toBe(200);
      expect(await detailed.json()).toMatchObject({
        response_history: {
          bucket_seconds: 300,
          coverage_start: today - 3600,
          points: expect.arrayContaining([
            expect.objectContaining({
              checked_at: today + 300,
              latency_ms: null,
              checks_down: 1,
              failure_error: 'Unexpected HTTP status: 500',
            }),
            expect.objectContaining({
              checked_at: today + 600,
              latency_ms: null,
              checks_down: 1,
              failure_error: 'HTTP 404',
            }),
          ]),
        },
      });
      const probeDetail = await adminAnalyticsRoutes.request(
        '/monitors/1/probe-history?range=7d',
        {},
        env,
      );
      expect(probeDetail.status).toBe(200);
      expect(await probeDetail.json()).toMatchObject({ bucket_seconds: 300, truncated: false });

      for (const range of ['7d', '30d']) {
        const response = await adminAnalyticsRoutes.request('/monitors/1?range=' + range, {}, env);
        expect(response.status).toBe(200);
        const body = (await response.json()) as {
          daily: MonitorAnalyticsDayPoint[];
          avg_latency_ms: number | null;
          outage_intervals: Array<{ start: number; end: number }>;
        };
        expect(body.avg_latency_ms).toBeNull();
        expect(body).toMatchObject({
          outage_intervals: [
            { start: today - 7200, end: today + 1200 },
            { start: today + 1800, end: now },
          ],
          outage_details: [
            { start: today - 7200, end: today + 1200, error: 'HTTP 503' },
            { start: today + 1800, end: now, error: 'Request timeout' },
          ],
        });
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
              {
                avg_latency_ms: null,
                checks_up: 0,
                checks_down: 1,
                failure_error: 'Unexpected HTTP status: 500',
              },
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
