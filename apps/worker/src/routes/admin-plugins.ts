import { Hono } from 'hono';
import { z } from 'zod';

import type { Env } from '../env';
import { AppError } from '../middleware/errors';
import { pluginHookNames, type PluginDefinition } from '../plugins/api';
import { buildPluginConfigSchema, emptyPluginConfig, parsePluginConfig } from '../plugins/config';
import type { PluginMonitorState, PluginMonitorSummary } from '../plugins/api';
import {
  listPluginFieldOptions,
  loadPluginMonitorActionValues,
  runPluginMonitorAction,
} from '../plugins/runner';
import { findPluginDefinition, listPluginDefinitions } from '../plugins/registry';

export const adminPluginRoutes = new Hono<{ Bindings: Env }>();

type PluginRow = {
  id: string;
  enabled: number;
  config_json: string | null;
  updated_at: number;
  last_run_at: number | null;
  last_error: string | null;
};

type JobCountRow = {
  plugin_id: string;
  status: string;
  count: number;
};

const patchPluginSchema = z.object({
  enabled: z.boolean().optional(),
  config: z.unknown().optional(),
});

const JOB_STATUSES = ['pending', 'running', 'done', 'failed', 'cancelled'] as const;

type JobCounts = {
  pending: number;
  running: number;
  done: number;
  failed: number;
  cancelled: number;
  total: number;
};

function emptyJobCounts(): JobCounts {
  return { pending: 0, running: 0, done: 0, failed: 0, cancelled: 0, total: 0 };
}

/** The stored configuration, or the field defaults when nothing was saved (or it is broken). */
function parseStoredConfig(plugin: PluginDefinition, row: PluginRow | undefined): unknown {
  const parsed = parsePluginConfig(plugin, row?.config_json ?? null);
  return parsed.ok ? parsed.config : emptyPluginConfig(plugin.settingsFields);
}

/** Worker secret names (string-valued bindings) an operator can reference from a `secret` field. */
function listSecretNames(env: Env): string[] {
  const bindings = env as unknown as Record<string, unknown>;
  return Object.keys(bindings)
    .filter((key) => typeof bindings[key] === 'string')
    .sort();
}

function pluginPayload(
  plugin: PluginDefinition,
  row: PluginRow | undefined,
  counts: JobCounts | undefined,
  secretNames: string[],
): Record<string, unknown> {
  return {
    id: plugin.id,
    name: plugin.name,
    description: plugin.description,
    ...(plugin.locales === undefined ? {} : { locales: plugin.locales }),
    ...(plugin.version === undefined ? {} : { version: plugin.version }),
    default_enabled: plugin.defaultEnabled === true,
    enabled: (row?.enabled ?? 0) === 1,
    hooks: pluginHookNames(plugin),
    entry_editing: plugin.entryEditing ?? 'form',
    settings_fields: plugin.settingsFields ?? [],
    entry_fields: plugin.entryFields ?? [],
    monitor_actions: plugin.monitorActions ?? [],
    secret_names: secretNames,
    config: parseStoredConfig(plugin, row),
    last_run_at: row?.last_run_at ?? null,
    last_error: row?.last_error ?? null,
    jobs: counts ?? emptyJobCounts(),
  };
}

async function loadPluginRows(db: D1Database, ids: string[]): Promise<Map<string, PluginRow>> {
  const byId = new Map<string, PluginRow>();
  if (ids.length === 0) return byId;
  const placeholders = ids.map((_id, index) => `?${index + 1}`).join(', ');
  const { results } = await db
    .prepare(
      `SELECT id, enabled, config_json, updated_at, last_run_at, last_error
       FROM plugins WHERE id IN (${placeholders})`,
    )
    .bind(...ids)
    .all<PluginRow>();
  for (const row of results ?? []) byId.set(row.id, row);
  return byId;
}

