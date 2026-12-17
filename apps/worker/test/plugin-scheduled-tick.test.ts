import { readdirSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import type { Env } from '../src/env';
import { runScheduledTick } from '../src/scheduler/scheduled';
import { DatabaseSync, sqliteD1 } from './helpers/sqlite-d1';

const migrationsDir = new URL('../migrations/', import.meta.url);
const files = readdirSync(migrationsDir)
  .filter((name) => name.endsWith('.sql'))
  .sort();

type JobAttempt = { key: string; due_at: number; status: string };

describe('plugin pass inside the scheduled tick', () => {
  it('fires plugin hooks on an idle tick that has no monitors to check', async () => {
    const now = Math.floor(Date.now() / 1000);
    const database = new DatabaseSync(':memory:');
    try {
      for (const name of files) {
        database.exec(readFileSync(new URL(name, migrationsDir), 'utf8'));
      }
      // A paused monitor keeps the tick on its idle path while still giving the outage something
      // to join against.
      database.exec(`
        INSERT INTO monitors (id, name, type, target, interval_sec, is_active, created_at, updated_at)
        VALUES (1, 'App', 'http', 'https://app.example.com', 60, 0, ${now - 3600}, ${now - 3600})
      `);
      database.exec(`
        INSERT INTO monitor_state (monitor_id, status, last_checked_at, last_changed_at, last_error)
        VALUES (1, 'down', ${now - 120}, ${now - 120}, 'HTTP 500')
      `);
      database.exec(`
        INSERT INTO outages (monitor_id, started_at, ended_at, initial_error, last_error)
        VALUES (1, ${now - 100}, NULL, 'HTTP 500', 'HTTP 500')
      `);
      database.exec(`
        INSERT INTO plugins (id, enabled, config_json, updated_at)
        VALUES (
          'cloudflare-dns-failover',
          1,
          '{"settings":{"accounts":[{"id":"acc-1","name":"Production","token_secret":"CLOUDFLARE_API_TOKEN"}]},"entries":[{"id":"rule-1","monitors":[1],"account_id":"acc-1","after_minutes":5,"record_name":"app.example.com","candidates":[{"id":"cand-1","host":"192.0.2.10","port":443,"path":"/health"}],"scheme":"https","expect_status":"200","expect_regex":"","regex_mode":"contains","restore_on_recovery":true}]}',
          ${now - 3600}
        )
      `);
      // A cursor from an earlier tick, so the outage above counts as a fresh event.
      database.exec(`INSERT INTO settings (key, value) VALUES ('plugins.cursor', '${now - 200}')`);

      const env = { DB: sqliteD1(database) } as unknown as Env;
      const pending: Promise<unknown>[] = [];
      await runScheduledTick(env, {
        waitUntil: (promise: Promise<unknown>) => {
          pending.push(Promise.resolve(promise).catch(() => undefined));
        },
      } as unknown as ExecutionContext);
      await Promise.all(pending);

      const job = database
        .prepare(
          "SELECT key, due_at, status FROM plugin_jobs WHERE plugin_id = 'cloudflare-dns-failover'",
        )
        .get<JobAttempt>();
      expect(job).toMatchObject({ key: 'dns:rule-1', status: 'pending' });
      expect(job?.due_at).toBeGreaterThanOrEqual(now + 299);
      expect(job?.due_at).toBeLessThanOrEqual(now + 301);

      const pluginRow = database
        .prepare("SELECT last_run_at, last_error FROM plugins WHERE id = 'cloudflare-dns-failover'")
        .get<{ last_run_at: number; last_error: string | null }>();
      expect(pluginRow?.last_run_at).toBeGreaterThanOrEqual(now - 5);
      expect(pluginRow?.last_error).toBeNull();

      const cursor = database
        .prepare("SELECT value FROM settings WHERE key = 'plugins.cursor'")
        .get<{ value: string }>();
      expect(Number(cursor?.value)).toBeGreaterThanOrEqual(now - 5);
    } finally {
      database.close();
    }
  });
});
