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
  fields?: Record<
    string,
    { label?: string; description?: string; options?: Record<string, string> }
  >;
  /**
   * Per-action label overrides, keyed by monitor action key. A panel action can also translate
   * its panel's supporting line (`description`) and its columns (`columns`, keyed by column key).
   */
  actions?: Record<
    string,
    {
      label?: string;
      submitLabel?: string;
      description?: string;
      columns?: Record<string, string>;
    }
  >;
};

/**
 * Field types the admin UI knows how to render. Plugins declare their configuration as a list of
 * these fields and never touch JSON: the UI builds the forms (global settings plus a list of
 * entries), the runner builds the validator and fills in defaults, and the values reach the plugin
 * as `ctx.settings` and `ctx.entries`.
 */
export type PluginConfigFieldType =
  | 'text'
  | 'textarea'
  | 'number'
  | 'boolean'
  | 'select'
  | 'monitor'
  | 'monitors'
  | 'secret'
  | 'rows';

export type PluginConfigFieldOption = { value: string; label: string };

/** Where a field appears in a settings or entry form. Hook sections make the trigger/effect explicit. */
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
  /** `select` only: fixed choices. Ignored when `optionsFrom` is set. */
  options?: readonly PluginConfigFieldOption[];
  /**
   * Lets the plugin fill this field's choices at runtime: the UI asks the worker, which calls the
   * plugin's `listOptions` hook with this key (for example: the named credentials saved in the
   * settings, or the Cloudflare zones of the account this entry uses). Falls back to free text in
   * the UI when no options come back.
   */
  optionsFrom?: string;
  /**
   * For `optionsFrom` fields: sibling field keys whose current values are passed to `listOptions`
   * as `input.context` (for example: which credential the rule picked, so the hook can list the
   * zones of that account). Untrusted hints — validate them in the plugin.
   */
  optionsContext?: readonly string[];
  /** `monitors` / `rows` only: minimum number of items (default 1 while required). */
  minItems?: number;
  /**
   * `rows` only: the fields of one row. Every row gets a stable `id` on top of these fields, so
   * other fields and job keys can reference it.
   */
  rowFields?: readonly PluginConfigField[];
};

type FieldValueOf<F extends PluginConfigField> = F['type'] extends 'rows'
  ? F extends { rowFields: infer RowFields extends readonly PluginConfigField[] }
    ? Array<PluginConfigOf<RowFields> & { id: string }>
    : Array<Record<string, unknown> & { id: string }>
  : F extends { optionsFrom: string }
    ? F['type'] extends 'monitors'
      ? Array<number | string>
      : F['type'] extends 'monitor'
        ? number | string
        : string
    : F['type'] extends 'number' | 'monitor'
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

/** The shape a field list produces, inferred from the fields. */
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

/**
 * An entry a plugin adds to a monitor's row menu on the dashboard. Clicking it calls
 * `runsMonitorAction` on the server with the monitor that was clicked.
 *
 * With `form`, the click opens a dialog instead: the fields are rendered with the same controls as
 * the plugin's own settings, `loadsMonitorAction` provides the current values, and the submitted
 * values arrive in `runsMonitorAction` as `input.values`.
 */
export type PluginMonitorAction = {
  key: string;
  label: string;
  /** Optional confirm text; the UI asks before running the action when set. */
  confirm?: string;
  /** Declares the dialog this action opens, per monitor. */
  form?: {
    fields: readonly PluginConfigField[];
    /** Submit button label; the UI uses "Save" when omitted. */
    submitLabel?: string;
  };
  /**
   * Opens a read-only panel instead of a form: the plugin supplies the rows to show (a log, a
   * report). The operator cannot submit anything; the panel has just a close button.
   */
  panel?: {
    /** One supporting sentence shown under the panel title. */
    description?: string;
    /** Optional translated strings for the column keys in `rows`, keyed by column key. */
    columns?: Record<string, string>;
  };
};

export type PluginActionInput = {
  key: string;
  monitor: PluginMonitorSummary;
  state: PluginMonitorState | null;
  /** The admin UI's current locale, so an action can phrase its message to the operator. */
  locale?: PluginLocale;
  /** Values submitted from the action's dialog; only present for actions that declare `form`. */
  values?: Record<string, unknown>;
};

/** Input passed to `loadsMonitorAction`, which also receives the locale. */
export type PluginMonitorLoaderInput = {
  key: string;
  monitor: PluginMonitorSummary;
  state: PluginMonitorState | null;
  locale?: PluginLocale;
};

export type PluginMonitorActionForm = {
  values: Record<string, unknown>;
};

export type PluginMonitorActionPanel = {
  panel: {
    rows: Array<Record<string, string | number | boolean | null>>;
    /** Keys of `rows`, in display order. When omitted the first row's keys are used. */
    columns?: string[];
  };
};

export type PluginActionOutcome = { message?: string } | PluginMonitorActionPanel | void;

export type PluginKv = {
  get: (key: string) => Promise<unknown | null>;
  set: (key: string, value: unknown) => Promise<void>;
  del: (key: string) => Promise<void>;
};

