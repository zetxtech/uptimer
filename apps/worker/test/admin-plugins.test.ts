import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/monitor/tcp', () => ({ runTcpCheck: vi.fn() }));

import type { Env } from '../src/env';
import { handleError } from '../src/middleware/errors';
import { adminRoutes } from '../src/routes/admin';
import { DatabaseSync, sqliteD1 } from './helpers/sqlite-d1';

function createApp() {
  const database = new DatabaseSync(':memory:');
  database.exec('CREATE TABLE monitors (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
  database.exec("INSERT INTO monitors (id, name) VALUES (1, 'App')");
  database.exec(readFileSync(new URL('../migrations/0054_plugins.sql', import.meta.url), 'utf8'));

  const env = { DB: sqliteD1(database), ADMIN_TOKEN: 'test-admin' } as Env;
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
      env,
    );

  return { database, request };
}

const validConfig = {
  settings: { api_token_secret_ref: 'CLOUDFLARE_API_TOKEN' },
  entries: [
    {
      id: 'rule-1',
      monitors: [1],
      after_minutes: 5,
      zone_id: 'zone123',
      record_name: 'app.example.com',
      record_type: 'A',
      failover_value: '192.0.2.10',
      restore_on_recovery: true,
    },
  ],
};

type PluginPayload = {
  plugins: Array<{
    id: string;
    enabled: boolean;
    default_enabled: boolean;
    hooks: string[];
    settings_fields: Array<{ key: string; type: string }>;
    entry_fields: Array<{ key: string; type: string; section?: string }>;
    secret_names: string[];
    config: Record<string, unknown>;
    last_error: string | null;
    jobs: Record<string, number>;
  }>;
};

