/**
 * Plugin runner: turns monitor events into plugin hooks and executes deferred plugin jobs.
 *
 * The pass runs inside the minute scheduler tick, so it is single-flight (the tick lease) and
 * awaited — a pass either finishes its work or the next tick retries it. Costs are bounded by a
 * per-pass budget; hooks and jobs have their own per-plugin timeout. Plugin failures are recorded
 * on the plugin row and never break the scheduler or other plugins.
 */
import type { Env } from '../env';
import { buildActionFormSchema } from './config';
import {
  type PluginActionInput,
  type PluginMonitorLoaderInput,
  type PluginActionOutcome,
  type PluginConfigFieldOption,
  type PluginContext,
  type PluginDefinition,
  type PluginEvent,
  type PluginJobRun,
  type PluginMonitorState,
  type PluginMonitorSummary,
} from './api';
import { emptyPluginConfig, parsePluginConfig, type PluginConfigState } from './config';
import { listPluginDefinitions } from './registry';

export const PLUGIN_CURSOR_SETTING_KEY = 'plugins.cursor';

const PASS_BUDGET_MS = 15_000;
const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
const MAX_DELTA_EVENTS = 200;
const MAX_JOBS_PER_PASS = 50;
const JOB_MAX_ATTEMPTS = 3;
const JOB_RETRY_BACKOFF_SEC = 60;
const STALE_RUNNING_SEC = 900;
const JOB_RETENTION_SEC = 30 * 86_400;

type PluginRow = {
  id: string;
  enabled: number;
  config_json: string | null;
  last_run_at: number | null;
  last_error: string | null;
};

type DeltaRow = {
  outage_id: number;
  monitor_id: number;
  started_at: number;
  ended_at: number | null;
  initial_error: string | null;
  last_error: string | null;
  monitor_name: string;
  monitor_type: string;
  monitor_target: string;
  interval_sec: number;
  incident_id: number | null;
  incident_title: string | null;
  incident_status: string | null;
  incident_impact: string | null;
  incident_started_at: number | null;
};

type StateRow = {
  monitor_id: number;
  status: string | null;
  last_checked_at: number | null;
  last_changed_at: number | null;
  last_error: string | null;
};

type JobRow = {
  id: number;
  plugin_id: string;
  key: string;
  monitor_id: number | null;
  due_at: number;
  payload_json: string | null;
  attempts: number;
};

const DELTA_SELECT = `
  SELECT o.id AS outage_id, o.monitor_id, o.started_at, o.ended_at,
         o.initial_error, o.last_error,
         m.name AS monitor_name, m.type AS monitor_type, m.target AS monitor_target,
         m.interval_sec,
         i.id AS incident_id, i.title AS incident_title, i.status AS incident_status,
         i.impact AS incident_impact, i.started_at AS incident_started_at
  FROM outages o
  INNER JOIN monitors m ON m.id = o.monitor_id
  LEFT JOIN incidents i ON i.outage_id = o.id
`;