async function loadJobCounts(db: D1Database, ids: string[]): Promise<Map<string, JobCounts>> {
  const byId = new Map<string, JobCounts>();
  if (ids.length === 0) return byId;
  const placeholders = ids.map((_id, index) => `?${index + 1}`).join(', ');
  const { results } = await db
    .prepare(
      `SELECT plugin_id, status, COUNT(*) AS count
       FROM plugin_jobs WHERE plugin_id IN (${placeholders})
       GROUP BY plugin_id, status`,
    )
    .bind(...ids)
    .all<JobCountRow>();
  for (const row of results ?? []) {
    const counts = byId.get(row.plugin_id) ?? emptyJobCounts();
    if ((JOB_STATUSES as readonly string[]).includes(row.status)) {
      const status = row.status as (typeof JOB_STATUSES)[number];
      counts[status] += row.count;
      counts.total += row.count;
    }
    byId.set(row.plugin_id, counts);
  }
  return byId;
}

function requirePlugin(id: string): PluginDefinition {
  const plugin = findPluginDefinition(id);
  if (!plugin) throw new AppError(404, 'NOT_FOUND', `Unknown plugin: ${id}`);
  return plugin;
}

adminPluginRoutes.get('/', async (c) => {
  const registry = listPluginDefinitions();
  const ids = registry.map((plugin) => plugin.id);
  const secretNames = listSecretNames(c.env);
  const [rows, counts] = await Promise.all([
    loadPluginRows(c.env.DB, ids),
    loadJobCounts(c.env.DB, ids),
  ]);
  return c.json({
    plugins: registry.map((plugin) =>
      pluginPayload(plugin, rows.get(plugin.id), counts.get(plugin.id), secretNames),
    ),
  });
});

adminPluginRoutes.patch('/:id', async (c) => {
  const plugin = requirePlugin(c.req.param('id'));
  const body = patchPluginSchema.parse(await c.req.json().catch(() => ({})));
  let storedConfigJson: string | undefined;
  if (body.config !== undefined) {
    const parsed = buildPluginConfigSchema(plugin.settingsFields, plugin.entryFields).safeParse(
      body.config,
    );
    if (!parsed.success) {
      const detail = parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ');
      throw new AppError(400, 'INVALID_ARGUMENT', detail);
    }
    // Store the validated, normalised value so the form always reads back what the runner uses.
    storedConfigJson = JSON.stringify(parsed.data);
  }

  const now = Math.floor(Date.now() / 1000);
  const existing = (await loadPluginRows(c.env.DB, [plugin.id])).get(plugin.id);
  const nextEnabled =
    body.enabled ?? (existing ? existing.enabled === 1 : plugin.defaultEnabled === true);
  const defaults = emptyPluginConfig(plugin.settingsFields);
  const hasConfig = plugin.settingsFields !== undefined || plugin.entryFields !== undefined;
  const nextConfigJson =
    storedConfigJson ?? existing?.config_json ?? (hasConfig ? JSON.stringify(defaults) : null);

  await c.env.DB.prepare(
    `INSERT INTO plugins (id, enabled, config_json, updated_at)
     VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(id) DO UPDATE SET
       enabled = excluded.enabled,
       config_json = excluded.config_json,
       updated_at = excluded.updated_at`,
  )
    .bind(plugin.id, nextEnabled ? 1 : 0, nextConfigJson, now)
    .run();

  if (!nextEnabled) {
    // Disabling a plugin must not leave actions armed: a DNS switch scheduled before the toggle
    // should not fire minutes later.
    await c.env.DB.prepare(
      `UPDATE plugin_jobs SET status = 'cancelled', updated_at = ?2
       WHERE plugin_id = ?1 AND status = 'pending'`,
    )
      .bind(plugin.id, now)
      .run();
  }

  const [rows, counts] = await Promise.all([
    loadPluginRows(c.env.DB, [plugin.id]),
    loadJobCounts(c.env.DB, [plugin.id]),
  ]);
  return c.json({
    plugin: pluginPayload(
      plugin,
      rows.get(plugin.id),
      counts.get(plugin.id),
      listSecretNames(c.env),
    ),
  });
});

