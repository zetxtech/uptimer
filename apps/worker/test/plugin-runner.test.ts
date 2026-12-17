import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { definePlugin } from '../src/plugins/api';
import { PLUGIN_CURSOR_SETTING_KEY, runPluginPass } from '../src/plugins/runner';
import type { Env } from '../src/env';
import { DatabaseSync, sqliteD1 } from './helpers/sqlite-d1';

const migrationsDir = new URL('../migrations/', import.meta.url);
const files = readdirSync(migrationsDir)
  .filter((name) => name.endsWith('.sql'))
  .sort();

function createDb(): DatabaseSync {
  const database = new DatabaseSync(':memory:');
  for (const name of files) database.exec(readFileSync(new URL(name, migrationsDir), 'utf8'));
  return database;
}

function makeEnv(db: DatabaseSync, extra: Record<string, unknown> = {}): Env {
  return { DB: sqliteD1(db), ...extra } as unknown as Env;
}

function seedMonitor(db: DatabaseSync, id: number, status: string): void {
  db.exec(`
    INSERT INTO monitors (id, name, type, target, interval_sec, created_at, updated_at)
    VALUES (${id}, 'Monitor ${id}', 'http', 'https://example.com/${id}', 60, 1, 1)
  `);
  db.exec(`
    INSERT INTO monitor_state (monitor_id, status, last_checked_at, last_changed_at, last_error)
    VALUES (${id}, '${status}', 1000, 1000, NULL)
  `);
}

function seedOutage(
  db: DatabaseSync,
  input: { monitorId: number; startedAt: number; endedAt?: number | null; withIncident?: boolean },
): number {
  const endedAt = input.endedAt ?? null;
  db.exec(`
    INSERT INTO outages (monitor_id, started_at, ended_at, initial_error, last_error)
    VALUES (${input.monitorId}, ${input.startedAt}, ${endedAt === null ? 'NULL' : endedAt}, 'HTTP 500', 'timeout')
  `);
  const outageId = db.prepare('SELECT MAX(id) AS id FROM outages').get<{ id: number }>()?.id ?? 0;
  if (input.withIncident === true) {
    db.exec(`
      INSERT INTO incidents (title, status, impact, started_at, outage_id)
      VALUES ('Monitor ${input.monitorId}', '${endedAt === null ? 'investigating' : 'resolved'}', 'major', ${input.startedAt}, ${outageId})
    `);
  }
  return outageId;
}

function readCursor(db: DatabaseSync): string | null {
  const row = db
    .prepare('SELECT value FROM settings WHERE key = ?')
    .get<{ value: string }>(PLUGIN_CURSOR_SETTING_KEY);
  return row?.value ?? null;
}

