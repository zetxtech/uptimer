import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/monitor/tcp', () => ({ runTcpCheck: vi.fn() }));

import type { Env } from '../src/env';
import {
  buildUsageQueries,
  FREE_LIMITS,
  parseBucketSeconds,
  resetCloudflareUsageCache,
  summarizeUsage,
} from '../src/cloudflare/usage';
import { handleError } from '../src/middleware/errors';
import { adminRoutes } from '../src/routes/admin';
import { DatabaseSync, sqliteD1 } from './helpers/sqlite-d1';

const ACCOUNT_ID = 'f7c83bcca06b0a970a21b042570f6a72';
const TOKEN = 'cf-analytics-token';

function createApp(env: Partial<Env> = {}) {
  const database = new DatabaseSync(':memory:');
  database.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');

  const fullEnv = {
    DB: sqliteD1(database),
    ADMIN_TOKEN: 'test-admin',
    CLOUDFLARE_ANALYTICS_TOKEN: TOKEN,
    ...env,
  } as unknown as Env;
  const app = new Hono<{ Bindings: Env }>();
  app.onError(handleError);
  app.route('/api/v1/admin', adminRoutes);

  const request = (path: string, method: string, body?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: { Authorization: 'Bearer test-admin', 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      fullEnv,
    );

  return { database, request, env: fullEnv };
}

type CannedFetch = { calls: Array<{ body: Record<string, unknown>; init: RequestInit }> };

function stubAnalyticsFetch(
  datasets: Record<
    string,
    { data?: unknown[]; status?: number; errors?: Array<{ message: string }> }
  >,
): CannedFetch {
  const calls: CannedFetch['calls'] = [];
  vi.stubGlobal('fetch', async (_url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    calls.push({ body, init: init ?? {} });
    const sql = String(body.query ?? '');
    const dataset = Object.keys(datasets).find((name) => sql.includes(`FROM ${name}`));
    const canned = dataset === undefined ? undefined : datasets[dataset];
    const status = canned?.status ?? 200;
    const payload =
      status === 200
        ? { data: canned?.data ?? [], rows: (canned?.data ?? []).length }
        : { errors: canned?.errors ?? [{ message: 'boom' }] };
    return {
      ok: status === 200,
      status,
      json: async () => payload,
    } as unknown as Response;
  });
  return { calls };
}

const HOUR = 3600;

/** Anchors the fixtures to the real clock the route uses. */
function bucketIso(hoursAgo: number): string {
  const at = Math.floor(Date.now() / 1000 / HOUR) * HOUR - hoursAgo * HOUR;
  const date = new Date(at * 1000);
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

beforeEach(() => {
  resetCloudflareUsageCache();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('cloudflare usage collection', () => {
  it('reads one dataset per query over the last 24 hours', () => {
    const queries = buildUsageQueries();
    const datasets = queries.map((query) => /FROM ([A-Za-z0-9.]+)/.exec(query.sql)?.[1]);
    expect(datasets).toEqual([
      'events.workersInvocations',
      'events.d1BackendRequest',
      'events.durableObjectsInvocations',
      'events.kvRequests',
      'states.d1Storage',
      'states.kvStorage',
    ]);
    for (const query of queries) {
      expect(query.sql).not.toContain('WHERE');
    }
  });

  it('parses UTC buckets and converts rows into metrics', () => {
    const now = Date.UTC(2026, 11, 17, 15, 30, 0) / 1000;
    const rows = new Map<string, unknown[]>([
      [
        'workers',
        [
          { bucket: '2026-12-17 14:00:00', requests: 600, cpu_us: 3_000_000 },
          { bucket: '2026-12-17 15:00:00', requests: 400, cpu_us: 2_200_000 },
          { bucket: '2026-12-16 23:00:00', requests: 5000, cpu_us: 9_000_000 },
        ],
      ],
      [
        'd1',
        [
          { bucket: '2026-12-17 14:00:00', rows_read: 700_000, rows_written: 20_000 },
          { bucket: '2026-12-17 15:00:00', rows_read: 300_000, rows_written: 10_000 },
          { bucket: '2026-12-16 23:00:00', rows_read: 900_000, rows_written: 30_000 },
        ],
      ],
      ['do', [{ bucket: '2026-12-17 15:00:00', requests: 40, wall_us: 3_200_000_000 }]],
      [
        'kv',
        [
          { bucket: '2026-12-17 14:00:00', action: 'read', ops: 90 },
          { bucket: '2026-12-17 15:00:00', action: 'read', ops: 10 },
          { bucket: '2026-12-17 15:00:00', action: 'write', ops: 4 },
          { bucket: '2026-12-17 15:00:00', action: 'delete', ops: 1 },
          { bucket: '2026-12-17 15:00:00', action: 'list', ops: 2 },
        ],
      ],
      ['d1_storage', [{ bytes: 12_337_152 }]],
      ['kv_storage', [{ bytes: 4096 }]],
    ]);

    const { metrics, errors } = summarizeUsage(rows, [], now);
    expect(errors).toEqual([]);
    const byKey = new Map(metrics.map((metric) => [metric.key, metric]));

    // Today only: the 23:00 bucket of the previous day is excluded from totals but stays in the series.
    expect(byKey.get('workers_requests')).toMatchObject({
      value: 1000,
      limit: FREE_LIMITS.workers_requests_per_day,
      unit: 'count',
    });
    expect(byKey.get('workers_requests')?.series).toHaveLength(3);
    // (3_000_000 + 2_200_000) µs over 1000 requests => 5.2 ms per request
    expect(byKey.get('workers_cpu')?.value).toBeCloseTo(5.2, 5);
    expect(byKey.get('workers_cpu')?.limit).toBe(10);

    expect(byKey.get('d1_rows_read')?.value).toBe(1_000_000);
    expect(byKey.get('d1_rows_read')?.limit).toBe(5_000_000);
    expect(byKey.get('d1_rows_written')?.value).toBe(30_000);

    expect(byKey.get('do_requests')?.value).toBe(40);
    // 3_200 seconds of wall time at 128 MiB => 400 GB-s
    expect(byKey.get('do_duration')?.value).toBeCloseTo(400, 6);
    expect(byKey.get('do_duration')?.unit).toBe('gb_s');

    expect(byKey.get('kv_reads')?.value).toBe(100);
    expect(byKey.get('kv_writes')?.value).toBe(4);
    expect(byKey.get('kv_deletes')?.value).toBe(1);
    expect(byKey.get('kv_lists')?.value).toBe(2);

    expect(byKey.get('d1_storage')?.value).toBe(12_337_152);
    expect(byKey.get('kv_storage')?.value).toBe(4096);

    expect(parseBucketSeconds('2026-12-17 09:00:00')).toBe(Date.UTC(2026, 11, 17, 9, 0, 0) / 1000);
    expect(parseBucketSeconds('nonsense')).toBeNull();
  });

  it('keeps serving a dataset that failed and reports it', async () => {
    const { database, request } = createApp();
    try {
      await request('/api/v1/admin/cloudflare/config', 'PUT', {
        account_id: ACCOUNT_ID,
        token_secret: 'CLOUDFLARE_ANALYTICS_TOKEN',
      });
      const fetchStub = stubAnalyticsFetch({
        'events.workersInvocations': {
          data: [{ bucket: bucketIso(1), requests: 10, cpu_us: 50_000 }],
        },
        'events.kvRequests': {
          status: 503,
          errors: [{ message: 'unable to evaluate your query' }],
        },
      });

      const response = await request('/api/v1/admin/cloudflare/usage', 'GET');
      expect(response.status).toBe(200);
      const payload = (await response.json()) as {
        configured: boolean;
        token_present: boolean;
        metrics: Array<{ key: string; value: number }>;
        errors: string[];
      };
      expect(payload.configured).toBe(true);
      expect(payload.token_present).toBe(true);
      expect(payload.metrics.find((metric) => metric.key === 'workers_requests')?.value).toBe(10);
      expect(payload.errors).toHaveLength(1);
      expect(payload.errors[0]).toContain('kv');
      expect(payload.errors[0]).toContain('unable to evaluate your query');
      expect(fetchStub.calls).toHaveLength(6);
      // Scope and time range travel in the request body, never as tenancy predicates in the SQL.
      for (const call of fetchStub.calls) {
        expect(call.body.scope).toEqual({ accountTag: ACCOUNT_ID });
        expect(typeof (call.body.time_range as { start: string }).start).toBe('string');
        expect(String(call.body.query)).not.toContain(ACCOUNT_ID);
        expect((call.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
      }
    } finally {
      database.close();
    }
  });

  it('caches the numbers briefly so refreshes do not hammer the API', async () => {
    const { database, request } = createApp();
    try {
      await request('/api/v1/admin/cloudflare/config', 'PUT', { account_id: ACCOUNT_ID });
      const fetchStub = stubAnalyticsFetch({
        'events.workersInvocations': {
          data: [{ bucket: bucketIso(1), requests: 7, cpu_us: 7000 }],
        },
      });

      const first = await request('/api/v1/admin/cloudflare/usage', 'GET');
      const second = await request('/api/v1/admin/cloudflare/usage', 'GET');
      expect(fetchStub.calls).toHaveLength(6);
      expect(((await first.json()) as { cached: boolean }).cached).toBe(false);
      expect(((await second.json()) as { cached: boolean }).cached).toBe(true);
    } finally {
      database.close();
    }
  });

  it('explains an unconfigured account and a missing secret instead of failing', async () => {
    const { database, request } = createApp();
    try {
      const unconfigured = await request('/api/v1/admin/cloudflare/usage', 'GET');
      expect(await unconfigured.json()).toMatchObject({
        configured: false,
        token_present: false,
        account_id: null,
        metrics: [],
        errors: [],
      });

      const noTokenApp = createApp({ CLOUDFLARE_ANALYTICS_TOKEN: undefined });
      try {
        await noTokenApp.request('/api/v1/admin/cloudflare/config', 'PUT', {
          account_id: ACCOUNT_ID,
          token_secret: 'SOME_OTHER_SECRET',
        });
        const missingSecret = await noTokenApp.request('/api/v1/admin/cloudflare/usage', 'GET');
        const payload = (await missingSecret.json()) as {
          configured: boolean;
          token_present: boolean;
          errors: string[];
        };
        expect(payload.configured).toBe(true);
        expect(payload.token_present).toBe(false);
        // The page explains the missing secret from token_present + token_secret, so this is not
        // repeated as a dataset error.
        expect(payload.errors).toEqual([]);
        expect((payload as { token_secret: string }).token_secret).toBe('SOME_OTHER_SECRET');
      } finally {
        noTokenApp.database.close();
      }
    } finally {
      database.close();
    }
  });

  it('validates the configuration before saving it', async () => {
    const { database, request } = createApp();
    try {
      const badAccount = await request('/api/v1/admin/cloudflare/config', 'PUT', {
        account_id: 'not-an-account',
      });
      expect(badAccount.status).toBe(400);
      const badSecret = await request('/api/v1/admin/cloudflare/config', 'PUT', {
        account_id: ACCOUNT_ID,
        token_secret: 'bad-secret-name!',
      });
      expect(badSecret.status).toBe(400);

      const ok = await request('/api/v1/admin/cloudflare/config', 'PUT', {
        account_id: ACCOUNT_ID.toUpperCase(),
        token_secret: '',
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({
        ok: true,
        config: { account_id: ACCOUNT_ID, token_secret: 'CLOUDFLARE_ANALYTICS_TOKEN' },
      });

      // Clearing the account id turns the panel back to the unconfigured state.
      const cleared = await request('/api/v1/admin/cloudflare/config', 'PUT', { account_id: '' });
      expect(cleared.status).toBe(200);
      const usage = await request('/api/v1/admin/cloudflare/usage', 'GET');
      expect(((await usage.json()) as { configured: boolean }).configured).toBe(false);
    } finally {
      database.close();
    }
  });
});