async function withTimeout<T>(
  label: string,
  timeoutMs: number,
  work: () => Promise<T> | T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function ensurePluginRows(
  db: D1Database,
  registry: PluginDefinition[],
  existingRows: PluginRow[],
  now: number,
): Promise<PluginRow[]> {
  const existing = new Set(existingRows.map((row) => row.id));
  const missing = registry.filter((plugin) => !existing.has(plugin.id));
  if (missing.length === 0) return existingRows;
  for (const plugin of missing) {
    const hasConfig = plugin.settingsFields !== undefined || plugin.entryFields !== undefined;
    await db
      .prepare(
        `INSERT OR IGNORE INTO plugins (id, enabled, config_json, updated_at)
         VALUES (?1, ?2, ?3, ?4)`,
      )
      .bind(
        plugin.id,
        plugin.defaultEnabled === true ? 1 : 0,
        hasConfig ? JSON.stringify(emptyPluginConfig(plugin.settingsFields)) : null,
        now,
      )
      .run();
  }
  return loadPluginRows(
    db,
    registry.map((plugin) => plugin.id),
  );
}

async function loadPluginRows(db: D1Database, ids: string[]): Promise<PluginRow[]> {
  if (ids.length === 0) return [];
  const placeholders = ids.map((_id, index) => `?${index + 1}`).join(', ');
  const { results } = await db
    .prepare(
      `SELECT id, enabled, config_json, last_run_at, last_error
       FROM plugins WHERE id IN (${placeholders})`,
    )
    .bind(...ids)
    .all<PluginRow>();
  return results ?? [];
}

async function readCursor(db: D1Database): Promise<number | null> {
  const row = await db
    .prepare('SELECT value FROM settings WHERE key = ?1')
    .bind(PLUGIN_CURSOR_SETTING_KEY)
    .first<{ value: string }>();
  if (!row) return null;
  const parsed = Number.parseInt(row.value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

/** Advances the cursor monotonically; returns true when this pass won the update. */
async function advanceCursor(db: D1Database, cutoff: number): Promise<boolean> {
  const result = await db
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value
       WHERE CAST(settings.value AS INTEGER) < CAST(excluded.value AS INTEGER)`,
    )
    .bind(PLUGIN_CURSOR_SETTING_KEY, String(cutoff))
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

async function loadStates(
  db: D1Database,
  monitorIds: number[],
): Promise<Map<number, PluginMonitorState>> {
  const byMonitor = new Map<number, PluginMonitorState>();
  const unique = [...new Set(monitorIds)];
  if (unique.length === 0) return byMonitor;
  const placeholders = unique.map((_id, index) => `?${index + 1}`).join(', ');
  const { results } = await db
    .prepare(
      `SELECT monitor_id, status, last_checked_at, last_changed_at, last_error
       FROM monitor_state WHERE monitor_id IN (${placeholders})`,
    )
    .bind(...unique)
    .all<StateRow>();
  for (const row of results ?? []) {
    byMonitor.set(row.monitor_id, {
      status: row.status,
      lastCheckedAt: row.last_checked_at,
      lastChangedAt: row.last_changed_at,
      lastError: row.last_error,
    });
  }
  return byMonitor;
}

function toPluginEvent(
  row: DeltaRow,
  state: PluginMonitorState | undefined,
  now: number,
): PluginEvent {
  return {
    now,
    monitor: {
      id: row.monitor_id,
      name: row.monitor_name,
      type: row.monitor_type,
      target: row.monitor_target,
      intervalSec: row.interval_sec,
    },
    state: state ?? {
      status: null,
      lastCheckedAt: null,
      lastChangedAt: null,
      lastError: null,
    },
    outage: {
      id: row.outage_id,
      startedAt: row.started_at,
      endedAt: row.ended_at,
      initialError: row.initial_error,
      lastError: row.last_error,
    },
    incident:
      row.incident_id === null
        ? null
        : {
            id: row.incident_id,
            title: row.incident_title ?? '',
            status: row.incident_status ?? '',
            impact: row.incident_impact ?? '',
            startedAt: row.incident_started_at ?? row.started_at,
          },
    durationSec: row.ended_at === null ? 0 : Math.max(0, row.ended_at - row.started_at),
  };
}

function parseConfig(
  plugin: PluginDefinition,
  row: PluginRow,
): { ok: true; config: PluginConfigState } | { ok: false; error: string } {
  return parsePluginConfig(plugin, row.config_json);
}

function buildContext<Settings, Entry>(
  env: Env,
  plugin: PluginDefinition<Settings, Entry>,
  config: PluginConfigState,
  now: number,
): PluginContext<Settings, Entry> {
  return {
    env,
    now,
    settings: config.settings as Settings,
    entries: config.entries as Array<Entry & { id: string }>,
    log: (message, data) => {
      if (data === undefined) console.log(`plugin ${plugin.id}: ${message}`);
      else console.log(`plugin ${plugin.id}: ${message}`, data);
    },
    setEntries: async (entries) => {
      // Keep settings untouched and refresh the in-memory copy so later reads in this run see it.
      const next = JSON.stringify({ settings: config.settings, entries });
      await env.DB.prepare('UPDATE plugins SET config_json = ?1, updated_at = ?2 WHERE id = ?3')
        .bind(next, now, plugin.id)
        .run();
      config.entries = entries as PluginConfigState['entries'];
    },
    kv: {
      get: async (key) => {
        const row = await env.DB.prepare(
          'SELECT value_json FROM plugin_kv WHERE plugin_id = ?1 AND key = ?2',
        )
          .bind(plugin.id, key)
          .first<{ value_json: string | null }>();
        if (!row || row.value_json === null) return null;
        try {
          return JSON.parse(row.value_json);
        } catch {
          return null;
        }
      },
      set: async (key, value) => {
        await env.DB.prepare(
          `INSERT INTO plugin_kv (plugin_id, key, value_json, updated_at)
           VALUES (?1, ?2, ?3, ?4)
           ON CONFLICT(plugin_id, key) DO UPDATE SET
             value_json = excluded.value_json,
             updated_at = excluded.updated_at`,
        )
          .bind(plugin.id, key, JSON.stringify(value ?? null), now)
          .run();
      },
      del: async (key) => {
        await env.DB.prepare('DELETE FROM plugin_kv WHERE plugin_id = ?1 AND key = ?2')
          .bind(plugin.id, key)
          .run();
      },
    },
    schedule: async ({ key, afterSec, monitorId, payload }) => {
      await env.DB.prepare(
        `INSERT INTO plugin_jobs
           (plugin_id, key, monitor_id, due_at, payload_json, status, attempts, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, 'pending', 0, ?6, ?6)
         ON CONFLICT(plugin_id, key) WHERE status = 'pending'
         DO UPDATE SET
           monitor_id = excluded.monitor_id,
           due_at = excluded.due_at,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      )
        .bind(
          plugin.id,
          key,
          monitorId ?? null,
          now + Math.max(0, Math.floor(afterSec)),
          payload === undefined ? null : JSON.stringify(payload),
          now,
        )
        .run();
    },
    cancel: async (key) => {
      await env.DB.prepare(
        `UPDATE plugin_jobs SET status = 'cancelled', updated_at = ?3
         WHERE plugin_id = ?1 AND key = ?2 AND status = 'pending'`,
      )
        .bind(plugin.id, key, now)
        .run();
    },
  };
}