describe('admin plugin routes', () => {
  it('lists registered plugins with their fields, secrets and job counters', async () => {
    const { database, request } = createApp();
    try {
      const response = await request('/api/v1/admin/plugins', 'GET');
      expect(response.status).toBe(200);
      const body = (await response.json()) as PluginPayload;
      expect(body.plugins).toHaveLength(1);
      const plugin = body.plugins[0]!;
      expect(plugin).toMatchObject({
        id: 'cloudflare-dns-failover',
        enabled: false,
        default_enabled: false,
        hooks: ['monitorDown', 'monitorUp', 'runScheduled', 'listOptions'],
        secret_names: ['ADMIN_TOKEN'],
        last_error: null,
        jobs: { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0, total: 0 },
      });
      expect(plugin.settings_fields.map((field) => field.key)).toEqual(['api_token_secret_ref']);
      expect(plugin.entry_fields.map((field) => field.key)).toEqual([
        'monitors',
        'after_minutes',
        'zone_id',
        'record_name',
        'record_type',
        'failover_value',
        'restore_on_recovery',
      ]);
      expect(plugin.entry_fields.find((field) => field.key === 'monitors')).toMatchObject({
        type: 'monitors',
      });
      expect(plugin.entry_fields.find((field) => field.key === 'zone_id')).toMatchObject({
        type: 'select',
        optionsFrom: 'zones',
      });
      expect(
        plugin.entry_fields.find((field) => field.key === 'restore_on_recovery'),
      ).toMatchObject({
        type: 'boolean',
        section: 'monitorUp',
      });
      expect(plugin.config).toEqual({
        settings: { api_token_secret_ref: 'CLOUDFLARE_API_TOKEN' },
        entries: [],
      });
    } finally {
      database.close();
    }
  });

  it('validates configuration against the plugin schema and stores it', async () => {
    const { database, request } = createApp();
    try {
      const invalid = await request('/api/v1/admin/plugins/cloudflare-dns-failover', 'PATCH', {
        enabled: true,
        config: {
          settings: { api_token_secret_ref: '' },
          entries: [
            { id: 'rule-1', monitors: [], zone_id: '', record_name: '', failover_value: '' },
          ],
        },
      });
      expect(invalid.status).toBe(400);
      const invalidBody = (await invalid.json()) as { error: { code: string; message: string } };
      expect(invalidBody.error.code).toBe('INVALID_ARGUMENT');
      expect(invalidBody.error.message).toContain('entries.0.monitors');
      const untouched = database
        .prepare("SELECT enabled FROM plugins WHERE id = 'cloudflare-dns-failover'")
        .get<{ enabled: number }>();
      expect(untouched?.enabled ?? 0).toBe(0);

      const valid = await request('/api/v1/admin/plugins/cloudflare-dns-failover', 'PATCH', {
        enabled: true,
        config: validConfig,
      });
      expect(valid.status).toBe(200);
      const body = (await valid.json()) as {
        plugin: {
          enabled: boolean;
          config: { settings: unknown; entries: Array<Record<string, unknown>> };
        };
      };
      expect(body.plugin.enabled).toBe(true);
      expect(body.plugin.config.settings).toMatchObject({
        api_token_secret_ref: 'CLOUDFLARE_API_TOKEN',
      });
      expect(body.plugin.config.entries[0]).toMatchObject({
        id: 'rule-1',
        monitors: [1],
        zone_id: 'zone123',
        failover_value: '192.0.2.10',
      });

      const row = database
        .prepare("SELECT enabled, config_json FROM plugins WHERE id = 'cloudflare-dns-failover'")
        .get<{ enabled: number; config_json: string }>();
      expect(row?.enabled).toBe(1);
      expect(JSON.parse(row?.config_json ?? '{}')).toMatchObject({
        settings: { api_token_secret_ref: 'CLOUDFLARE_API_TOKEN' },
        entries: [{ id: 'rule-1', monitors: [1] }],
      });
    } finally {
      database.close();
    }
  });

  it('cancels pending jobs when the plugin is disabled', async () => {
    const { database, request } = createApp();
    try {
      await request('/api/v1/admin/plugins/cloudflare-dns-failover', 'PATCH', {
        enabled: true,
        config: validConfig,
      });
      database.exec(`
        INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, status, attempts, created_at, updated_at)
        VALUES ('cloudflare-dns-failover', 'dns:zone123:app.example.com:A', 1, 999, 'pending', 0, 100, 100)
      `);

      const disabled = await request('/api/v1/admin/plugins/cloudflare-dns-failover', 'PATCH', {
        enabled: false,
      });
      expect(disabled.status).toBe(200);
      expect(((await disabled.json()) as { plugin: { enabled: boolean } }).plugin.enabled).toBe(
        false,
      );

      const job = database
        .prepare('SELECT status, last_error FROM plugin_jobs')
        .get<{ status: string; last_error: string | null }>();
      expect(job).toEqual({ status: 'cancelled', last_error: null });
    } finally {
      database.close();
    }
  });

  it('exposes recent jobs and cancels a single pending job', async () => {
    const { database, request } = createApp();
    try {
      database.exec(`
        INSERT INTO plugin_jobs (plugin_id, key, monitor_id, due_at, status, attempts, last_error, created_at, updated_at)
        VALUES ('cloudflare-dns-failover', 'k1', 1, 500, 'pending', 0, NULL, 100, 100),
               ('cloudflare-dns-failover', 'k0', NULL, 400, 'failed', 3, 'boom', 90, 95)
      `);

      const jobs = await request('/api/v1/admin/plugins/cloudflare-dns-failover/jobs', 'GET');
      expect(jobs.status).toBe(200);
      const body = (await jobs.json()) as {
        jobs: Array<{
          key: string;
          status: string;
          monitor_name: string | null;
          last_error: string | null;
        }>;
      };
      expect(body.jobs.map((job) => job.key)).toEqual(['k0', 'k1']);
      expect(body.jobs[1]).toMatchObject({ status: 'pending', monitor_name: 'App' });

      const pendingId = database
        .prepare("SELECT id FROM plugin_jobs WHERE key = 'k1'")
        .get<{ id: number }>()?.id;
      const cancel = await request(
        `/api/v1/admin/plugins/cloudflare-dns-failover/jobs/${pendingId}/cancel`,
        'POST',
      );
      expect(cancel.status).toBe(200);
      expect(
        database
          .prepare("SELECT status FROM plugin_jobs WHERE key = 'k1'")
          .get<{ status: string }>()?.status,
      ).toBe('cancelled');

      const again = await request(
        `/api/v1/admin/plugins/cloudflare-dns-failover/jobs/${pendingId}/cancel`,
        'POST',
      );
      expect(again.status).toBe(409);

      const missing = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/jobs/999/cancel',
        'POST',
      );
      expect(missing.status).toBe(404);

      const unknown = await request('/api/v1/admin/plugins/nope', 'PATCH', { enabled: true });
      expect(unknown.status).toBe(404);
    } finally {
      database.close();
    }
  });

  it('serves field options from the plugin hook and falls back cleanly', async () => {
    const { database, request } = createApp();
    try {
      // No token configured in this environment: the hook returns an empty list, not an error.
      const zones = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/options?key=zones',
        'GET',
      );
      expect(zones.status).toBe(200);
      expect(await zones.json()).toEqual({ options: [] });

      const unknownKey = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/options?key=nope',
        'GET',
      );
      expect(unknownKey.status).toBe(400);

      const missingKey = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/options',
        'GET',
      );
      expect(missingKey.status).toBe(400);
    } finally {
      database.close();
    }
  });
});
