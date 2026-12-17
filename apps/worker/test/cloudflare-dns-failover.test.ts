import { readdirSync, readFileSync } from 'node:fs';

import { afterEach, describe, expect, it, vi } from 'vitest';

import cloudflareDnsFailover from '../../../plugins/cloudflare-dns-failover';
import { runPluginPass } from '../src/plugins/runner';
import type { Env } from '../src/env';
import { DatabaseSync, sqliteD1 } from './helpers/sqlite-d1';

const migrationsDir = new URL('../migrations/', import.meta.url);
const files = readdirSync(migrationsDir)
  .filter((name) => name.endsWith('.sql'))
  .sort();

const CONFIG = {
  monitor_ids: [1],
  after_minutes: 5,
  zone_id: 'zone123',
  record_name: 'app.example.com',
  record_type: 'A',
  failover_value: '192.0.2.10',
  restore_on_recovery: true,
  api_token_secret_ref: 'CLOUDFLARE_API_TOKEN',
};

type RecordedRequest = { url: string; method: string; auth: string | null; body: string | null };

function createDb(config: Record<string, unknown> = CONFIG, enabled = true): DatabaseSync {
  const database = new DatabaseSync(':memory:');
  for (const name of files) database.exec(readFileSync(new URL(name, migrationsDir), 'utf8'));
  database.exec(`
    INSERT INTO monitors (id, name, type, target, interval_sec, created_at, updated_at)
    VALUES (1, 'App', 'http', 'https://app.example.com', 60, 1, 1)
  `);
  database.exec(`
    INSERT INTO monitor_state (monitor_id, status, last_checked_at, last_changed_at, last_error)
    VALUES (1, 'down', 1000, 1000, 'HTTP 500')
  `);
  database.exec(`
    INSERT INTO plugins (id, enabled, config_json, updated_at)
    VALUES ('cloudflare-dns-failover', ${enabled ? 1 : 0}, '${JSON.stringify(config)}', 1000)
  `);
  return database;
}

function seedOutage(db: DatabaseSync, startedAt: number, endedAt: number | null): void {
  db.exec(`
    INSERT INTO outages (monitor_id, started_at, ended_at, initial_error, last_error)
    VALUES (1, ${startedAt}, ${endedAt === null ? 'NULL' : endedAt}, 'HTTP 500', 'HTTP 500')
  `);
}

function mockCloudflare(record: { id: string; content: string }): RecordedRequest[] {
  const requests: RecordedRequest[] = [];
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    requests.push({
      url: String(input),
      method: init?.method ?? 'GET',
      auth: headers['Authorization'] ?? null,
      body: typeof init?.body === 'string' ? init.body : null,
    });
    const isList = String(input).includes('/dns_records?');
    const result = isList
      ? [{ id: record.id, content: record.content, name: 'app.example.com', type: 'A' }]
      : { id: record.id, content: 'x', name: 'app.example.com', type: 'A' };
    return {
      ok: true,
      status: 200,
      json: async () => ({ success: true, result, errors: [] }),
    } as unknown as Response;
  });
  return requests;
}