async function recordPluginRun(
  db: D1Database,
  pluginId: string,
  now: number,
  error: string | null,
): Promise<void> {
  await db
    .prepare('UPDATE plugins SET last_run_at = ?2, last_error = ?3 WHERE id = ?1')
    .bind(pluginId, now, error)
    .run();
}

function normalizeFieldOptions(input: PluginConfigFieldOption[]): PluginConfigFieldOption[] {
  const seen = new Set<string>();
  const options: PluginConfigFieldOption[] = [];
  for (const item of input) {
    if (!item || typeof item.value !== 'string' || typeof item.label !== 'string') continue;
    const value = item.value.trim();
    if (value === '' || seen.has(value)) continue;
    seen.add(value);
    options.push({ value, label: item.label });
    if (options.length >= 200) break;
  }
  return options;
}

/**
 * Runs a plugin's `listOptions` hook for a field that declared `optionsFrom`.
 *
 * Failures are returned, not thrown: the admin UI falls back to free text and shows the reason, so
 * an unconfigured plugin (for example a missing token) never breaks the form.
 */
export async function listPluginFieldOptions(
  env: Env,
  plugin: PluginDefinition,
  key: string,
  config: PluginConfigState,
  now: number,
  context?: Record<string, unknown>,
): Promise<{ ok: true; options: PluginConfigFieldOption[] } | { ok: false; error: string }> {
  if (!plugin.listOptions) {
    return { ok: false, error: 'plugin does not provide dynamic options' };
  }
  const fields = [
    ...(plugin.settingsFields ?? []),
    ...(plugin.entryFields ?? []),
    ...(plugin.entryFields ?? []).flatMap((field) => field.rowFields ?? []),
  ];
  if (!fields.some((field) => field.optionsFrom === key)) {
    return { ok: false, error: `unknown options key: ${key}` };
  }
  const ctx = buildContext(env, plugin, config, now);
  try {
    const listed = await withTimeout(
      `${plugin.id}.listOptions`,
      plugin.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
      () => plugin.listOptions?.(ctx, context === undefined ? { key } : { key, context }),
    );
    return { ok: true, options: normalizeFieldOptions(listed ?? []) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Current values for an action's dialog. Actions without a form never reach this path; a plugin
 * that declares a form but no loader starts from `{}` (the UI applies the field defaults).
 */
export async function loadPluginMonitorActionValues(
  env: Env,
  plugin: PluginDefinition,
  actionKey: string,
  monitor: PluginMonitorSummary,
  state: PluginMonitorState | null,
  config: PluginConfigState,
  now: number,
  locale?: PluginMonitorLoaderInput['locale'],
): Promise<
  | { ok: true; values?: Record<string, unknown>; panel?: { rows: unknown[]; columns?: string[] } }
  | { ok: false; error: string }
> {
  const action = (plugin.monitorActions ?? []).find((item) => item.key === actionKey);
  if (!action) return { ok: false, error: `unknown action: ${actionKey}` };
  if (!action.form && !action.panel) {
    return { ok: false, error: `action has no form or panel: ${actionKey}` };
  }
  if (!plugin.loadsMonitorAction) {
    return action.panel ? { ok: true, panel: { rows: [] } } : { ok: true, values: {} };
  }
  const ctx = buildContext(env, plugin, config, now);
  try {
    const loaded = await withTimeout(
      `${plugin.id}.loadsMonitorAction`,
      plugin.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
      () =>
        plugin.loadsMonitorAction?.(ctx, {
          key: actionKey,
          monitor,
          state,
          ...(locale === undefined ? {} : { locale }),
        }),
    );
    if (action.panel) {
      return { ok: true, panel: loaded && 'panel' in loaded ? loaded.panel : { rows: [] } };
    }
    return { ok: true, values: loaded && 'values' in loaded ? (loaded.values ?? {}) : {} };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Runs one of a plugin's monitor menu actions (the "…" menu on a dashboard row).
 *
 * Like the other hook entry points this never throws: the route turns a failure into a 400/500 and
 * the UI shows the reason, so a broken plugin cannot take the monitor list down.
 */
export async function runPluginMonitorAction(
  env: Env,
  plugin: PluginDefinition,
  actionKey: string,
  monitor: PluginMonitorSummary,
  state: PluginMonitorState | null,
  config: PluginConfigState,
  now: number,
  locale?: PluginActionInput['locale'],
  values?: unknown,
): Promise<{ ok: true; message?: string } | { ok: false; error: string }> {
  if (!plugin.runsMonitorAction) {
    return { ok: false, error: 'plugin does not provide monitor actions' };
  }
  const action = (plugin.monitorActions ?? []).find((item) => item.key === actionKey);
  if (!action) {
    return { ok: false, error: `unknown action: ${actionKey}` };
  }
  // Values are only accepted for actions that declare a form, and must match its field schema —
  // the dialog is still operator input, so it is validated like any other configuration.
  if (values !== undefined && !action.form) {
    return { ok: false, error: `action takes no values: ${actionKey}` };
  }
  if (action.panel && values !== undefined) {
    return { ok: false, error: `action takes no values: ${actionKey}` };
  }
  let parsedValues: Record<string, unknown> | undefined;
  if (values !== undefined && action.form) {
    const parsed = buildActionFormSchema(action.form.fields).safeParse(values);
    if (!parsed.success) {
      return {
        ok: false,
        error: `${plugin.id}.${actionKey}: ${parsed.error.issues
          .map((issue) => `${issue.path.join('.') || '(value)'} ${issue.message}`)
          .join('; ')}`,
      };
    }
    parsedValues = parsed.data as Record<string, unknown>;
  }
  const ctx = buildContext(env, plugin, config, now);
  try {
    const outcome: PluginActionOutcome = await withTimeout(
      `${plugin.id}.runsMonitorAction`,
      plugin.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
      () =>
        plugin.runsMonitorAction?.(ctx, {
          key: actionKey,
          monitor,
          state,
          ...(locale === undefined ? {} : { locale }),
          ...(parsedValues === undefined ? {} : { values: parsedValues }),
        }),
    );
    // A panel is only meaningful from loadsMonitorAction; a run that returns one is treated as
    // having nothing to say.
    const message =
      outcome && 'message' in outcome && typeof outcome.message === 'string'
        ? outcome.message
        : undefined;
    return message === undefined ? { ok: true } : { ok: true, message };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function runPluginPass(
  env: Env,
  now: number,
  registryOverride?: PluginDefinition[],
): Promise<void> {
  const registry = registryOverride ?? listPluginDefinitions();
  if (registry.length === 0) return;

  const startedAt = performance.now();
  const registryIds = registry.map((plugin) => plugin.id);
  const rows = await ensurePluginRows(
    env.DB,
    registry,
    await loadPluginRows(env.DB, registryIds),
    now,
  );

  // A runner can die between claiming a job and finishing it; hand those back.
  await env.DB.prepare(
    `UPDATE plugin_jobs SET status = 'pending', updated_at = ?2
     WHERE status = 'running' AND updated_at < ?1`,
  )
    .bind(now - STALE_RUNNING_SEC, now)
    .run();

  const rowById = new Map(rows.map((row) => [row.id, row]));
  const enabled = registry.filter((plugin) => (rowById.get(plugin.id)?.enabled ?? 0) === 1);

  const cursor = await readCursor(env.DB);
  const cutoff = now;

  if (cursor !== null && enabled.length > 0) {
    const { results: opened } = await env.DB.prepare(
      `${DELTA_SELECT} WHERE o.started_at > ?1 AND o.started_at <= ?2 ORDER BY o.started_at LIMIT ?3`,
    )
      .bind(cursor, cutoff, MAX_DELTA_EVENTS)
      .all<DeltaRow>();
    const { results: closed } = await env.DB.prepare(
      `${DELTA_SELECT} WHERE o.ended_at IS NOT NULL AND o.ended_at > ?1 AND o.ended_at <= ?2 ORDER BY o.ended_at LIMIT ?3`,
    )
      .bind(cursor, cutoff, MAX_DELTA_EVENTS)
      .all<DeltaRow>();

    const openedRows = opened ?? [];
    const closedRows = closed ?? [];
    if (openedRows.length > 0 || closedRows.length > 0) {
      const states = await loadStates(env.DB, [
        ...openedRows.map((row) => row.monitor_id),
        ...closedRows.map((row) => row.monitor_id),
      ]);
      for (const plugin of enabled) {
        const row = rowById.get(plugin.id);
        if (!row) continue;
        const config = parseConfig(plugin, row);
        if (!config.ok) {
          await recordPluginRun(env.DB, plugin.id, now, config.error);
          continue;
        }
        const ctx = buildContext(env, plugin, config.config, now);
        let error: string | null = null;
        const timeoutMs = plugin.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
        // Downs first, then recoveries, so a flap inside one window nets out.
        for (const delta of openedRows) {
          if (!plugin.hooks?.monitorDown) break;
          try {
            await withTimeout(`${plugin.id}.monitorDown`, timeoutMs, () =>
              plugin.hooks?.monitorDown?.(
                ctx,
                toPluginEvent(delta, states.get(delta.monitor_id), now),
              ),
            );
          } catch (err) {
            error = `monitorDown: ${err instanceof Error ? err.message : String(err)}`;
            console.error(`plugin ${plugin.id}: monitorDown failed`, err);
          }
        }
        for (const delta of closedRows) {
          if (!plugin.hooks?.monitorUp) break;
          try {
            await withTimeout(`${plugin.id}.monitorUp`, timeoutMs, () =>
              plugin.hooks?.monitorUp?.(
                ctx,
                toPluginEvent(delta, states.get(delta.monitor_id), now),
              ),
            );
          } catch (err) {
            error = `monitorUp: ${err instanceof Error ? err.message : String(err)}`;
            console.error(`plugin ${plugin.id}: monitorUp failed`, err);
          }
        }
        if (plugin.hooks?.monitorDown || plugin.hooks?.monitorUp) {
          await recordPluginRun(env.DB, plugin.id, now, error);
        }
      }
    }
  }

  // Advance even when nothing ran: a fresh install (or a long disabled stretch) starts from
  // "now", so enabling a plugin never replays historical outages.
  await advanceCursor(env.DB, cutoff);

  const enabledIds = new Set(enabled.map((plugin) => plugin.id));
  if (enabledIds.size > 0) {
    const { results: dueJobs } = await env.DB.prepare(
      `SELECT id, plugin_id, key, monitor_id, due_at, payload_json, attempts
       FROM plugin_jobs
       WHERE status = 'pending' AND due_at <= ?1 AND plugin_id IN (${[...enabledIds]
         .map((_id, index) => `?${index + 2}`)
         .join(', ')})
       ORDER BY due_at LIMIT ?${enabledIds.size + 2}`,
    )
      .bind(now, ...enabledIds, MAX_JOBS_PER_PASS)
      .all<JobRow>();

    for (const job of dueJobs ?? []) {
      if (performance.now() - startedAt > PASS_BUDGET_MS) break;
      const plugin = enabled.find((candidate) => candidate.id === job.plugin_id);
      const row = rowById.get(job.plugin_id);
      if (!plugin || !row || !plugin.runScheduled) continue;

      // Claim the job first: a job is executed by at most one runner.
      const claimed = await env.DB.prepare(
        `UPDATE plugin_jobs SET status = 'running', updated_at = ?2
         WHERE id = ?1 AND status = 'pending'`,
      )
        .bind(job.id, now)
        .run();
      if ((claimed.meta?.changes ?? 0) === 0) continue;

      const config = parseConfig(plugin, row);
      if (!config.ok) {
        await finishJob(env.DB, job.id, now, config.error);
        await recordPluginRun(env.DB, plugin.id, now, config.error);
        continue;
      }

      let monitor: PluginJobRun['monitor'] = null;
      let state: PluginJobRun['state'] = null;
      if (job.monitor_id !== null) {
        const monitorRow = await env.DB.prepare(
          'SELECT id, name, type, target, interval_sec FROM monitors WHERE id = ?1',
        )
          .bind(job.monitor_id)
          .first<{
            id: number;
            name: string;
            type: string;
            target: string;
            interval_sec: number;
          }>();
        if (monitorRow) {
          monitor = {
            id: monitorRow.id,
            name: monitorRow.name,
            type: monitorRow.type,
            target: monitorRow.target,
            intervalSec: monitorRow.interval_sec,
          };
        }
        const states = await loadStates(env.DB, [job.monitor_id]);
        state = states.get(job.monitor_id) ?? null;
      }

      const ctx = buildContext(env, plugin, config.config, now);
      let error: string | null = null;
      try {
        await withTimeout(
          `${plugin.id}.runScheduled`,
          plugin.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS,
          () =>
            plugin.runScheduled?.(ctx, {
              now,
              job: {
                id: job.id,
                key: job.key,
                monitorId: job.monitor_id,
                dueAt: job.due_at,
                attempts: job.attempts,
                payload: job.payload_json === null ? null : safeJsonParse(job.payload_json),
              },
              monitor,
              state,
            }),
        );
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
        console.error(`plugin ${plugin.id}: scheduled job ${job.key} failed`, err);
      }
      await finishJob(env.DB, job.id, now, error);
      await recordPluginRun(env.DB, plugin.id, now, error);
    }
  }

  await env.DB.prepare(
    `DELETE FROM plugin_jobs
     WHERE status IN ('done', 'failed', 'cancelled') AND updated_at < ?1`,
  )
    .bind(now - JOB_RETENTION_SEC)
    .run();
}

function safeJsonParse(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

/** Marks a claimed job done, or failed after too many attempts, with a small retry backoff. */
async function finishJob(
  db: D1Database,
  jobId: number,
  now: number,
  error: string | null,
): Promise<void> {
  if (error === null) {
    await db
      .prepare(
        `UPDATE plugin_jobs SET status = 'done', last_error = NULL, updated_at = ?2 WHERE id = ?1`,
      )
      .bind(jobId, now)
      .run();
    return;
  }
  await db
    .prepare(
      `UPDATE plugin_jobs
       SET attempts = attempts + 1,
           status = CASE WHEN attempts + 1 >= ?3 THEN 'failed' ELSE 'pending' END,
           due_at = CASE WHEN attempts + 1 >= ?3 THEN due_at ELSE ?2 + ?4 * (attempts + 1) END,
           last_error = ?5,
           updated_at = ?2
       WHERE id = ?1`,
    )
    .bind(jobId, now, JOB_MAX_ATTEMPTS, JOB_RETRY_BACKOFF_SEC, error)
    .run();
}
