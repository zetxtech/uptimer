import { readdirSync, readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../src/env';
import { listPluginDefinitions } from '../src/plugins/registry';
import {
  listPluginFieldOptions,
  loadPluginMonitorActionValues,
  runPluginMonitorAction,
  runPluginPass,
} from '../src/plugins/runner';
import { DatabaseSync, sqliteD1 } from './helpers/sqlite-d1';

const ACCOUNT = { id: 'acc-1', name: 'Production', token_secret: 'CLOUDFLARE_API_TOKEN' };

const ENTRY = {
  id: 'rule-1',
  monitors: [1],
  account_id: 'acc-1',
  after_minutes: 5,
  record_name: 'app.example.com',
  scheme: 'https' as const,
  candidates: [
    { id: 'cand-1', host: '203.0.113.10', port: 8323, path: '/health' },
    { id: 'cand-2', host: 'backup.example.net', port: 5344, path: '/health' },
  ],
  expect_status: '200',
  expect_regex: '',
  regex_mode: 'contains' as const,
  restore_on_recovery: true,
};

const MONITOR = {
  id: 1,
  name: 'App',
  type: 'http',
  target: 'https://app.example.com',
  intervalSec: 60,
};

const migrationsDir = new URL('../migrations/', import.meta.url);
const migrationFiles = readdirSync(migrationsDir)
  .filter((name) => name.endsWith('.sql'))
  .sort();

function createDb(
  config: { settings?: Record<string, unknown>; entries?: unknown[] } = {
    settings: { accounts: [ACCOUNT] },
    entries: [ENTRY],
  },
) {
  const database = new DatabaseSync(':memory:');
  for (const name of migrationFiles) {
    database.exec(readFileSync(new URL(name, migrationsDir), 'utf8'));
  }
  database.exec(`
    INSERT INTO monitors (id, name, type, target, interval_sec, created_at, updated_at)
    VALUES (1, 'App', 'http', 'https://app.example.com', 60, 1, 1)
  `);
  database.exec(`
    INSERT INTO monitor_state (monitor_id, status, last_checked_at, last_changed_at, last_error)
    VALUES (1, 'down', 999, 999, 'HTTP 500')
  `);
  // node:sqlite on Node 22 refuses positional arguments for numbered placeholders; bind by name.
  database
    .prepare(
      `INSERT INTO plugins (id, enabled, config_json, updated_at)
       VALUES ('cloudflare-dns-failover', 1, ?1, 0)`,
    )
    .run({ '?1': JSON.stringify(config) });
  return database;
}

function makeEnv(db: DatabaseSync, token: string | null = 'cf-token') {
  return {
    DB: sqliteD1(db),
    ...(token === null ? {} : { CLOUDFLARE_API_TOKEN: token }),
  } as unknown as Env;
}

type CfCall = { method: string; path: string; body: unknown; url: string };

/**
 * Cloudflare API stub: zones, records, and PATCH updates. `probeResponses` drives the probe
 * requests, keyed by `host:port`.
 */
function mockCloudflare(
  options: {
    zones?: Array<{ id: string; name: string }>;
    record?: { id: string; content: string; type: string } | null;
    probeResponses?: Record<
      string,
      { delayMs?: number; status?: number; body?: string; fail?: boolean }
    >;
  } = {},
): CfCall[] {
  const calls: CfCall[] = [];
  const zones = options.zones ?? [{ id: 'zone123', name: 'example.com' }];
  const record =
    options.record === undefined
      ? { id: 'rec-1', content: '198.51.100.1', type: 'A' }
      : options.record;

  vi.stubGlobal('fetch', async (url: string | URL, init?: RequestInit) => {
    const asString = String(url);
    const method = init?.method ?? 'GET';
    calls.push({
      method,
      url: asString,
      path: asString.startsWith('https://api.cloudflare.com') ? new URL(asString).pathname : '',
      body: init?.body === undefined ? undefined : JSON.parse(String(init.body)),
    });

    if (asString.startsWith('https://api.cloudflare.com')) {
      const path = new URL(asString).pathname;
      if (path === '/client/v4/zones') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, result: zones, errors: [] }),
        } as unknown as Response;
      }
      if (path.endsWith('/dns_records') && method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, result: record ? [record] : [], errors: [] }),
        } as unknown as Response;
      }
      if (path.includes('/dns_records/') && method === 'PATCH') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ success: true, result: { id: 'rec-1' }, errors: [] }),
        } as unknown as Response;
      }
      return {
        ok: false,
        status: 404,
        json: async () => ({
          success: false,
          result: null,
          errors: [{ code: 1, message: 'nope' }],
        }),
      } as unknown as Response;
    }

    // Candidate probes: host:port keyed.
    const parsed = new URL(asString);
    const key = `${parsed.hostname}:${parsed.port}`;
    const canned = options.probeResponses?.[key];
    if (!canned) throw new TypeError('fetch failed');
    if (canned.fail) throw new TypeError('connection refused');
    if (canned.delayMs) await new Promise((resolve) => setTimeout(resolve, canned.delayMs));
    return {
      ok: true,
      status: canned.status ?? 200,
      text: async () => canned.body ?? 'ok',
    } as unknown as Response;
  });
  return calls;
}

