// Cloudflare usage for this deployment's own Cloudflare account.
//
// The numbers come from the Analytics SQL API (`POST /analytics/sql`), the same datasets the
// dashboards use, so they are directly comparable to the account's free-plan limits. Data lags
// a few minutes behind live traffic; the daily quotas reset at 00:00 UTC.
//
// Configuration (account id + the Worker secret holding an API token) lives in the `settings`
// table, so operators can point it at an account without a redeploy.

import type { Env } from '../env';

export const CF_ANALYTICS_SQL_URL = 'https://api.cloudflare.com/client/v4/analytics/sql';
export const DEFAULT_TOKEN_SECRET = 'CLOUDFLARE_ANALYTICS_TOKEN';

const CONFIG_KEY_ACCOUNT_ID = 'cf_usage_account_id';
const CONFIG_KEY_TOKEN_SECRET = 'cf_usage_token_secret';

const ACCOUNT_ID_RE = /^[0-9a-f]{32}$/i;
const TOKEN_SECRET_RE = /^[A-Za-z0-9_]{1,64}$/;

const HOUR = 3600;
const SERIES_HOURS = 24;
const SERIES_LIMIT = 200;
const CACHE_TTL_MS = 60_000;

const GIBIBYTE = 1024 * 1024 * 1024;
/** Durable Objects are billed for 128 MiB of memory while they run. */
const DO_MEMORY_GIB = 128 / 1024;

export type UsageUnit = 'count' | 'ms_per_request' | 'bytes' | 'gb_s';

export type UsageMetricKey =
  | 'workers_requests'
  | 'workers_cpu'
  | 'd1_rows_read'
  | 'd1_rows_written'
  | 'do_requests'
  | 'do_duration'
  | 'kv_reads'
  | 'kv_writes'
  | 'kv_deletes'
  | 'kv_lists'
  | 'd1_storage'
  | 'kv_storage';

export type UsageSeriesPoint = { t: number; v: number };

export type UsageMetric = {
  key: UsageMetricKey;
  /** Value for the current day (UTC), or the current reading for storage metrics. */
  value: number;
  /** Free-plan limit for the same period, or null when the metric is informational. */
  limit: number | null;
  unit: UsageUnit;
  series: UsageSeriesPoint[];
};

export type CloudflareUsageConfig = {
  account_id: string;
  token_secret: string;
};

export type CloudflareUsageResponse = {
  configured: boolean;
  token_present: boolean;
  account_id: string | null;
  token_secret: string;
  /** Seconds since epoch when the numbers were fetched from Cloudflare. */
  fetched_at: number | null;
  /** True when this response came from the worker's short cache. */
  cached: boolean;
  /** Length of the hour-by-hour series in `series`. */
  series_hours: number;
  metrics: UsageMetric[];
  /** Per-dataset failures; the page still renders whatever came back. */
  errors: string[];
};

/** Workers Free plan limits, from the Cloudflare pricing pages (checked 2026-12-17). */
export const FREE_LIMITS = {
  workers_requests_per_day: 100_000,
  workers_cpu_ms_per_request: 10,
  d1_rows_read_per_day: 5_000_000,
  d1_rows_written_per_day: 100_000,
  d1_storage_bytes: 5 * GIBIBYTE,
  do_requests_per_day: 100_000,
  do_duration_gb_s_per_day: 13_000,
  kv_reads_per_day: 100_000,
  kv_writes_per_day: 1_000,
  kv_deletes_per_day: 1_000,
  kv_lists_per_day: 1_000,
  kv_storage_bytes: GIBIBYTE,
} as const;

type SettingsRow = { key: string; value: string };

export function normalizeAccountId(raw: unknown): string {
  return typeof raw === 'string' && ACCOUNT_ID_RE.test(raw.trim()) ? raw.trim().toLowerCase() : '';
}

export function normalizeTokenSecret(raw: unknown): string {
  if (typeof raw !== 'string') return DEFAULT_TOKEN_SECRET;
  const trimmed = raw.trim();
  return TOKEN_SECRET_RE.test(trimmed) ? trimmed : DEFAULT_TOKEN_SECRET;
}

export async function readCloudflareUsageConfig(db: D1Database): Promise<CloudflareUsageConfig> {
  const rows = await db
    .prepare('SELECT key, value FROM settings WHERE key IN (?1, ?2)')
    .bind(CONFIG_KEY_ACCOUNT_ID, CONFIG_KEY_TOKEN_SECRET)
    .all<SettingsRow>();
  const byKey = new Map((rows.results ?? []).map((row) => [row.key, row.value]));
  return {
    account_id: normalizeAccountId(byKey.get(CONFIG_KEY_ACCOUNT_ID)),
    token_secret: normalizeTokenSecret(byKey.get(CONFIG_KEY_TOKEN_SECRET)),
  };
}