function makeEnv(db: DatabaseSync, secret: string | null = 'token-abc'): Env {
  return {
    DB: sqliteD1(db),
    ...(secret === null ? {} : { CLOUDFLARE_API_TOKEN: secret }),
  } as unknown as Env;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('cloudflare-dns-failover plugin', () => {
  it('queues the switch on downtime and moves the record once the delay has passed', async () => {
    const db = createDb();
    await runPluginPass(makeEnv(db), 1_000, [cloudflareDnsFailover]); // cursor baseline
    seedOutage(db, 1_010, null);
    const requests = mockCloudflare({ id: 'rec-1', content: '198.51.100.1' });

    await runPluginPass(makeEnv(db), 1_020, [cloudflareDnsFailover]);
    const queued = db
      .prepare(
        "SELECT key, due_at, status, monitor_id, payload_json FROM plugin_jobs WHERE plugin_id = 'cloudflare-dns-failover'",
      )
      .get<{
        key: string;
        due_at: number;
        status: string;
        monitor_id: number;
        payload_json: string;
      }>();
    expect(queued).toEqual({
      key: 'dns:zone123:app.example.com:A',
      due_at: 1_320,
      status: 'pending',
      monitor_id: 1,
      payload_json: '{"record_name":"app.example.com"}',
    });
    expect(requests).toEqual([]);

    // Not due yet: nothing happens.
    await runPluginPass(makeEnv(db), 1_310, [cloudflareDnsFailover]);
    expect(requests).toEqual([]);

    await runPluginPass(makeEnv(db), 1_320, [cloudflareDnsFailover]);
    expect(requests).toEqual([
      {
        url: 'https://api.cloudflare.com/client/v4/zones/zone123/dns_records?type=A&name=app.example.com',
        method: 'GET',
        auth: 'Bearer token-abc',
        body: null,
      },
      {
        url: 'https://api.cloudflare.com/client/v4/zones/zone123/dns_records/rec-1',
        method: 'PATCH',
        auth: 'Bearer token-abc',
        body: '{"content":"192.0.2.10"}',
      },
    ]);

    const job = db
      .prepare("SELECT status FROM plugin_jobs WHERE plugin_id = 'cloudflare-dns-failover'")
      .get<{ status: string }>();
    expect(job?.status).toBe('done');
    const kv = db
      .prepare(
        "SELECT value_json FROM plugin_kv WHERE plugin_id = 'cloudflare-dns-failover' AND key = 'switch:zone123:app.example.com:A'",
      )
      .get<{ value_json: string }>();
    expect(JSON.parse(kv?.value_json ?? 'null')).toMatchObject({
      previous_value: '198.51.100.1',
      record_id: 'rec-1',
      monitor_id: 1,
    });
  });

  it('restores the previous record when the monitor recovers, and cancels an armed switch', async () => {
    const db = createDb();
    await runPluginPass(makeEnv(db), 1_000, [cloudflareDnsFailover]);
    seedOutage(db, 1_010, 1_100);
    db.exec("UPDATE monitor_state SET status = 'up' WHERE monitor_id = 1");
    const requests = mockCloudflare({ id: 'rec-1', content: '192.0.2.10' });
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, status, attempts, created_at, updated_at)
      VALUES ('cloudflare-dns-failover', 'dns:zone123:app.example.com:A', 1, 1400, 'pending', 0, 1010, 1010)
    `);
    db.exec(`
      INSERT INTO plugin_kv (plugin_id, key, value_json, updated_at)
      VALUES ('cloudflare-dns-failover', 'switch:zone123:app.example.com:A',
              '{"previous_value":"198.51.100.1","record_id":"rec-1","switched_at":1100,"monitor_id":1}', 1100)
    `);

    await runPluginPass(makeEnv(db), 1_110, [cloudflareDnsFailover]);

    const job = db
      .prepare("SELECT status FROM plugin_jobs WHERE plugin_id = 'cloudflare-dns-failover'")
      .get<{ status: string }>();
    expect(job?.status).toBe('cancelled');
    expect(requests).toEqual([
      {
        url: 'https://api.cloudflare.com/client/v4/zones/zone123/dns_records?type=A&name=app.example.com',
        method: 'GET',
        auth: 'Bearer token-abc',
        body: null,
      },
      {
        url: 'https://api.cloudflare.com/client/v4/zones/zone123/dns_records/rec-1',
        method: 'PATCH',
        auth: 'Bearer token-abc',
        body: '{"content":"198.51.100.1"}',
      },
    ]);
    const kv = db
      .prepare(
        "SELECT COUNT(*) AS count FROM plugin_kv WHERE plugin_id = 'cloudflare-dns-failover'",
      )
      .get<{ count: number }>();
    expect(kv?.count).toBe(0);
  });

  it('leaves the record alone when the monitor recovered because it was paused', async () => {
    const db = createDb();
    await runPluginPass(makeEnv(db), 1_000, [cloudflareDnsFailover]);
    seedOutage(db, 1_010, 1_100);
    db.exec("UPDATE monitor_state SET status = 'paused' WHERE monitor_id = 1");
    const requests = mockCloudflare({ id: 'rec-1', content: '192.0.2.10' });
    db.exec(`
      INSERT INTO plugin_kv (plugin_id, key, value_json, updated_at)
      VALUES ('cloudflare-dns-failover', 'switch:zone123:app.example.com:A',
              '{"previous_value":"198.51.100.1","record_id":"rec-1","switched_at":1100,"monitor_id":1}', 1100)
    `);

    await runPluginPass(makeEnv(db), 1_110, [cloudflareDnsFailover]);
    expect(requests).toEqual([]);
    const kv = db
      .prepare(
        "SELECT COUNT(*) AS count FROM plugin_kv WHERE plugin_id = 'cloudflare-dns-failover'",
      )
      .get<{ count: number }>();
    expect(kv?.count).toBe(1);
  });

  it('skips the switch when the monitor is back up by the time the job runs', async () => {
    const db = createDb();
    db.exec("UPDATE monitor_state SET status = 'up' WHERE monitor_id = 1");
    const requests = mockCloudflare({ id: 'rec-1', content: '198.51.100.1' });
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, status, attempts, created_at, updated_at)
      VALUES ('cloudflare-dns-failover', 'dns:zone123:app.example.com:A', 1, 1000, 'pending', 0, 900, 900)
    `);
    await runPluginPass(makeEnv(db), 1_000, [cloudflareDnsFailover]);
    expect(requests).toEqual([]);
    const job = db
      .prepare("SELECT status FROM plugin_jobs WHERE plugin_id = 'cloudflare-dns-failover'")
      .get<{ status: string }>();
    expect(job?.status).toBe('done');
  });

  it('does not switch again when the record already points at the failover value', async () => {
    const db = createDb();
    const requests = mockCloudflare({ id: 'rec-1', content: '192.0.2.10' });
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, status, attempts, created_at, updated_at)
      VALUES ('cloudflare-dns-failover', 'dns:zone123:app.example.com:A', 1, 1000, 'pending', 0, 900, 900)
    `);
    await runPluginPass(makeEnv(db), 1_000, [cloudflareDnsFailover]);
    expect(requests.map((request) => request.method)).toEqual(['GET']);
    const kv = db
      .prepare(
        "SELECT COUNT(*) AS count FROM plugin_kv WHERE plugin_id = 'cloudflare-dns-failover'",
      )
      .get<{ count: number }>();
    expect(kv?.count).toBe(0);
  });

  it('fails the job with a readable error when the API token secret is missing', async () => {
    const db = createDb();
    const requests = mockCloudflare({ id: 'rec-1', content: '198.51.100.1' });
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, status, attempts, created_at, updated_at)
      VALUES ('cloudflare-dns-failover', 'dns:zone123:app.example.com:A', 1, 1000, 'pending', 0, 900, 900)
    `);
    await runPluginPass(makeEnv(db, null), 1_000, [cloudflareDnsFailover]);
    expect(requests).toEqual([]);
    const job = db
      .prepare(
        "SELECT status, attempts, last_error FROM plugin_jobs WHERE plugin_id = 'cloudflare-dns-failover'",
      )
      .get<{ status: string; attempts: number; last_error: string }>();
    expect(job).toEqual({
      status: 'pending',
      attempts: 1,
      last_error: 'missing secret CLOUDFLARE_API_TOKEN',
    });
  });

  it('never runs when the plugin is disabled', async () => {
    const db = createDb(CONFIG, false);
    await runPluginPass(makeEnv(db), 1_000, [cloudflareDnsFailover]);
    seedOutage(db, 1_010, null);
    const requests = mockCloudflare({ id: 'rec-1', content: '198.51.100.1' });

    await runPluginPass(makeEnv(db), 1_020, [cloudflareDnsFailover]);
    await runPluginPass(makeEnv(db), 1_400, [cloudflareDnsFailover]);
    expect(requests).toEqual([]);
    const jobs = db.prepare('SELECT COUNT(*) AS count FROM plugin_jobs').get<{ count: number }>();
    expect(jobs?.count).toBe(0);
  });
});