const cloudflareDnsFailover = listPluginDefinitions().find(
  (plugin) => plugin.id === 'cloudflare-dns-failover',
)!;

beforeEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('cloudflare-dns-failover plugin', () => {
  it('queues a switch after the rule delay and cancels it on recovery', async () => {
    const db = createDb();
    const env = makeEnv(db);
    const down = cloudflareDnsFailover.hooks?.monitorDown;
    const up = cloudflareDnsFailover.hooks?.monitorUp;
    expect(down).toBeDefined();
    expect(up).toBeDefined();

    const ctx = {
      env,
      now: 1_000,
      settings: { accounts: [ACCOUNT] },
      entries: [ENTRY],
      log: vi.fn(),
      kv: { get: vi.fn(), set: vi.fn(), del: vi.fn() },
      schedule: vi.fn(),
      cancel: vi.fn(),
      setEntries: vi.fn(),
    };
    await down?.(
      ctx as never,
      {
        monitor: MONITOR,
        state: { status: 'down', lastCheckedAt: 999, lastChangedAt: 999, lastError: 'HTTP 500' },
      } as never,
    );
    expect(ctx.schedule).toHaveBeenCalledWith({
      key: 'dns:rule-1',
      afterSec: 300,
      monitorId: 1,
      payload: { entry_id: 'rule-1' },
    });

    await up?.(
      ctx as never,
      {
        monitor: MONITOR,
        state: { status: 'up', lastCheckedAt: 1_000, lastChangedAt: 1_000, lastError: null },
      } as never,
    );
    expect(ctx.cancel).toHaveBeenCalledWith('dns:rule-1');
  });

  it('probes every candidate and points the record at the fastest healthy one', async () => {
    const db = createDb();
    const calls = mockCloudflare({
      probeResponses: {
        '203.0.113.10:8323': { delayMs: 40, status: 200, body: 'healthy' },
        'backup.example.net:5344': { delayMs: 5, status: 200, body: 'healthy' },
      },
    });
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, payload_json, status, attempts, created_at, updated_at)
      VALUES ('cloudflare-dns-failover', 'dns:rule-1', 1, 1000, '{"entry_id":"rule-1"}', 'pending', 0, 900, 900)
    `);

    await runPluginPass(makeEnv(db), 1_000, [cloudflareDnsFailover]);

    const job = db
      .prepare("SELECT status, last_error FROM plugin_jobs WHERE key = 'dns:rule-1'")
      .get<{ status: string; last_error: string | null }>();
    expect(job).toMatchObject({ status: 'done', last_error: null });

    // Both candidates were probed, the slower one still made a request, and the record switched
    // to the faster hostname (a CNAME).
    const probes = calls.filter((call) => call.path === '');
    expect(probes.map((call) => new URL(call.url).host).sort()).toEqual([
      '203.0.113.10:8323',
      'backup.example.net:5344',
    ]);
    const patch = calls.find((call) => call.method === 'PATCH');
    expect(patch?.body).toEqual({ type: 'CNAME', content: 'backup.example.net' });

    const state = db
      .prepare(
        "SELECT value_json FROM plugin_kv WHERE plugin_id = 'cloudflare-dns-failover' AND key = 'switch:rule-1'",
      )
      .get<{ value_json: string }>();
    expect(JSON.parse(state?.value_json ?? '{}')).toMatchObject({
      previous_value: '198.51.100.1',
      previous_type: 'A',
      candidate: 'backup.example.net',
    });
  });

  it('uses an A record for an IP candidate and skips a record that already matches', async () => {
    const db = createDb({
      settings: { accounts: [ACCOUNT] },
      entries: [{ ...ENTRY, candidates: [ENTRY.candidates[0]] }],
    });
    const calls = mockCloudflare({
      probeResponses: { '203.0.113.10:8323': { status: 200 } },
    });
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, payload_json, status, attempts, created_at, updated_at)
      VALUES ('cloudflare-dns-failover', 'dns:rule-1', 1, 1000, '{"entry_id":"rule-1"}', 'pending', 0, 900, 900)
    `);

    await runPluginPass(makeEnv(db), 1_000, [cloudflareDnsFailover]);
    const patch = calls.find((call) => call.method === 'PATCH');
    expect(patch?.body).toEqual({ type: 'A', content: '203.0.113.10' });

    // A second run with the record already at the winning target does not touch the API again.
    const secondCalls = mockCloudflare({
      record: { id: 'rec-1', content: '203.0.113.10', type: 'A' },
      probeResponses: { '203.0.113.10:8323': { status: 200 } },
    });
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, payload_json, status, attempts, created_at, updated_at)
      VALUES ('cloudflare-dns-failover', 'dns:rule-1', 1, 1001, '{"entry_id":"rule-1"}', 'pending', 0, 900, 900)
    `);
    await runPluginPass(makeEnv(db), 1_001, [cloudflareDnsFailover]);
    expect(secondCalls.filter((call) => call.method === 'PATCH')).toEqual([]);
  });

  it('reports when no candidate is healthy instead of switching', async () => {
    const db = createDb();
    const calls = mockCloudflare({
      probeResponses: {
        '203.0.113.10:8323': { status: 500 },
        'backup.example.net:5344': { fail: true },
      },
    });
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, payload_json, status, attempts, created_at, updated_at)
      VALUES ('cloudflare-dns-failover', 'dns:rule-1', 1, 1000, '{"entry_id":"rule-1"}', 'pending', 0, 900, 900)
    `);

    await runPluginPass(makeEnv(db), 1_000, [cloudflareDnsFailover]);
    const job = db
      .prepare("SELECT status, last_error FROM plugin_jobs WHERE key = 'dns:rule-1'")
      .get<{ status: string; last_error: string }>();
    expect(job.status).toBe('pending'); // retried
    expect(job.last_error).toContain('no healthy candidate');
    expect(job.last_error).toContain('203.0.113.10:8323 failed (status 500)');
    expect(calls.filter((call) => call.method === 'PATCH')).toEqual([]);
  });

  it('honours the status list and the body regex', async () => {
    const db = createDb({
      settings: { accounts: [ACCOUNT] },
      entries: [
        {
          ...ENTRY,
          expect_status: '200,204',
          expect_regex: 'maintenance',
          regex_mode: 'excludes',
          candidates: [
            { id: 'cand-1', host: '203.0.113.10', port: 8323, path: '/health' },
            { id: 'cand-2', host: '203.0.113.11', port: 8323, path: '/health' },
          ],
        },
      ],
    });
    const calls = mockCloudflare({
      probeResponses: {
        // Right status but the body says it is in maintenance: rejected by the excludes rule.
        '203.0.113.10:8323': { status: 200, body: 'maintenance window' },
        // Wrong status but a clean body: also rejected.
        '203.0.113.11:8323': { status: 500, body: 'fine' },
      },
    });
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, payload_json, status, attempts, created_at, updated_at)
      VALUES ('cloudflare-dns-failover', 'dns:rule-1', 1, 1000, '{"entry_id":"rule-1"}', 'pending', 0, 900, 900)
    `);

    await runPluginPass(makeEnv(db), 1_000, [cloudflareDnsFailover]);
    const job = db
      .prepare("SELECT last_error FROM plugin_jobs WHERE key = 'dns:rule-1'")
      .get<{ last_error: string }>();
    expect(job.last_error).toContain('body did not match');
    expect(job.last_error).toContain('status 500');
    expect(calls.filter((call) => call.method === 'PATCH')).toEqual([]);
  });

  it('resolves the zone from the record name automatically', async () => {
    const db = createDb();
    const calls = mockCloudflare({
      zones: [
        { id: 'zone-root', name: 'example.com' },
        { id: 'zone-deep', name: 'app.example.com' },
      ],
      probeResponses: { '203.0.113.10:8323': { status: 200, delayMs: 1 } },
    });
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, payload_json, status, attempts, created_at, updated_at)
      VALUES ('cloudflare-dns-failover', 'dns:rule-1', 1, 1000, '{"entry_id":"rule-1"}', 'pending', 0, 900, 900)
    `);

    await runPluginPass(makeEnv(db), 1_000, [cloudflareDnsFailover]);
    // Longest matching zone wins.
    const patch = calls.find((call) => call.method === 'PATCH');
    expect(patch?.url).toContain('/zones/zone-deep/dns_records/');
  });

  it('restores the previous value and type on recovery', async () => {
    const db = createDb();
    const calls = mockCloudflare({
      record: { id: 'rec-1', content: 'backup.example.net', type: 'CNAME' },
    });
    const state = {
      previous_value: '198.51.100.1',
      previous_type: 'A',
      record_id: 'rec-1',
      zone_id: 'zone123',
      switched_at: 900,
      monitor_id: 1,
      candidate: 'backup.example.net',
    };
    let stateDeleted = false;

    const up = cloudflareDnsFailover.hooks?.monitorUp;
    const ctx = {
      env: makeEnv(db),
      now: 1_000,
      settings: { accounts: [ACCOUNT] },
      entries: [ENTRY],
      log: vi.fn(),
      kv: {
        get: async (key: string) => (key === 'switch:rule-1' ? state : null),
        set: async () => {},
        del: async () => {
          stateDeleted = true;
        },
      },
      schedule: vi.fn(),
      cancel: vi.fn(),
      setEntries: vi.fn(),
    };
    await up?.(
      ctx as never,
      {
        monitor: MONITOR,
        state: { status: 'up', lastCheckedAt: 1_000, lastChangedAt: 1_000, lastError: null },
      } as never,
    );

    const patch = calls.find((call) => call.method === 'PATCH');
    expect(patch?.body).toEqual({ type: 'A', content: '198.51.100.1' });
    expect(stateDeleted).toBe(true);
  });

  it('lists the saved accounts for the form', async () => {
    const db = createDb();
    const config = {
      settings: {
        accounts: [ACCOUNT, { id: 'acc-2', name: 'Backup', token_secret: 'CF_TOKEN_2' }],
      },
      entries: [],
    };
    const accounts = await listPluginFieldOptions(
      makeEnv(db),
      cloudflareDnsFailover,
      'accounts',
      config,
      1_000,
    );
    expect(accounts).toEqual({
      ok: true,
      options: [
        { value: 'acc-1', label: 'Production' },
        { value: 'acc-2', label: 'Backup' },
      ],
    });
    const unknownKey = await listPluginFieldOptions(
      makeEnv(db),
      cloudflareDnsFailover,
      'zones',
      config,
      1_000,
    );
    expect(unknownKey.ok).toBe(false);
  });

  it('reads and writes the rule from the per-monitor dialog', async () => {
    const db = createDb();
    const env = makeEnv(db);

    const loaded = await loadPluginMonitorActionValues(
      env,
      cloudflareDnsFailover,
      'configure',
      MONITOR,
      null,
      { settings: { accounts: [ACCOUNT] }, entries: [ENTRY] },
      1_000,
    );
    expect(loaded).toMatchObject({
      ok: true,
      values: {
        account_id: 'acc-1',
        after_minutes: 5,
        record_name: 'app.example.com',
        scheme: 'https',
        expect_status: '200',
        regex_mode: 'contains',
        restore_on_recovery: true,
      },
    });
    expect((loaded as { values: { candidates: unknown[] } }).values.candidates).toHaveLength(2);

    // A monitor without a rule starts from the defaults.
    const empty = await loadPluginMonitorActionValues(
      env,
      cloudflareDnsFailover,
      'configure',
      { ...MONITOR, id: 2, name: 'Other' },
      null,
      { settings: { accounts: [ACCOUNT] }, entries: [ENTRY] },
      1_000,
    );
    expect(empty).toEqual({ ok: true, values: {} });

    // Saving for that monitor creates a rule through ctx.setEntries.
    const created = await runPluginMonitorAction(
      env,
      cloudflareDnsFailover,
      'configure',
      { ...MONITOR, id: 2, name: 'Other' },
      null,
      { settings: { accounts: [ACCOUNT] }, entries: [ENTRY] },
      1_000,
      'zh-CN',
      {
        account_id: 'acc-1',
        after_minutes: 0,
        record_name: 'other.example.com',
        scheme: 'http',
        candidates: [{ id: 'c1', host: '198.51.100.9', port: 8080, path: '/health' }],
        expect_status: '204',
        expect_regex: 'ok',
        regex_mode: 'contains',
        restore_on_recovery: false,
      },
    );
    expect(created).toEqual({ ok: true, message: '已保存：持续故障 0 分钟后探测 1 个候选地址' });

    const stored = JSON.parse(
      db
        .prepare("SELECT config_json FROM plugins WHERE id = 'cloudflare-dns-failover'")
        .get<{ config_json: string }>()?.config_json ?? '{}',
    ) as { entries: Array<Record<string, unknown>> };
    expect(stored.entries).toHaveLength(2);
    const created2 = stored.entries.find((entry) => JSON.stringify(entry.monitors) === '[2]');
    expect(created2).toMatchObject({
      record_name: 'other.example.com',
      scheme: 'http',
      expect_status: '204',
      restore_on_recovery: false,
    });
    expect((created2?.candidates as Array<{ host: string }>)[0]?.host).toBe('198.51.100.9');

    const updated = await runPluginMonitorAction(
      env,
      cloudflareDnsFailover,
      'configure',
      MONITOR,
      null,
      { settings: { accounts: [ACCOUNT] }, entries: [ENTRY] },
      1_000,
      'en',
      {
        account_id: 'acc-1',
        after_minutes: 15,
        record_name: 'app.example.com',
        scheme: 'https',
        candidates: [{ id: 'c1', host: '203.0.113.10', port: 8323, path: '/health' }],
        expect_status: '200',
        expect_regex: '',
        regex_mode: 'contains',
        restore_on_recovery: true,
      },
    );
    expect(updated).toEqual({
      ok: true,
      message: 'Saved: probes 1 candidates after 15 minutes down',
    });
    const afterUpdate = JSON.parse(
      db
        .prepare("SELECT config_json FROM plugins WHERE id = 'cloudflare-dns-failover'")
        .get<{ config_json: string }>()?.config_json ?? '{}',
    ) as { entries: Array<{ id: string; after_minutes: number }> };
    expect(afterUpdate.entries.find((entry) => entry.id === 'rule-1')?.after_minutes).toBe(15);

    // The dialog still validates through the shared field schema.
    const invalid = await runPluginMonitorAction(
      env,
      cloudflareDnsFailover,
      'configure',
      MONITOR,
      null,
      { settings: { accounts: [ACCOUNT] }, entries: [ENTRY] },
      1_000,
      'en',
      { account_id: 'acc-1' },
    );
    expect(invalid.ok).toBe(false);
  });

  it('records switches, restores and failures in the switch log panel', async () => {
    const db = createDb();
    const env = makeEnv(db);
    mockCloudflare({
      probeResponses: {
        '203.0.113.10:8323': { delayMs: 30, status: 200 },
        'backup.example.net:5344': { status: 200, delayMs: 5 },
      },
    });
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, payload_json, status, attempts, created_at, updated_at)
      VALUES ('cloudflare-dns-failover', 'dns:rule-1', 1, 1000, '{"entry_id":"rule-1","locale":"zh-CN"}', 'pending', 0, 900, 900)
    `);
    await runPluginPass(env, 1_000, [cloudflareDnsFailover]);

    const load = () =>
      loadPluginMonitorActionValues(
        env,
        cloudflareDnsFailover,
        'log',
        MONITOR,
        null,
        { settings: { accounts: [ACCOUNT] }, entries: [ENTRY] },
        2_000,
        'zh-CN',
      );
    const loaded = await load();
    expect(loaded).toMatchObject({ ok: true });
    const panel = (loaded as { panel: { columns: string[]; rows: Array<Record<string, string>> } })
      .panel;
    expect(panel.columns).toEqual(['at', 'kind', 'record', 'detail']);
    expect(panel.rows).toHaveLength(1);
    expect(panel.rows[0]).toMatchObject({
      kind: '切换',
      record: 'app.example.com',
    });
    expect(panel.rows[0]?.detail).toContain('198.51.100.1 → backup.example.net');

    // A failing run adds an error row above the earlier switch (newest first).
    mockCloudflare({
      probeResponses: {
        '203.0.113.10:8323': { status: 500 },
        'backup.example.net:5344': { fail: true },
      },
    });
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, payload_json, status, attempts, created_at, updated_at)
      VALUES ('cloudflare-dns-failover', 'dns:rule-1', 1, 2000, '{"entry_id":"rule-1","locale":"zh-CN"}', 'pending', 0, 900, 900)
    `);
    await runPluginPass(env, 2_000, [cloudflareDnsFailover]);
    const afterFailure = (await load()) as {
      panel: { rows: Array<Record<string, string>> };
    };
    expect(afterFailure.panel.rows).toHaveLength(2);
    expect(afterFailure.panel.rows[0]?.kind).toBe('失败');
    expect(afterFailure.panel.rows[0]?.detail).toContain('没有健康的候选地址');

    // A panel action takes no values.
    const withValues = await runPluginMonitorAction(
      env,
      cloudflareDnsFailover,
      'log',
      MONITOR,
      null,
      { settings: { accounts: [ACCOUNT] }, entries: [ENTRY] },
      2_000,
      'zh-CN',
      { anything: 1 },
    );
    expect(withValues.ok).toBe(false);
  });

  it('reports the record and live probe results from the monitor menu action', async () => {
    const db = createDb();
    const env = makeEnv(db);
    mockCloudflare({
      record: { id: 'rec-1', content: '198.51.100.1', type: 'A' },
      probeResponses: {
        '203.0.113.10:8323': { delayMs: 30, status: 200, body: 'healthy' },
        'backup.example.net:5344': { status: 503 },
      },
    });

    const outcome = await runPluginMonitorAction(
      env,
      cloudflareDnsFailover,
      'check',
      MONITOR,
      { status: 'down', lastCheckedAt: 1000, lastChangedAt: 1000, lastError: 'HTTP 500' },
      { settings: { accounts: [ACCOUNT] }, entries: [ENTRY] },
      1_000,
      'zh-CN',
    );
    expect(outcome).toMatchObject({ ok: true });
    const message = (outcome as { message: string }).message;
    expect(message).toContain('app.example.com → 198.51.100.1');
    expect(message).toContain('203.0.113.10:8323 ok');
    expect(message).toContain('backup.example.net:5344 failed (status 503)');
    expect(message).toContain('最快可用 203.0.113.10');

    const unknown = await runPluginMonitorAction(
      env,
      cloudflareDnsFailover,
      'nope',
      MONITOR,
      null,
      { settings: { accounts: [ACCOUNT] }, entries: [ENTRY] },
      1_000,
    );
    expect(unknown.ok).toBe(false);
  });
});
