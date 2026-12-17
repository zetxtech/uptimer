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
  database.exec(`
    CREATE TABLE monitors (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'http',
      target TEXT NOT NULL DEFAULT 'https://example.com',
      interval_sec INTEGER NOT NULL DEFAULT 60
    );
    CREATE TABLE monitor_state (
      monitor_id INTEGER PRIMARY KEY,
      status TEXT,
      last_checked_at INTEGER,
      last_changed_at INTEGER,
      last_error TEXT
    );
  `);
  database.exec("INSERT INTO monitors (id, name) VALUES (1, 'App'), (2, 'Second')");
  database.exec(
    "INSERT INTO monitor_state (monitor_id, status, last_checked_at, last_error) VALUES (1, 'down', 1000, 'HTTP 500')",
  );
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
  settings: {
    accounts: [{ id: 'acc-1', name: 'Production', token_secret: 'CLOUDFLARE_API_TOKEN' }],
  },
  entries: [
    {
      id: 'rule-1',
      monitors: [1],
      account_id: 'acc-1',
      after_minutes: 5,
      record_name: 'app.example.com',
      candidates: [{ id: 'cand-1', host: '192.0.2.10', port: 443, path: '/health' }],
      scheme: 'https',
      expect_status: '200',
      expect_regex: '',
      regex_mode: 'contains',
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
    monitor_actions: Array<{ key: string; label: string; form?: { fields: unknown[] } }>;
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
        hooks: [
          'monitorDown',
          'monitorUp',
          'runScheduled',
          'listOptions',
          'loadsMonitorAction',
          'runsMonitorAction',
        ],
        secret_names: ['ADMIN_TOKEN'],
        last_error: null,
        jobs: { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0, total: 0 },
      });
      expect(plugin.settings_fields.map((field) => field.key)).toEqual(['accounts']);
      expect(plugin.settings_fields.find((field) => field.key === 'accounts')).toMatchObject({
        type: 'rows',
      });
      expect(plugin.entry_fields.map((field) => field.key)).toEqual([
        'monitors',
        'account_id',
        'after_minutes',
        'record_name',
        'candidates',
        'scheme',
        'expect_status',
        'expect_regex',
        'regex_mode',
        'restore_on_recovery',
      ]);
      expect(plugin.entry_fields.find((field) => field.key === 'account_id')).toMatchObject({
        type: 'select',
        optionsFrom: 'accounts',
      });
      expect(plugin.entry_fields.find((field) => field.key === 'candidates')).toMatchObject({
        type: 'rows',
      });
      expect(plugin.monitor_actions.map((action) => action.key)).toEqual([
        'configure',
        'check',
        'log',
      ]);
      expect(plugin.monitor_actions[0]).toMatchObject({ label: 'Configure DNS failover' });
      expect(plugin.monitor_actions[0]?.form?.fields).toHaveLength(9);
      expect(plugin.monitor_actions[1]).toEqual({ key: 'check', label: 'Check DNS records' });
      expect(plugin.entry_fields.find((field) => field.key === 'monitors')).toMatchObject({
        type: 'monitors',
      });
      expect(plugin.entry_fields.find((field) => field.key === 'scheme')).toMatchObject({
        type: 'select',
        default: 'https',
      });
      expect(
        plugin.entry_fields.find((field) => field.key === 'restore_on_recovery'),
      ).toMatchObject({
        type: 'boolean',
        section: 'monitorUp',
      });
      // Nothing saved yet: no accounts are pre-filled, so the plugin waits for configuration.
      expect(plugin.config).toEqual({ settings: {}, entries: [] });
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
          settings: { accounts: [] },
          entries: [
            {
              id: 'rule-1',
              monitors: [],
              account_id: 'acc-1',
              record_name: '',
              candidates: [],
            },
          ],
        },
      });
      expect(invalid.status).toBe(400);
      const invalidBody = (await invalid.json()) as { error: { code: string; message: string } };
      expect(invalidBody.error.code).toBe('INVALID_ARGUMENT');
      expect(invalidBody.error.message).toContain('settings.accounts');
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
        accounts: [{ id: 'acc-1', name: 'Production', token_secret: 'CLOUDFLARE_API_TOKEN' }],
      });
      expect(body.plugin.config.entries[0]).toMatchObject({
        id: 'rule-1',
        monitors: [1],
        account_id: 'acc-1',
        record_name: 'app.example.com',
        scheme: 'https',
      });
      expect(
        (body.plugin.config.entries[0] as { candidates: Array<{ host: string }> }).candidates[0]
          ?.host,
      ).toBe('192.0.2.10');

      const row = database
        .prepare("SELECT enabled, config_json FROM plugins WHERE id = 'cloudflare-dns-failover'")
        .get<{ enabled: number; config_json: string }>();
      expect(row?.enabled).toBe(1);
      expect(JSON.parse(row?.config_json ?? '{}')).toMatchObject({
        settings: { accounts: [{ id: 'acc-1' }] },
        entries: [{ id: 'rule-1', monitors: [1], account_id: 'acc-1' }],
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

  it('serves field options over POST, with and without context', async () => {
    const { database, request } = createApp();
    try {
      await request('/api/v1/admin/plugins/cloudflare-dns-failover', 'PATCH', {
        enabled: true,
        config: validConfig,
      });

      const accounts = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/options',
        'POST',
        {
          key: 'accounts',
        },
      );
      expect(accounts.status).toBe(200);
      expect(await accounts.json()).toEqual({
        options: [{ value: 'acc-1', label: 'Production' }],
      });

      const unknownKey = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/options',
        'POST',
        { key: 'nope' },
      );
      expect(unknownKey.status).toBe(400);

      const missingKey = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/options',
        'POST',
        {},
      );
      expect(missingKey.status).toBe(400);
    } finally {
      database.close();
    }
  });

  it('publishes monitor menu actions for enabled plugins and runs them', async () => {
    const { database, request } = createApp();
    try {
      const disabled = await request('/api/v1/admin/plugins/monitor-actions', 'GET');
      expect(await disabled.json()).toEqual({ actions: [] });

      await request('/api/v1/admin/plugins/cloudflare-dns-failover', 'PATCH', {
        enabled: true,
        config: validConfig,
      });
      const listed = await request('/api/v1/admin/plugins/monitor-actions', 'GET');
      expect(listed.status).toBe(200);
      const actions = (await listed.json()) as {
        actions: Array<{
          plugin_id: string;
          key: string;
          label: string;
          plugin_locales?: Record<string, { name: string; actions?: Record<string, unknown> }>;
        }>;
      };
      expect(actions.actions.map((action) => action.key)).toEqual(['configure', 'check', 'log']);
      expect(actions.actions[0]).toMatchObject({
        plugin_id: 'cloudflare-dns-failover',
        key: 'configure',
        label: 'Configure DNS failover',
      });
      expect((actions.actions[0] as { form?: { submit_label?: string } }).form).toMatchObject({
        submit_label: 'Save rule',
      });
      expect(
        (
          actions.actions[0] as {
            plugin_locales?: Record<string, { actions?: Record<string, { submitLabel?: string }> }>;
          }
        ).plugin_locales?.['zh-CN']?.actions?.configure?.submitLabel,
      ).toBe('保存规则');
      expect(actions.actions[1]).toMatchObject({ key: 'check', label: 'Check DNS records' });
      expect(actions.actions[2]).toMatchObject({
        key: 'log',
        label: 'View switch history',
        panel: { columns: { at: 'Time', kind: 'Type', record: 'Record', detail: 'Details' } },
      });
      expect(actions.actions[0]?.plugin_locales?.['zh-CN']?.actions).toHaveProperty('configure');
      expect(actions.actions[1]?.plugin_locales?.['zh-CN']?.actions).toHaveProperty('check');
      expect(actions.actions[2]?.plugin_locales?.['zh-CN']?.actions).toHaveProperty('log');

      // No token is stored in this environment, so the action reports that instead of failing.
      const run = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/actions/check',
        'POST',
        { monitor_id: 1, locale: 'zh-CN' },
      );
      expect(run.status).toBe(200);
      expect(await run.json()).toEqual({
        ok: true,
        message: 'app.example.com：找不到账号或其令牌',
      });

      const unknownAction = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/actions/nope',
        'POST',
        { monitor_id: 1 },
      );
      expect(unknownAction.status).toBe(400);

      // "Configure DNS failover": the dialog reads the rule already covering the monitor ...
      const loaded = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/actions/configure/load',
        'POST',
        { monitor_id: 1 },
      );
      expect(loaded.status).toBe(200);
      expect(await loaded.json()).toEqual({
        values: {
          account_id: 'acc-1',
          after_minutes: 5,
          record_name: 'app.example.com',
          candidates: [{ id: 'cand-1', host: '192.0.2.10', port: 443, path: '/health' }],
          scheme: 'https',
          expect_status: '200',
          expect_regex: '',
          regex_mode: 'contains',
          restore_on_recovery: true,
        },
      });

      // ... and an uncovered monitor starts from the field defaults.
      const emptyLoad = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/actions/configure/load',
        'POST',
        { monitor_id: 2 },
      );
      expect(await emptyLoad.json()).toEqual({ values: {} });

      // Saving for a monitor without a rule creates one, through the plugin's own config store.
      const created = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/actions/configure',
        'POST',
        {
          monitor_id: 2,
          locale: 'zh-CN',
          values: {
            account_id: 'acc-1',
            after_minutes: 0,
            record_name: 'second.example.com',
            candidates: [
              { id: 'cand-a', host: 'standby.example.net', port: 8443, path: '/health' },
              { id: 'cand-b', host: '198.51.100.7', port: 443, path: '/health' },
            ],
            scheme: 'http',
            expect_status: '200,204',
            expect_regex: 'ok',
            regex_mode: 'contains',
            restore_on_recovery: false,
          },
        },
      );
      expect(created.status).toBe(200);
      expect(await created.json()).toEqual({
        ok: true,
        message: '已保存：持续故障 0 分钟后探测 2 个候选地址',
      });
      const afterCreate = JSON.parse(
        (database
          .prepare("SELECT config_json FROM plugins WHERE id = 'cloudflare-dns-failover'")
          .get<{ config_json: string | null }>()?.config_json ?? '{}') as string,
      ) as { settings: unknown; entries: Array<Record<string, unknown>> };
      expect(afterCreate.settings).toEqual(validConfig.settings);
      expect(afterCreate.entries).toHaveLength(2);
      const newRule = afterCreate.entries.find((entry) => JSON.stringify(entry.monitors) === '[2]');
      expect(newRule).toMatchObject({
        record_name: 'second.example.com',
        scheme: 'http',
        expect_status: '200,204',
        restore_on_recovery: false,
      });
      expect((newRule?.candidates as Array<{ host: string }>).map((item) => item.host)).toEqual([
        'standby.example.net',
        '198.51.100.7',
      ]);
      expect(typeof newRule?.id).toBe('string');

      // Saving for a monitor that already has a rule keeps that rule's id and updates it.
      const originalId = validConfig.entries[0]?.id;
      const updated = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/actions/configure',
        'POST',
        {
          monitor_id: 1,
          locale: 'en',
          values: {
            account_id: 'acc-1',
            after_minutes: 15,
            record_name: 'app.example.com',
            candidates: [{ id: 'cand-1', host: '192.0.2.99', port: 443, path: '/health' }],
            scheme: 'https',
            expect_status: '200',
            expect_regex: '',
            regex_mode: 'contains',
            restore_on_recovery: true,
          },
        },
      );
      expect(updated.status).toBe(200);
      expect(await updated.json()).toEqual({
        ok: true,
        message: 'Saved: probes 1 candidates after 15 minutes down',
      });
      const afterUpdate = JSON.parse(
        (database
          .prepare("SELECT config_json FROM plugins WHERE id = 'cloudflare-dns-failover'")
          .get<{ config_json: string | null }>()?.config_json ?? '{}') as string,
      ) as { entries: Array<Record<string, unknown>> };
      expect(afterUpdate.entries.map((entry) => entry.id).sort()).toEqual(
        [originalId, newRule?.id].sort(),
      );
      expect(afterUpdate.entries.find((entry) => entry.id === originalId)).toMatchObject({
        after_minutes: 15,
      });
      expect(
        (
          afterUpdate.entries.find((entry) => entry.id === originalId)?.candidates as Array<{
            host: string;
          }>
        )[0]?.host,
      ).toBe('192.0.2.99');

      // The dialog is still validated: required fields must arrive, and actions without a form
      // reject values.
      const invalid = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/actions/configure',
        'POST',
        { monitor_id: 1, values: { account_id: 'acc-1', record_name: 'app.example.com' } },
      );
      expect(invalid.status).toBe(400);
      const valuesForCheck = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/actions/check',
        'POST',
        { monitor_id: 1, values: { record_name: 'nope' } },
      );
      expect(valuesForCheck.status).toBe(400);

      const logPanel = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/actions/log/load',
        'POST',
        { monitor_id: 1, locale: 'zh-CN' },
      );
      expect(logPanel.status).toBe(200);
      expect(await logPanel.json()).toEqual({
        panel: { columns: ['at', 'kind', 'record', 'detail'], rows: [] },
      });

      const loadUnknown = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/actions/nope/load',
        'POST',
        { monitor_id: 1 },
      );
      expect(loadUnknown.status).toBe(400);
      const loadCheck = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/actions/check/load',
        'POST',
        { monitor_id: 1 },
      );
      expect(loadCheck.status).toBe(400);
      const loadMissingMonitor = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/actions/configure/load',
        'POST',
        { monitor_id: 999 },
      );
      expect(loadMissingMonitor.status).toBe(404);

      const unknownMonitor = await request(
        '/api/v1/admin/plugins/cloudflare-dns-failover/actions/check',
        'POST',
        { monitor_id: 999 },
      );
      expect(unknownMonitor.status).toBe(404);
    } finally {
      database.close();
    }
  });
});