adminPluginRoutes.get('/monitor-actions', async (c) => {
  const registry = listPluginDefinitions();
  const rows = await loadPluginRows(
    c.env.DB,
    registry.map((plugin) => plugin.id),
  );
  const actions = registry
    .filter(
      (plugin) =>
        (rows.get(plugin.id)?.enabled ?? 0) === 1 && (plugin.monitorActions ?? []).length > 0,
    )
    .flatMap((plugin) =>
      (plugin.monitorActions ?? []).map((action) => ({
        plugin_id: plugin.id,
        plugin_name: plugin.name,
        ...(plugin.locales === undefined
          ? {}
          : {
              plugin_locales: Object.fromEntries(
                Object.entries(plugin.locales).map(([locale, text]) => [
                  locale,
                  {
                    name: text.name,
                    ...(text.fields === undefined ? {} : { fields: text.fields }),
                    ...(text.actions === undefined ? {} : { actions: text.actions }),
                  },
                ]),
              ),
            }),
        key: action.key,
        label: action.label,
        ...(action.confirm === undefined ? {} : { confirm: action.confirm }),
        ...(action.form === undefined
          ? {}
          : {
              form: {
                fields: action.form.fields,
                ...(action.form.submitLabel === undefined
                  ? {}
                  : { submit_label: action.form.submitLabel }),
              },
            }),
        ...(action.panel === undefined ? {} : { panel: action.panel }),
      })),
    );
  return c.json({ actions });
});

const pluginOptionsSchema = z.object({
  key: z.string().min(1),
  context: z.record(z.string(), z.unknown()).optional(),
});

adminPluginRoutes.post('/:id/options', async (c) => {
  const plugin = requirePlugin(c.req.param('id'));
  const body = pluginOptionsSchema.parse(await c.req.json().catch(() => ({})));
  const row = (await loadPluginRows(c.env.DB, [plugin.id])).get(plugin.id);
  const parsed = parsePluginConfig(plugin, row?.config_json ?? null);
  if (!parsed.ok) throw new AppError(400, 'INVALID_ARGUMENT', parsed.error);
  const result = await listPluginFieldOptions(
    c.env,
    plugin,
    body.key,
    parsed.config,
    Math.floor(Date.now() / 1000),
    body.context,
  );
  if (!result.ok) throw new AppError(400, 'INVALID_ARGUMENT', result.error);
  return c.json({ options: result.options });
});

const pluginActionSchema = z.object({
  monitor_id: z.coerce.number().int().positive(),
  locale: z.enum(['en', 'zh-CN', 'zh-TW', 'ja', 'es']).optional(),
  values: z.record(z.string(), z.unknown()).optional(),
});

type MonitorActionRow = {
  id: number;
  name: string;
  type: string;
  target: string;
  interval_sec: number;
};

type MonitorStateRow = {
  status: string | null;
  last_checked_at: number | null;
  last_changed_at: number | null;
  last_error: string | null;
};

async function loadActionTarget(
  db: D1Database,
  monitorId: number,
): Promise<{
  monitor: PluginMonitorSummary;
  state: PluginMonitorState | null;
}> {
  const row = await db
    .prepare('SELECT id, name, type, target, interval_sec FROM monitors WHERE id = ?1')
    .bind(monitorId)
    .first<MonitorActionRow>();
  if (!row) throw new AppError(404, 'NOT_FOUND', 'Monitor not found');
  const stateRow = await db
    .prepare(
      `SELECT status, last_checked_at, last_changed_at, last_error
       FROM monitor_state WHERE monitor_id = ?1`,
    )
    .bind(monitorId)
    .first<MonitorStateRow>();
  return {
    monitor: {
      id: row.id,
      name: row.name,
      type: row.type,
      target: row.target,
      intervalSec: row.interval_sec,
    },
    state:
      stateRow === null
        ? null
        : {
            status: stateRow.status,
            lastCheckedAt: stateRow.last_checked_at,
            lastChangedAt: stateRow.last_changed_at,
            lastError: stateRow.last_error,
          },
  };
}