export type PluginContext<Settings = Record<string, unknown>, Entry = Record<string, unknown>> = {
  /** Worker environment: bindings plus secrets (read them by name, never store them in config). */
  env: Env;
  now: number;
  /** Global plugin settings, saved once per plugin — tokens, names and other shared values. */
  settings: Settings;
  /** Configured rules, one per entry. `id` is stable across edits and safe to use in job keys. */
  entries: Array<Entry & { id: string }>;
  /** Writes to the worker console, prefixed with the plugin id. */
  log: (message: string, data?: unknown) => void;
  /** Per-plugin scratch space, isolated by plugin id. */
  kv: PluginKv;
  /**
   * Replaces this plugin's rules with `entries` (settings stay untouched) — how an action that
   * manages configuration, such as a monitor's "configure" dialog, saves its result.
   */
  setEntries(entries: ReadonlyArray<Entry & { id: string }>): Promise<void>;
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
  Settings = Record<string, unknown>,
  Entry = Record<string, unknown>,
  SFields extends readonly PluginConfigField[] = readonly PluginConfigField[],
  EFields extends readonly PluginConfigField[] = readonly PluginConfigField[],
> = {
  /** Stable identifier; used in the database and the admin UI. Changing it resets the plugin state. */
  id: string;
  name: string;
  description: string;
  /** Optional translations (name, description and per-field labels) for the admin UI. */
  locales?: Partial<Record<PluginLocale, PluginLocaleText>>;
  /**
   * Where the rules are edited. `form` (default) puts the add/edit form on the plugin page;
   * `monitorMenu` keeps the page read-only and points at the monitor row menu, for plugins whose
   * configuration is per monitor (the settings page still lists and removes rules).
   */
  entryEditing?: 'form' | 'monitorMenu';
  version?: string;
  /** Whether a freshly registered plugin starts enabled (default false: opt in explicitly). */
  defaultEnabled?: boolean;
  /** Wall-clock budget for a single hook or job run (default 10s). */
  timeoutMs?: number;
  /**
   * Global settings shown once per plugin (saved tokens, secret names, shared parameters).
   * Each field becomes a labeled control and a validated value in `ctx.settings`.
   */
  settingsFields?: SFields;
  /**
   * Per-entry fields: the plugin card grows a list of rules the operator can add, edit and remove.
   * Each entry reaches the plugin as `ctx.entries[i]` with a stable `id`.
   */
  entryFields?: EFields;
  /** Choices for fields that declare `optionsFrom`; see `PluginConfigField.optionsFrom`. */
  listOptions?(
    ctx: PluginContext<Settings, Entry>,
    input: { key: string; context?: Record<string, unknown> },
  ): Promise<PluginConfigFieldOption[]> | PluginConfigFieldOption[];
  /**
   * Entries this plugin adds to every monitor's row menu (the "…" button on the dashboard).
   * Only enabled plugins contribute; each item calls `runsMonitorAction` with its key. Earlier
   * entries appear first in the menu.
   */
  monitorActions?: readonly PluginMonitorAction[];
  /**
   * Current values for an action's dialog, for the monitor it was clicked on (`{}` when the
   * monitor has nothing configured yet, so the field defaults apply). For an action that opens a
   * panel, this returns the panel's rows (`{ panel: { rows, columns } }`).
   */
  loadsMonitorAction?(
    ctx: PluginContext<Settings, Entry>,
    input: PluginMonitorLoaderInput,
  ):
    | Promise<PluginMonitorActionForm | PluginMonitorActionPanel | void>
    | PluginMonitorActionForm
    | PluginMonitorActionPanel
    | void;
  /** Runs a monitor menu action. Return a message to show the operator as a toast. */
  runsMonitorAction?(
    ctx: PluginContext<Settings, Entry>,
    input: PluginActionInput,
  ): Promise<PluginActionOutcome> | PluginActionOutcome;
  hooks?: {
    /** Runs after an outage opens: the monitor is confirmed down. */
    monitorDown?(ctx: PluginContext<Settings, Entry>, event: PluginEvent): Promise<void> | void;
    /** Runs after an outage closes: the monitor recovered (or the operator paused it). */
    monitorUp?(ctx: PluginContext<Settings, Entry>, event: PluginEvent): Promise<void> | void;
  };
  /** Runs a due action previously queued with `ctx.schedule`. */
  runScheduled?(ctx: PluginContext<Settings, Entry>, run: PluginJobRun): Promise<void> | void;
};

export function definePlugin<
  const SFields extends readonly PluginConfigField[] = [],
  const EFields extends readonly PluginConfigField[] = [],
>(
  definition: PluginDefinition<PluginConfigOf<SFields>, PluginConfigOf<EFields>, SFields, EFields>,
): PluginDefinition<PluginConfigOf<SFields>, PluginConfigOf<EFields>, SFields, EFields> {
  return definition;
}

/** Hook names a plugin implements, in a stable order, for the admin UI. */
export function pluginHookNames(plugin: PluginDefinition): string[] {
  const names: string[] = [];
  if (plugin.hooks?.monitorDown) names.push('monitorDown');
  if (plugin.hooks?.monitorUp) names.push('monitorUp');
  if (plugin.runScheduled) names.push('runScheduled');
  if (plugin.listOptions) names.push('listOptions');
  if (plugin.loadsMonitorAction) names.push('loadsMonitorAction');
  if (plugin.runsMonitorAction) names.push('runsMonitorAction');
  return names;
}