export async function writeCloudflareUsageConfig(
  db: D1Database,
  config: CloudflareUsageConfig,
): Promise<void> {
  const statement = db.prepare(
    `INSERT INTO settings (key, value)
     VALUES (?1, ?2)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  );
  await db.batch([
    statement.bind(CONFIG_KEY_ACCOUNT_ID, config.account_id),
    statement.bind(CONFIG_KEY_TOKEN_SECRET, config.token_secret),
  ]);
}

function readWorkerSecret(env: Env, name: string): string | null {
  const value = (env as unknown as Record<string, unknown>)[name];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

type UsageQuery = { key: string; sql: string };

/** Every query reads one dataset over the last 24 hours, bucketed by hour. */
export function buildUsageQueries(): UsageQuery[] {
  return [
    {
      key: 'workers',
      sql:
        'SELECT toStartOfHour(timestamp) AS bucket, COUNT(*) AS requests, SUM(cpuTimeUs) AS cpu_us ' +
        'FROM events.workersInvocations GROUP BY bucket ORDER BY bucket LIMIT ' +
        SERIES_LIMIT,
    },
    {
      key: 'd1',
      sql:
        'SELECT toStartOfHour(timestamp) AS bucket, SUM(rowsRead) AS rows_read, ' +
        'SUM(rowsWritten) AS rows_written FROM events.d1BackendRequest ' +
        'GROUP BY bucket ORDER BY bucket LIMIT ' +
        SERIES_LIMIT,
    },
    {
      key: 'do',
      sql:
        'SELECT toStartOfHour(timestamp) AS bucket, COUNT(*) AS requests, SUM(wallTimeUs) AS wall_us ' +
        'FROM events.durableObjectsInvocations GROUP BY bucket ORDER BY bucket LIMIT ' +
        SERIES_LIMIT,
    },
    {
      key: 'kv',
      sql:
        'SELECT toStartOfHour(timestamp) AS bucket, actionType AS action, COUNT(*) AS ops ' +
        'FROM events.kvRequests GROUP BY bucket, action ORDER BY bucket LIMIT 1000',
    },
    {
      key: 'd1_storage',
      sql:
        'SELECT databaseSizeBytes AS bytes FROM states.d1Storage ' +
        'ORDER BY timestamp DESC LIMIT 1',
    },
    {
      key: 'kv_storage',
      sql: 'SELECT storedBytes AS bytes FROM states.kvStorage ORDER BY timestamp DESC LIMIT 1',
    },
  ];
}

function toNumber(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : 0;
}

/** Buckets come back as UTC strings without a zone marker (`2026-12-17 09:00:00`). */
export function parseBucketSeconds(bucket: unknown): number | null {
  if (typeof bucket !== 'string' || bucket.length < 19) return null;
  const ms = Date.parse(`${bucket.slice(0, 19).replace(' ', 'T')}Z`);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function isBucketRow(row: unknown): row is Record<string, unknown> {
  return typeof row === 'object' && row !== null;
}

function todayStartSeconds(nowSeconds: number): number {
  return Math.floor(nowSeconds / HOUR / 24) * HOUR * 24;
}

function doDurationGbSeconds(wallMicroseconds: number): number {
  return (wallMicroseconds / 1_000_000) * DO_MEMORY_GIB;
}

type UsageBucket = {
  at: number;
  values: Record<string, number>;
};

type ParsedUsage = {
  metrics: UsageMetric[];
  errors: string[];
};

/**
 * Turns the raw dataset rows into the metric list. Kept pure so tests can feed fixtures and
 * assert both today's totals (sum of buckets) and the hour-by-hour series.
 */
export function summarizeUsage(
  rowsByQuery: Map<string, unknown[]>,
  errors: string[],
  nowSeconds: number,
): ParsedUsage {
  const todayStart = todayStartSeconds(nowSeconds);
  const metrics: UsageMetric[] = [];
  const points = (
    rows: unknown[],
    fields: (row: Record<string, unknown>) => Record<string, number>,
  ) => {
    const acc = new Map<number, Record<string, number>>();
    for (const row of rows) {
      if (!isBucketRow(row)) continue;
      const at = parseBucketSeconds(row.bucket);
      if (at === null) continue;
      const values = fields(row);
      const bucket = acc.get(at) ?? {};
      for (const [key, value] of Object.entries(values)) {
        bucket[key] = (bucket[key] ?? 0) + value;
      }
      acc.set(at, bucket);
    }
    return [...acc.entries()].sort((a, b) => a[0] - b[0]).map(([at, values]) => ({ at, values }));
  };
  const todaySum = (buckets: UsageBucket[], pick: (values: Record<string, number>) => number) =>
    buckets
      .filter((bucket) => bucket.at >= todayStart)
      .reduce((sum, bucket) => sum + pick(bucket.values), 0);
  const seriesOf = (
    buckets: UsageBucket[],
    pick: (values: Record<string, number>) => number,
  ): UsageSeriesPoint[] => buckets.map((bucket) => ({ t: bucket.at, v: pick(bucket.values) }));

  const workers = points(rowsByQuery.get('workers') ?? [], (row) => ({
    requests: toNumber(row.requests),
    cpu_us: toNumber(row.cpu_us),
  }));
  const workersToday = todaySum(workers, (v) => v.requests ?? 0);
  const workersCpuUsToday = todaySum(workers, (v) => v.cpu_us ?? 0);
  metrics.push({
    key: 'workers_requests',
    value: workersToday,
    limit: FREE_LIMITS.workers_requests_per_day,
    unit: 'count',
    series: seriesOf(workers, (v) => v.requests ?? 0),
  });
  metrics.push({
    key: 'workers_cpu',
    value: workersToday > 0 ? workersCpuUsToday / workersToday / 1000 : 0,
    limit: FREE_LIMITS.workers_cpu_ms_per_request,
    unit: 'ms_per_request',
    series: seriesOf(workers, (v) =>
      (v.requests ?? 0) > 0 ? (v.cpu_us ?? 0) / (v.requests as number) / 1000 : 0,
    ),
  });

  const d1 = points(rowsByQuery.get('d1') ?? [], (row) => ({
    rows_read: toNumber(row.rows_read),
    rows_written: toNumber(row.rows_written),
  }));
  metrics.push({
    key: 'd1_rows_read',
    value: todaySum(d1, (v) => v.rows_read ?? 0),
    limit: FREE_LIMITS.d1_rows_read_per_day,
    unit: 'count',
    series: seriesOf(d1, (v) => v.rows_read ?? 0),
  });
  metrics.push({
    key: 'd1_rows_written',
    value: todaySum(d1, (v) => v.rows_written ?? 0),
    limit: FREE_LIMITS.d1_rows_written_per_day,
    unit: 'count',
    series: seriesOf(d1, (v) => v.rows_written ?? 0),
  });

  const durable = points(rowsByQuery.get('do') ?? [], (row) => ({
    requests: toNumber(row.requests),
    wall_us: toNumber(row.wall_us),
  }));
  metrics.push({
    key: 'do_requests',
    value: todaySum(durable, (v) => v.requests ?? 0),
    limit: FREE_LIMITS.do_requests_per_day,
    unit: 'count',
    series: seriesOf(durable, (v) => v.requests ?? 0),
  });
  metrics.push({
    key: 'do_duration',
    value: doDurationGbSeconds(todaySum(durable, (v) => v.wall_us ?? 0)),
    limit: FREE_LIMITS.do_duration_gb_s_per_day,
    unit: 'gb_s',
    series: seriesOf(durable, (v) => doDurationGbSeconds(v.wall_us ?? 0)),
  });

  const kv = points(rowsByQuery.get('kv') ?? [], (row) => {
    const action = String(row.action ?? '').toLowerCase();
    return { ops: toNumber(row.ops), [`action_${action}`]: toNumber(row.ops) };
  });
  const kvActionToday = (action: string) => todaySum(kv, (v) => v[`action_${action}`] ?? 0);
  metrics.push({
    key: 'kv_reads',
    value: kvActionToday('read'),
    limit: FREE_LIMITS.kv_reads_per_day,
    unit: 'count',
    series: [],
  });
  metrics.push({
    key: 'kv_writes',
    value: kvActionToday('write'),
    limit: FREE_LIMITS.kv_writes_per_day,
    unit: 'count',
    series: [],
  });
  metrics.push({
    key: 'kv_deletes',
    value: kvActionToday('delete'),
    limit: FREE_LIMITS.kv_deletes_per_day,
    unit: 'count',
    series: [],
  });
  metrics.push({
    key: 'kv_lists',
    value: kvActionToday('list'),
    limit: FREE_LIMITS.kv_lists_per_day,
    unit: 'count',
    series: [],
  });

  const d1StorageRow = (rowsByQuery.get('d1_storage') ?? [])[0];
  metrics.push({
    key: 'd1_storage',
    value: isBucketRow(d1StorageRow) ? toNumber(d1StorageRow.bytes) : 0,
    limit: FREE_LIMITS.d1_storage_bytes,
    unit: 'bytes',
    series: [],
  });
  const kvStorageRow = (rowsByQuery.get('kv_storage') ?? [])[0];
  metrics.push({
    key: 'kv_storage',
    value: isBucketRow(kvStorageRow) ? toNumber(kvStorageRow.bytes) : 0,
    limit: FREE_LIMITS.kv_storage_bytes,
    unit: 'bytes',
    series: [],
  });

  return { metrics, errors };
}

type QueryResult = { key: string; rows: unknown[] } | { key: string; error: string };

async function runUsageQuery(
  accountId: string,
  token: string,
  query: UsageQuery,
  range: { start: string; end: string },
): Promise<QueryResult> {
  const response = await fetch(CF_ANALYTICS_SQL_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      query: query.sql,
      scope: { accountTag: accountId },
      time_range: range,
    }),
    // Usage numbers must never be served from a cache; the worker caches them deliberately.
    cf: { cacheTtl: 0 } as RequestInitCfProperties,
  });
  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const body = (await response.json()) as { errors?: Array<{ message?: string }> };
      const message = body.errors
        ?.map((error) => error.message)
        .filter(Boolean)
        .join('; ');
      if (message) detail = `${detail}: ${message}`;
    } catch {
      // keep the status-only message
    }
    return { key: query.key, error: detail };
  }
  const body = (await response.json()) as { data?: unknown[] };
  return { key: query.key, rows: Array.isArray(body.data) ? body.data : [] };
}

const cachedUsageByAccount = new Map<
  string,
  { fetchedAtMs: number; response: CloudflareUsageResponse }
>();

/** Test seam: drops the per-isolate cache. */
export function resetCloudflareUsageCache(): void {
  cachedUsageByAccount.clear();
}

export type UsageDeps = {
  nowMs?: number;
};

/**
 * Fetches the account's usage. Never throws for a missing configuration or a failing dataset:
 * the response carries `configured` / `token_present` / `errors` so the page can explain itself.
 */
export async function collectCloudflareUsage(
  env: Env,
  db: D1Database,
  deps: UsageDeps = {},
): Promise<CloudflareUsageResponse> {
  const nowMs = deps.nowMs ?? Date.now();
  const config = await readCloudflareUsageConfig(db);
  const nowSeconds = Math.floor(nowMs / 1000);
  const base: CloudflareUsageResponse = {
    configured: config.account_id !== '',
    token_present: false,
    account_id: config.account_id === '' ? null : config.account_id,
    token_secret: config.token_secret,
    fetched_at: null,
    cached: false,
    series_hours: SERIES_HOURS,
    metrics: [],
    errors: [],
  };
  if (config.account_id === '') return base;

  const token = readWorkerSecret(env, config.token_secret);
  // No token: the page renders its own "secret is not set" card with the name filled in, so this
  // is not repeated as a dataset error.
  if (token === null) return base;
  base.token_present = true;

  const cached = cachedUsageByAccount.get(config.account_id);
  if (cached && nowMs - cached.fetchedAtMs < CACHE_TTL_MS) {
    return { ...cached.response, cached: true };
  }

  const range = {
    start: new Date((nowSeconds - SERIES_HOURS * HOUR) * 1000).toISOString(),
    end: new Date(nowSeconds * 1000).toISOString(),
  };
  const rowsByQuery = new Map<string, unknown[]>();
  const errors: string[] = [];
  const results = await Promise.all(
    buildUsageQueries().map((query) =>
      runUsageQuery(config.account_id, token, query, range).catch((error: unknown) => ({
        key: query.key,
        error: error instanceof Error ? error.message : String(error),
      })),
    ),
  );
  for (const result of results) {
    if ('error' in result) {
      errors.push(`${result.key}: ${result.error}`);
      continue;
    }
    rowsByQuery.set(result.key, result.rows);
  }

  const summary = summarizeUsage(rowsByQuery, errors, nowSeconds);
  const response: CloudflareUsageResponse = {
    ...base,
    fetched_at: nowSeconds,
    metrics: summary.metrics,
    errors: summary.errors,
  };
  cachedUsageByAccount.set(config.account_id, { fetchedAtMs: nowMs, response });
  return response;
}