/** Current values for an action's dialog, so the operator edits what is already configured. */
adminPluginRoutes.post('/:id/actions/:actionKey/load', async (c) => {
  const plugin = requirePlugin(c.req.param('id'));
  const body = pluginActionSchema.parse(await c.req.json().catch(() => ({})));
  const target = await loadActionTarget(c.env.DB, body.monitor_id);

  const row = (await loadPluginRows(c.env.DB, [plugin.id])).get(plugin.id);
  const parsed = parsePluginConfig(plugin, row?.config_json ?? null);
  if (!parsed.ok) throw new AppError(400, 'INVALID_ARGUMENT', parsed.error);

  const result = await loadPluginMonitorActionValues(
    c.env,
    plugin,
    c.req.param('actionKey'),
    target.monitor,
    target.state,
    parsed.config,
    Math.floor(Date.now() / 1000),
    body.locale,
  );
  if (!result.ok) throw new AppError(400, 'INVALID_ARGUMENT', result.error);
  if (result.panel !== undefined) return c.json({ panel: result.panel });
  return c.json({ values: result.values ?? {} });
});

adminPluginRoutes.post('/:id/actions/:actionKey', async (c) => {
  const plugin = requirePlugin(c.req.param('id'));
  const body = pluginActionSchema.parse(await c.req.json().catch(() => ({})));
  const target = await loadActionTarget(c.env.DB, body.monitor_id);

  const row = (await loadPluginRows(c.env.DB, [plugin.id])).get(plugin.id);
  const parsed = parsePluginConfig(plugin, row?.config_json ?? null);
  if (!parsed.ok) throw new AppError(400, 'INVALID_ARGUMENT', parsed.error);

  const result = await runPluginMonitorAction(
    c.env,
    plugin,
    c.req.param('actionKey'),
    target.monitor,
    target.state,
    parsed.config,
    Math.floor(Date.now() / 1000),
    body.locale,
    body.values,
  );
  if (!result.ok) throw new AppError(400, 'ACTION_FAILED', result.error);
  return c.json(
    result.message === undefined ? { ok: true } : { ok: true, message: result.message },
  );
});

adminPluginRoutes.get('/:id/jobs', async (c) => {
  const plugin = requirePlugin(c.req.param('id'));
  const limitParam = Number.parseInt(c.req.query('limit') ?? '20', 10);
  const limit = Number.isFinite(limitParam) ? Math.min(Math.max(limitParam, 1), 100) : 20;
  const { results } = await c.env.DB.prepare(
    `SELECT j.id, j.key, j.monitor_id, j.due_at, j.status, j.attempts, j.last_error,
            j.created_at, j.updated_at, m.name AS monitor_name
     FROM plugin_jobs j
     LEFT JOIN monitors m ON m.id = j.monitor_id
     WHERE j.plugin_id = ?1
     ORDER BY j.id DESC LIMIT ?2`,
  )
    .bind(plugin.id, limit)
    .all<{
      id: number;
      key: string;
      monitor_id: number | null;
      due_at: number;
      status: string;
      attempts: number;
      last_error: string | null;
      created_at: number;
      updated_at: number;
      monitor_name: string | null;
    }>();
  return c.json({ jobs: results ?? [] });
});

adminPluginRoutes.post('/:id/jobs/:jobId/cancel', async (c) => {
  const plugin = requirePlugin(c.req.param('id'));
  const jobId = Number.parseInt(c.req.param('jobId'), 10);
  if (!Number.isFinite(jobId)) {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid job id');
  }
  const now = Math.floor(Date.now() / 1000);
  const result = await c.env.DB.prepare(
    `UPDATE plugin_jobs SET status = 'cancelled', updated_at = ?3
     WHERE id = ?1 AND plugin_id = ?2 AND status = 'pending'`,
  )
    .bind(jobId, plugin.id, now)
    .run();
  if ((result.meta?.changes ?? 0) === 0) {
    const existing = await c.env.DB.prepare(
      'SELECT id FROM plugin_jobs WHERE id = ?1 AND plugin_id = ?2',
    )
      .bind(jobId, plugin.id)
      .first<{ id: number }>();
    if (!existing) throw new AppError(404, 'NOT_FOUND', 'Job not found');
    throw new AppError(409, 'CONFLICT', 'Only pending jobs can be cancelled');
  }
  return c.json({ ok: true, id: jobId });
});
