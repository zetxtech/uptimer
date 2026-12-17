/**
 * Public surface for operators who write plugins.
 *
 * A plugin is a folder under `plugins/<id>/` exporting a definition created with `definePlugin`.
 * The worker registers it in `src/plugins/registry.ts`; the scheduler then calls its hooks while
 * the plugin is enabled in the admin UI (插件 page). Plugin code is first-party code running
 * inside the worker, so it is trusted: it can read `env` (serving secrets by name) and talk to
 * external APIs. Keep it idempotent — a hook may run twice for the same event if a tick is retried.
 */
import { z, type ZodType, type ZodTypeDef } from 'zod';

import type { Env } from '../env';

// Plugins import `z` and `ZodType` from this module so the schema library always resolves to the
// worker's own dependency, no matter where the plugin folder lives.
export { z };
export type { ZodType };

export type PluginLocale = 'en' | 'zh-CN' | 'zh-TW' | 'ja' | 'es';

export type PluginMonitorSummary = {
  id: number;
  name: string;
  type: string;
  target: string;
  intervalSec: number;
};

export type PluginMonitorState = {
  status: string | null;
  lastCheckedAt: number | null;
  lastChangedAt: number | null;
  lastError: string | null;
};

export type PluginOutage = {
  id: number;
  startedAt: number;
  endedAt: number | null;
  initialError: string | null;
  lastError: string | null;
};

export type PluginIncident = {
  id: number;
  title: string;
  status: string;
  impact: string;
  startedAt: number;
};

/** One automatic event: the outage that opened (down) or closed (up), with its surroundings. */
export type PluginEvent = {
  now: number;
  monitor: PluginMonitorSummary;
  state: PluginMonitorState;
  outage: PluginOutage;
  incident: PluginIncident | null;
  /** Outage length in seconds; 0 while it is still running. */
  durationSec: number;
};

export type PluginJob = {
  id: number;
  key: string;
  monitorId: number | null;
  dueAt: number;
  attempts: number;
  payload: unknown;
};

/** A due scheduled action. `monitor`/`state` are null when the monitor has been deleted since. */
export type PluginJobRun = {
  now: number;
  job: PluginJob;
  monitor: PluginMonitorSummary | null;
  state: PluginMonitorState | null;
};

export type PluginKv = {
  get: (key: string) => Promise<unknown | null>;
  set: (key: string, value: unknown) => Promise<void>;
  del: (key: string) => Promise<void>;
};

export type PluginContext<Config = unknown> = {
  /** Worker environment: bindings plus secrets (read them by name, never store them in config). */
  env: Env;
  now: number;
  /** The plugin's validated configuration (its default when nothing was saved yet). */
  pluginConfig: Config;
  /** Writes to the worker console, prefixed with the plugin id. */
  log: (message: string, data?: unknown) => void;
  /** Per-plugin scratch space, isolated by plugin id. */
  kv: PluginKv;
  /**
   * Queue a deferred action. Calling it again with the same key while the previous action is
   * still pending replaces its due time and payload instead of adding a second action.
   */
  schedule: (input: {
    key: string;
    afterSec: number;
    monitorId?: number;
    payload?: unknown;
  }) => Promise<void>;
  /** Cancel a pending action queued under this key; a no-op when nothing is pending. */
  cancel: (key: string) => Promise<void>;
};

export type PluginDefinition<Config = unknown> = {
  /** Stable identifier; used in the database and the admin UI. Changing it resets the plugin state. */
  id: string;
  name: string;
  description: string;
  /** Optional translations for the admin UI. */
  locales?: Partial<Record<PluginLocale, { name: string; description: string }>>;
  version?: string;
  /** Whether a freshly registered plugin starts enabled (default false: opt in explicitly). */
  defaultEnabled?: boolean;
  /** Wall-clock budget for a single hook or job run (default 10s). */
  timeoutMs?: number;
  /** Validated configuration. The admin UI stores it as JSON and the runner validates it back. */
  configSchema?: ZodType<Config, ZodTypeDef, unknown>;
  /** Human-readable field guide shown in the admin UI (short, plain text). */
  configHint?: string;
  defaultConfig?: Config;
  hooks?: {
    /** Runs after an outage opens: the monitor is confirmed down. */
    monitorDown?(ctx: PluginContext<Config>, event: PluginEvent): Promise<void> | void;
    /** Runs after an outage closes: the monitor recovered (or the operator paused it). */
    monitorUp?(ctx: PluginContext<Config>, event: PluginEvent): Promise<void> | void;
  };
  /** Runs a due action previously queued with `ctx.schedule`. */
  runScheduled?(ctx: PluginContext<Config>, run: PluginJobRun): Promise<void> | void;
};

export function definePlugin<Config = unknown>(
  definition: PluginDefinition<Config>,
): PluginDefinition<Config> {
  return definition;
}

/** Hook names a plugin implements, in a stable order, for the admin UI. */
export function pluginHookNames(plugin: PluginDefinition): string[] {
  const names: string[] = [];
  if (plugin.hooks?.monitorDown) names.push('monitorDown');
  if (plugin.hooks?.monitorUp) names.push('monitorUp');
  if (plugin.runScheduled) names.push('runScheduled');
  return names;
}