describe('plugin runner', () => {
  it('initializes the cursor on a fresh database and never replays historical outages', async () => {
    const db = createDb();
    const calls: string[] = [];
    const plugin = definePlugin({
      id: 'alpha',
      name: 'Alpha',
      description: 'test plugin',
      defaultEnabled: true,
      hooks: {
        monitorDown: (_ctx, event) => {
          calls.push(`down:${event.monitor.id}`);
        },
      },
    });
    seedMonitor(db, 1, 'down');
    seedOutage(db, { monitorId: 1, startedAt: 100, withIncident: true });

    await runPluginPass(makeEnv(db), 1_000, [plugin]);
    expect(calls).toEqual([]);
    expect(readCursor(db)).toBe('1000');

    await runPluginPass(makeEnv(db), 1_060, [plugin]);
    expect(calls).toEqual([]);

    const pluginRow = db
      .prepare("SELECT enabled, config_json FROM plugins WHERE id = 'alpha'")
      .get<{ enabled: number; config_json: string | null }>();
    expect(pluginRow).toEqual({ enabled: 1, config_json: null });
  });

  it('fires down and recovery hooks with monitor, state and incident context', async () => {
    const db = createDb();
    const calls: string[] = [];
    const plugin = definePlugin({
      id: 'alpha',
      name: 'Alpha',
      description: '',
      defaultEnabled: true,
      hooks: {
        monitorDown: (_ctx, event) => {
          calls.push(
            `down:${event.monitor.id}:${event.monitor.name}:${event.state.status}:incident=${event.incident?.id ?? 'none'}:dur=${event.durationSec}`,
          );
        },
        monitorUp: (_ctx, event) => {
          calls.push(`up:${event.monitor.id}:${event.state.status}:dur=${event.durationSec}`);
        },
      },
    });
    seedMonitor(db, 1, 'up');
    seedOutage(db, { monitorId: 1, startedAt: 1_010, endedAt: 1_070, withIncident: true });

    await runPluginPass(makeEnv(db), 900, [plugin]); // establishes cursor at 900
    expect(calls).toEqual([]);

    await runPluginPass(makeEnv(db), 1_080, [plugin]);
    // The outage already closed by the time the pass sees it: the down event carries its full
    // length (a flap inside one scheduler window), and the recovery event repeats it.
    expect(calls).toEqual(['down:1:Monitor 1:up:incident=1:dur=60', 'up:1:up:dur=60']);
  });

  it('only runs enabled plugins, and leaves their pending jobs untouched while disabled', async () => {
    const db = createDb();
    const calls: string[] = [];
    const alpha = definePlugin({
      id: 'alpha',
      name: 'Alpha',
      description: '',
      defaultEnabled: true,
      hooks: { monitorDown: (_ctx, event) => calls.push(`alpha:${event.monitor.id}`) },
    });
    const beta = definePlugin({
      id: 'beta',
      name: 'Beta',
      description: '',
      defaultEnabled: false,
      hooks: { monitorDown: (_ctx, event) => calls.push(`beta:${event.monitor.id}`) },
      runScheduled: (_ctx, run) => calls.push(`beta-job:${run.job.key}`),
    });
    seedMonitor(db, 1, 'down');
    await runPluginPass(makeEnv(db), 1_000, [alpha, beta]);
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, status, attempts, created_at, updated_at)
      VALUES ('beta', 'armed', 1, 1000, 'pending', 0, 1000, 1000)
    `);
    seedOutage(db, { monitorId: 1, startedAt: 1_010, withIncident: true });

    await runPluginPass(makeEnv(db), 1_020, [alpha, beta]);
    expect(calls).toEqual(['alpha:1']);
    const job = db
      .prepare("SELECT status FROM plugin_jobs WHERE plugin_id = 'beta'")
      .get<{ status: string }>();
    expect(job?.status).toBe('pending');
  });

  it('schedules, replaces and cancels jobs through the context', async () => {
    const db = createDb();
    let schedules = 0;
    const plugin = definePlugin({
      id: 'alpha',
      name: 'Alpha',
      description: '',
      defaultEnabled: true,
      hooks: {
        monitorDown: async (ctx, event) => {
          schedules += 1;
          await ctx.schedule({
            key: 'dns:example.com',
            afterSec: 300,
            monitorId: event.monitor.id,
            payload: { attempt: schedules },
          });
        },
        monitorUp: async (ctx) => {
          await ctx.cancel('dns:example.com');
        },
      },
    });
    seedMonitor(db, 1, 'down');
    await runPluginPass(makeEnv(db), 1_000, [plugin]); // cursor baseline

    seedOutage(db, { monitorId: 1, startedAt: 1_010, withIncident: true });
    await runPluginPass(makeEnv(db), 1_020, [plugin]);
    let job = db
      .prepare("SELECT due_at, status, payload_json FROM plugin_jobs WHERE plugin_id = 'alpha'")
      .get<{ due_at: number; status: string; payload_json: string }>();
    expect(job).toEqual({ due_at: 1_320, status: 'pending', payload_json: '{"attempt":1}' });

    // A second outage edge refreshes the same key instead of stacking a second job.
    seedOutage(db, { monitorId: 1, startedAt: 1_030, withIncident: true });
    await runPluginPass(makeEnv(db), 1_040, [plugin]);
    const rows = db
      .prepare("SELECT COUNT(*) AS count FROM plugin_jobs WHERE plugin_id = 'alpha'")
      .get<{ count: number }>();
    expect(rows?.count).toBe(1);
    job = db
      .prepare("SELECT due_at, payload_json FROM plugin_jobs WHERE plugin_id = 'alpha'")
      .get<{ due_at: number; payload_json: string }>();
    expect(job).toEqual({ due_at: 1_340, payload_json: '{"attempt":2}' });

    db.exec('UPDATE outages SET ended_at = 1_050 WHERE id = (SELECT MAX(id) FROM outages)');
    await runPluginPass(makeEnv(db), 1_060, [plugin]);
    const cancelled = db
      .prepare("SELECT status FROM plugin_jobs WHERE plugin_id = 'alpha'")
      .get<{ status: string }>();
    expect(cancelled?.status).toBe('cancelled');
  });

  it('runs due jobs once and retries failures with backoff before giving up', async () => {
    const db = createDb();
    const runs: string[] = [];
    let failing = true;
    const plugin = definePlugin({
      id: 'alpha',
      name: 'Alpha',
      description: '',
      defaultEnabled: true,
      runScheduled: (_ctx, run) => {
        runs.push(`job:${run.job.key}:attempt=${run.job.attempts}`);
        if (failing) throw new Error('switch failed');
      },
    });
    seedMonitor(db, 1, 'down');
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, payload_json, status, attempts, created_at, updated_at)
      VALUES ('alpha', 'k1', 1, 1000, '{"a":1}', 'pending', 0, 1000, 1000)
    `);
    await runPluginPass(makeEnv(db), 1_000, [plugin]);

    let job = db
      .prepare("SELECT status, attempts, last_error, due_at FROM plugin_jobs WHERE key = 'k1'")
      .get<{ status: string; attempts: number; last_error: string; due_at: number }>();
    expect(job).toEqual({
      status: 'pending',
      attempts: 1,
      last_error: 'switch failed',
      due_at: 1_060,
    });

    failing = false;
    await runPluginPass(makeEnv(db), 2_000, [plugin]);
    job = db
      .prepare("SELECT status, attempts, last_error FROM plugin_jobs WHERE key = 'k1'")
      .get<{ status: string; attempts: number; last_error: string | null }>();
    expect(job).toEqual({ status: 'done', attempts: 1, last_error: null });
    expect(runs).toEqual(['job:k1:attempt=0', 'job:k1:attempt=1']);

    // After the third failure the job is given up on and stays visible with its error.
    failing = true;
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, payload_json, status, attempts, created_at, updated_at)
      VALUES ('alpha', 'k2', 1, 3000, NULL, 'pending', 2, 3000, 3000)
    `);
    await runPluginPass(makeEnv(db), 3_000, [plugin]);
    const failed = db
      .prepare("SELECT status, attempts, last_error FROM plugin_jobs WHERE key = 'k2'")
      .get<{ status: string; attempts: number; last_error: string }>();
    expect(failed).toEqual({ status: 'failed', attempts: 3, last_error: 'switch failed' });
  });

  it('isolates failing hooks, records the error on the plugin row and keeps others running', async () => {
    const db = createDb();
    const calls: string[] = [];
    const alpha = definePlugin({
      id: 'alpha',
      name: 'Alpha',
      description: '',
      defaultEnabled: true,
      hooks: {
        monitorDown: () => {
          throw new Error('alpha exploded');
        },
      },
    });
    const beta = definePlugin({
      id: 'beta',
      name: 'Beta',
      description: '',
      defaultEnabled: true,
      hooks: { monitorDown: (_ctx, event) => calls.push(`beta:${event.monitor.id}`) },
    });
    seedMonitor(db, 1, 'down');
    await runPluginPass(makeEnv(db), 1_000, [alpha, beta]);
    seedOutage(db, { monitorId: 1, startedAt: 1_010, withIncident: true });

    await expect(runPluginPass(makeEnv(db), 1_020, [alpha, beta])).resolves.toBeUndefined();
    expect(calls).toEqual(['beta:1']);
    const alphaRow = db
      .prepare("SELECT last_error, last_run_at FROM plugins WHERE id = 'alpha'")
      .get<{ last_error: string; last_run_at: number }>();
    expect(alphaRow?.last_error).toBe('monitorDown: alpha exploded');
    expect(alphaRow?.last_run_at).toBe(1_020);
  });

  it('times out a hook that never settles', async () => {
    const db = createDb();
    const plugin = definePlugin({
      id: 'alpha',
      name: 'Alpha',
      description: '',
      defaultEnabled: true,
      timeoutMs: 20,
      hooks: {
        monitorDown: () => new Promise<void>(() => {}),
      },
    });
    seedMonitor(db, 1, 'down');
    await runPluginPass(makeEnv(db), 1_000, [plugin]);
    seedOutage(db, { monitorId: 1, startedAt: 1_010, withIncident: true });

    await runPluginPass(makeEnv(db), 1_020, [plugin]);
    const row = db
      .prepare("SELECT last_error FROM plugins WHERE id = 'alpha'")
      .get<{ last_error: string }>();
    expect(row?.last_error).toContain('timed out after 20ms');
  });

  it('skips plugins whose stored settings do not match the declared fields', async () => {
    const db = createDb();
    const calls: string[] = [];
    const plugin = definePlugin({
      id: 'alpha',
      name: 'Alpha',
      description: '',
      defaultEnabled: true,
      settingsFields: [{ key: 'threshold', type: 'number', label: 'Threshold', default: 1 }],
      hooks: { monitorDown: (_ctx, event) => calls.push(`alpha:${event.monitor.id}`) },
    });
    seedMonitor(db, 1, 'down');
    await runPluginPass(makeEnv(db), 1_000, [plugin]);
    db.exec(
      'UPDATE plugins SET config_json = \'{"settings":{"threshold":"high"},"entries":[]}\' WHERE id = \'alpha\'',
    );
    seedOutage(db, { monitorId: 1, startedAt: 1_010, withIncident: true });

    await runPluginPass(makeEnv(db), 1_020, [plugin]);
    expect(calls).toEqual([]);
    const row = db
      .prepare("SELECT last_error FROM plugins WHERE id = 'alpha'")
      .get<{ last_error: string }>();
    expect(row?.last_error).toContain('invalid config: settings.threshold:');
  });

  it('skips plugins whose stored entries do not match the declared fields', async () => {
    const db = createDb();
    const calls: string[] = [];
    const plugin = definePlugin({
      id: 'alpha',
      name: 'Alpha',
      description: '',
      defaultEnabled: true,
      entryFields: [{ key: 'label', type: 'text', label: 'Label' }],
      hooks: { monitorDown: (_ctx, event) => calls.push(`alpha:${event.monitor.id}`) },
    });
    seedMonitor(db, 1, 'down');
    await runPluginPass(makeEnv(db), 1_000, [plugin]);
    // A missing required value inside an entry, and an entry without an id.
    db.exec(
      'UPDATE plugins SET config_json = \'{"settings":{},"entries":[{"id":"a","label":""}]}\' WHERE id = \'alpha\'',
    );
    seedOutage(db, { monitorId: 1, startedAt: 1_010, withIncident: true });

    await runPluginPass(makeEnv(db), 1_020, [plugin]);
    expect(calls).toEqual([]);
    const row = db
      .prepare("SELECT last_error FROM plugins WHERE id = 'alpha'")
      .get<{ last_error: string }>();
    expect(row?.last_error).toContain('invalid config: entries.0.label:');
  });

  it('hands plugins their settings and entries with defaults filled in', async () => {
    const db = createDb();
    const seen: unknown[] = [];
    const plugin = definePlugin({
      id: 'alpha',
      name: 'Alpha',
      description: '',
      defaultEnabled: true,
      settingsFields: [
        {
          key: 'kind',
          type: 'select',
          label: 'Kind',
          options: [{ value: 'a', label: 'A' }],
          default: 'a',
        },
        { key: 'attempts', type: 'number', label: 'Attempts', default: 2 },
        { key: 'label', type: 'text', label: 'Label', required: false },
        { key: 'flag', type: 'boolean', label: 'Flag' },
      ],
      entryFields: [
        { key: 'title', type: 'text', label: 'Title' },
        { key: 'urgent', type: 'boolean', label: 'Urgent' },
      ],
      hooks: {
        monitorDown: (ctx) => {
          seen.push({ settings: { ...ctx.settings }, entries: ctx.entries });
        },
      },
    });
    seedMonitor(db, 1, 'down');
    await runPluginPass(makeEnv(db), 1_000, [plugin]); // inserts the row with field defaults
    db.exec(
      'UPDATE plugins SET config_json = \'{"settings":{"kind":"a","attempts":4},"entries":[{"id":"rule-1","title":"First"}]}\' WHERE id = \'alpha\'',
    );
    seedOutage(db, { monitorId: 1, startedAt: 1_010, withIncident: true });
    await runPluginPass(makeEnv(db), 1_020, [plugin]);

    expect(seen).toEqual([
      {
        settings: { kind: 'a', attempts: 4, flag: false },
        entries: [{ id: 'rule-1', title: 'First', urgent: false }],
      },
    ]);
  });

  it('accepts plugin-provided items in monitor fields that declare optionsFrom', async () => {
    const db = createDb();
    const seen: unknown[] = [];
    const plugin = definePlugin({
      id: 'alpha',
      name: 'Alpha',
      description: '',
      defaultEnabled: true,
      entryFields: [
        { key: 'targets', type: 'monitors', label: 'Targets', optionsFrom: 'targets' },
        {
          key: 'primary',
          type: 'monitor',
          label: 'Primary',
          required: false,
          optionsFrom: 'targets',
        },
      ],
      hooks: {
        monitorDown: (ctx) => {
          seen.push(
            ctx.entries.map((entry) => ({ targets: entry.targets, primary: entry.primary })),
          );
        },
      },
    });
    seedMonitor(db, 1, 'down');
    await runPluginPass(makeEnv(db), 1_000, [plugin]);
    db.exec(
      'UPDATE plugins SET config_json = \'{"settings":{},"entries":[{"id":"r1","targets":[1,"all-monitors"],"primary":"external:cdn"}]}\' WHERE id = \'alpha\'',
    );
    seedOutage(db, { monitorId: 1, startedAt: 1_010, withIncident: true });
    await runPluginPass(makeEnv(db), 1_020, [plugin]);

    expect(seen).toEqual([[{ targets: [1, 'all-monitors'], primary: 'external:cdn' }]]);
  });

  it('gives plugins an isolated key-value store', async () => {
    const db = createDb();
    const seen: unknown[] = [];
    const plugin = definePlugin({
      id: 'alpha',
      name: 'Alpha',
      description: '',
      defaultEnabled: true,
      runScheduled: async (ctx, run) => {
        await ctx.kv.set('fingerprint', { monitor: run.job.monitorId });
        seen.push(await ctx.kv.get('fingerprint'));
        await ctx.kv.del('fingerprint');
        seen.push(await ctx.kv.get('fingerprint'));
      },
    });
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, status, attempts, created_at, updated_at)
      VALUES ('alpha', 'k1', 1, 1000, 'pending', 0, 1000, 1000)
    `);
    await runPluginPass(makeEnv(db), 1_000, [plugin]);
    expect(seen).toEqual([{ monitor: 1 }, null]);
    const kvRows = db.prepare('SELECT COUNT(*) AS count FROM plugin_kv').get<{ count: number }>();
    expect(kvRows?.count).toBe(0);
  });

  it('hands back jobs left running by a dead runner and drops long-finished ones', async () => {
    const db = createDb();
    const runs: string[] = [];
    const now = 1_800_000_000;
    const plugin = definePlugin({
      id: 'alpha',
      name: 'Alpha',
      description: '',
      defaultEnabled: true,
      runScheduled: (_ctx, run) => {
        runs.push(run.job.key);
      },
    });
    db.exec(`
      INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, status, attempts, created_at, updated_at)
      VALUES ('alpha', 'stuck', 1, ${now - 5000}, 'running', 0, ${now - 5000}, ${now - 5000}),
             ('alpha', 'old', 1, ${now - 5000}, 'done', 0, 1, 1)
    `);
    await runPluginPass(makeEnv(db), now, [plugin]);
    expect(runs).toEqual(['stuck']);
    const stuck = db
      .prepare("SELECT status FROM plugin_jobs WHERE key = 'stuck'")
      .get<{ status: string }>();
    expect(stuck?.status).toBe('done');
    const old = db
      .prepare("SELECT COUNT(*) AS count FROM plugin_jobs WHERE key = 'old'")
      .get<{ count: number }>();
    expect(old?.count).toBe(0);
  });
});
