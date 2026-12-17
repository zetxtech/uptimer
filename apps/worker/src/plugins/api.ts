/**
 * Public surface for operators who write plugins.
 *
 * A plugin is a folder under `plugins/<id>/` exporting a definition created with `definePlugin`.
 * The worker registers it in `src/plugins/registry.ts`; the scheduler then calls its hooks while
 * the plugin is enabled in the admin UI (插件 page). Plugin code is first-party code running
 * inside the worker, so it is trusted: it can read `env` (serving secrets by name) and talk to
 * external APIs. Keep it idempotent — a hook may run twice for the same event if a tick is retried.
 */
import type { Env } from '../env';

export type PluginLocale = 'en' | 'zh-CN' | 'zh-TW' | 'ja' | 'es';

export type PluginLocaleText = {
  name: string;
  description: string;
  /** Per-field label/description overrides, keyed by config field key. */
  fields?: Record<string, { label?: string; description?: string }>;
};

/**
 * Field types the admin UI knows how to render. Plugins declare their configuration as a list of
 * these fields and never touch JSON: the UI builds the form, the runner builds the validator and
 * fills in defaults, and the values reach the plugin as `ctx.pluginConfig`.
 */
export type PluginConfigFieldType =
  | 'text'
  | 'textarea'
  | 'number'
  | 'boolean'
  | 'select'
  | 'monitor'
  | 'monitors'
  | 'secret';

export type PluginConfigFieldOption = { value: string; label: string };

/** Where a field appears in the plugin card. Hook sections make the trigger/effect explicit. */
export type PluginConfigSection = 'general' | 'monitorDown' | 'monitorUp' | 'runScheduled';

export type PluginConfigField = {
  key: string;
  type: PluginConfigFieldType;
  label: string;
  description?: string;
  /** Defaults to `general`. */
  section?: PluginConfigSection;
  /** Required fields must carry a value; default true unless a `default` is given. */
  required?: boolean;
  default?: unknown;
  placeholder?: string;
  /** `number` only: bounds and granularity. */
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
  /** `select` only. */
  options?: readonly PluginConfigFieldOption[];
  /** `monitors` only: minimum number of selected monitors (default 1 while required). */
  minItems?: number;
};

type FieldValueOf<F extends PluginConfigField> = F['type'] extends 'number' | 'monitor'
  ? number
  : F['type'] extends 'boolean'
    ? boolean
    : F['type'] extends 'monitors'
      ? number[]
      : F['type'] extends 'select'
        ? F['options'] extends readonly { value: infer V }[]
          ? V
          : string
        : string;

/** The configuration shape a plugin sees in `ctx.pluginConfig`, inferred from its fields. */
export type PluginConfigOf<Fields extends readonly PluginConfigField[]> = {
  [Field in Fields[number] as Field['key']]: Field extends { default: unknown }
    ? FieldValueOf<Field>
    : Field extends { required: false }
      ? FieldValueOf<Field> | undefined
      : FieldValueOf<Field>;
};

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

export type PluginDefinition<
  Config = Record<string, unknown>,
  Fields extends readonly PluginConfigField[] = readonly PluginConfigField[],
> = {
  /** Stable identifier; used in the database and the admin UI. Changing it resets the plugin state. */
  id: string;
  name: string;
  description: string;
  /** Optional translations (name, description and per-field labels) for the admin UI. */
  locales?: Partial<Record<PluginLocale, PluginLocaleText>>;
  version?: string;
  /** Whether a freshly registered plugin starts enabled (default false: opt in explicitly). */
  defaultEnabled?: boolean;
  /** Wall-clock budget for a single hook or job run (default 10s). */
  timeoutMs?: number;
  /**
   * The configuration form: each entry becomes a labeled control in the admin UI and a validated
   * value in `ctx.pluginConfig`. Leave it out for plugins without configuration.
   */
  configFields?: Fields;
  hooks?: {
    /** Runs after an outage opens: the monitor is confirmed down. */
    monitorDown?(ctx: PluginContext<Config>, event: PluginEvent): Promise<void> | void;
    /** Runs after an outage closes: the monitor recovered (or the operator paused it). */
    monitorUp?(ctx: PluginContext<Config>, event: PluginEvent): Promise<void> | void;
  };
  /** Runs a due action previously queued with `ctx.schedule`. */
  runScheduled?(ctx: PluginContext<Config>, run: PluginJobRun): Promise<void> | void;
};

export function definePlugin<const Fields extends readonly PluginConfigField[]>(
  definition: PluginDefinition<PluginConfigOf<Fields>, Fields>,
): PluginDefinition<PluginConfigOf<Fields>, Fields> {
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
