// Shared pieces for the plugin pages: the declarative configuration form (settings + entries),
// the job rows, and the query key both pages read from.
//
// The plugins list is a card overview; PluginConfigForm and PluginJobRow render on the detail page.

import { useMemo, useState } from 'react';
import { useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';

import {
  cancelAdminPluginJob,
  fetchAdminPluginOptions,
  fetchAllAdminMonitors,
  patchAdminPlugin,
} from '../api/client';
import type {
  AdminPlugin,
  AdminPluginConfigEntry,
  AdminPluginConfigField,
  AdminPluginJob,
  AdminPluginJobStatus,
  AdminPluginOption,
  AdminPluginSection,
} from '../api/types';
import { useI18n } from '../app/I18nContext';
import { Select } from '../components/Select';
import { Badge, Button, INPUT_CLASS, cn } from '../components/ui';
import { formatDateTime, formatRelativeTime } from '../utils/datetime';
import type { MessageKey } from '../i18n/messages';

export const PLUGINS_QUERY_KEY = ['admin-plugins'] as const;

const JOB_STATUS_VARIANT: Record<
  AdminPluginJobStatus,
  'up' | 'down' | 'maintenance' | 'paused' | 'info'
> = {
  pending: 'maintenance',
  running: 'info',
  done: 'up',
  failed: 'down',
  cancelled: 'paused',
};

const JOB_STATUS_LABEL_KEY: Record<AdminPluginJobStatus, MessageKey> = {
  pending: 'plugins.job_pending',
  running: 'plugins.job_running',
  done: 'plugins.job_done',
  failed: 'plugins.job_failed',
  cancelled: 'plugins.job_cancelled',
};

const SECTION_LABEL_KEY: Record<AdminPluginSection, MessageKey> = {
  general: 'plugins.section_general',
  monitorDown: 'plugins.hook_monitor_down',
  monitorUp: 'plugins.hook_monitor_up',
  runScheduled: 'plugins.hook_run_scheduled',
};

const SECTION_ORDER: AdminPluginSection[] = ['general', 'monitorDown', 'monitorUp', 'runScheduled'];

export type RowValue = { id: string; values: Record<string, FieldValue> };
export type FieldValue =
  | string
  | number
  | boolean
  | Array<number | string>
  | RowValue[]
  | undefined;
type MaybeTranslate = (key: MessageKey, values?: Record<string, string | number>) => string;

function isFieldRequired(field: AdminPluginConfigField): boolean {
  return field.type !== 'boolean' && field.default === undefined && field.required !== false;
}

function fieldDefaultValue(field: AdminPluginConfigField): FieldValue {
  switch (field.type) {
    case 'boolean':
      return field.default === true;
    case 'number':
    case 'monitor':
      // Kept as a string in the draft so an untouched control compares equal to the stored value.
      return typeof field.default === 'number' ? String(field.default) : '';
    case 'monitors':
      return Array.isArray(field.default)
        ? field.default.filter(
            (value): value is number | string =>
              typeof value === 'number' || typeof value === 'string',
          )
        : [];
    case 'rows':
      return [];
    default:
      return typeof field.default === 'string' ? field.default : '';
  }
}

function fieldValueFromConfig(field: AdminPluginConfigField, config: unknown): FieldValue {
  const stored =
    config !== null && typeof config === 'object'
      ? (config as Record<string, unknown>)[field.key]
      : undefined;
  switch (field.type) {
    case 'boolean':
      return stored === true;
    case 'number':
    case 'monitor':
      return typeof stored === 'number' ? String(stored) : fieldDefaultValue(field);
    case 'monitors':
      return Array.isArray(stored)
        ? stored.filter(
            (value): value is number | string =>
              typeof value === 'number' || typeof value === 'string',
          )
        : fieldDefaultValue(field);
    case 'rows':
      if (!Array.isArray(stored)) return [];
      return stored.flatMap((row) => {
        if (row === null || typeof row !== 'object') return [];
        const record = row as Record<string, unknown>;
        const id = typeof record.id === 'string' && record.id !== '' ? record.id : null;
        if (id === null) return [];
        return [{ id, values: draftFromConfig(field.rowFields ?? [], record) }];
      });
    default:
      return typeof stored === 'string' ? stored : fieldDefaultValue(field);
  }
}

export function draftFromConfig(
  fields: AdminPluginConfigField[],
  config: unknown,
): Record<string, FieldValue> {
  return Object.fromEntries(
    fields.map((field) => [field.key, fieldValueFromConfig(field, config)]),
  );
}

export function defaultsDraft(fields: AdminPluginConfigField[]): Record<string, FieldValue> {
  return Object.fromEntries(fields.map((field) => [field.key, fieldDefaultValue(field)]));
}

function monitorListOf(value: FieldValue): Array<number | string> {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is number | string => typeof item === 'number' || typeof item === 'string',
  );
}

export function validateDraft(
  fields: AdminPluginConfigField[],
  draft: Record<string, FieldValue>,
  t: MaybeTranslate,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of fields) {
    const value = draft[field.key];
    const required = isFieldRequired(field);
    switch (field.type) {
      case 'boolean':
        break;
      case 'number':
      case 'monitor': {
        if (value === undefined || value === '') {
          if (required) errors[field.key] = t('plugins.field_required');
          break;
        }
        const numeric = typeof value === 'number' ? value : Number(value);
        if (!Number.isFinite(numeric) || (field.integer === true && !Number.isInteger(numeric))) {
          errors[field.key] = t('plugins.field_invalid_number');
          break;
        }
        if (
          (field.min !== undefined && numeric < field.min) ||
          (field.max !== undefined && numeric > field.max)
        ) {
          errors[field.key] = t('plugins.field_out_of_range', {
            min: field.min ?? '',
            max: field.max ?? '',
          });
        }
        break;
      }
      case 'monitors': {
        const list = monitorListOf(value);
        const minItems = field.minItems ?? (field.required === false ? 0 : 1);
        if (list.length < minItems) {
          errors[field.key] = t('plugins.field_min_items', { count: minItems });
        }
        break;
      }
      case 'rows': {
        const rows = Array.isArray(value) ? (value as RowValue[]) : [];
        const minItems = field.minItems ?? (field.required === false ? 0 : 1);
        if (rows.length < minItems) {
          errors[field.key] = t('plugins.field_min_items', { count: minItems });
        }
        rows.forEach((row, index) => {
          const rowErrors = validateDraft(field.rowFields ?? [], row.values, t);
          for (const [key, message] of Object.entries(rowErrors)) {
            errors[`${field.key}.${index}.${key}`] = message;
          }
        });
        break;
      }
      default: {
        const text = typeof value === 'string' ? value.trim() : '';
        if (text === '' && required) errors[field.key] = t('plugins.field_required');
        break;
      }
    }
  }
  return errors;
}

export function draftToConfig(
  fields: AdminPluginConfigField[],
  draft: Record<string, FieldValue>,
): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (const field of fields) {
    const value = draft[field.key];
    const required = isFieldRequired(field);
    switch (field.type) {
      case 'boolean':
        config[field.key] = value === true;
        break;
      case 'number':
      case 'monitor': {
        if (value === undefined || value === '') {
          if (required) config[field.key] = Number(value);
          break;
        }
        // Monitors accept plugin-provided items, which stay strings.
        const asNumber = Number(value);
        config[field.key] =
          Number.isFinite(asNumber) && String(value).trim() !== '' ? asNumber : value;
        break;
      }
      case 'monitors': {
        const list = monitorListOf(value);
        if (list.length === 0 && !required) break;
        config[field.key] = list.map((item) => {
          if (typeof item === 'number') return item;
          const asNumber = Number(item);
          return Number.isFinite(asNumber) && String(item).trim() !== '' ? asNumber : item;
        });
        break;
      }
      case 'rows': {
        const rows = Array.isArray(value) ? (value as RowValue[]) : [];
        if (rows.length === 0 && !required) break;
        config[field.key] = rows.map((row) => ({
          id: row.id,
          ...draftToConfig(field.rowFields ?? [], row.values),
        }));
        break;
      }
      default: {
        const text = typeof value === 'string' ? value.trim() : '';
        if (text === '' && !required) break;
        config[field.key] = text;
        break;
      }
    }
  }
  return config;
}

type OptionsState = { options: AdminPluginOption[]; loading: boolean; error: string | null };

export function ConfigFieldControl({
  pluginId,
  field,
  value,
  error,
  contextValues,
  monitors,
  secretNames,
  onChange,
  t,
  errors,
  rowErrorPrefix = '',
  localizeField,
}: {
  pluginId: string;
  field: AdminPluginConfigField;
  value: FieldValue;
  error: string | undefined;
  /** Values of the sibling fields this field's choices depend on (`optionsContext`). */
  contextValues: Record<string, unknown> | undefined;
  monitors: Array<{ id: number; name: string }>;
  secretNames: string[];
  onChange: (value: FieldValue) => void;
  t: MaybeTranslate;
  /** All field errors, keyed with the same prefixes `rowErrorPrefix` uses. */
  errors?: Record<string, string>;
  /** Prefix for row-field error keys, so a form can namespace them (settings./<entry id>.). */
  rowErrorPrefix?: string;
  /** Applies the plugin's per-locale label overrides; row sub-fields use it too. */
  localizeField: ((field: AdminPluginConfigField) => AdminPluginConfigField) | undefined;
}) {
  const hasDynamic = (field.optionsFrom ?? '') !== '';

  const optionsQuery = useQuery({
    queryKey: [
      'admin-plugin-options',
      pluginId,
      field.optionsFrom ?? '',
      JSON.stringify(contextValues ?? {}),
    ],
    queryFn: () => fetchAdminPluginOptions(pluginId, field.optionsFrom ?? '', contextValues),
    enabled: hasDynamic,
    staleTime: 60_000,
  });
  const optionsState: OptionsState = {
    options: optionsQuery.data?.options ?? [],
    loading: hasDynamic && optionsQuery.isLoading,
    error: optionsQuery.error instanceof Error ? optionsQuery.error.message : null,
  };

  if (field.type === 'rows') {
    const rows = Array.isArray(value) ? (value as RowValue[]) : [];
    const rowFields = field.rowFields ?? [];
    return (
      <div className="md:col-span-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-0">
            <span className="block text-[13px] font-medium text-ink">
              {field.label}
              {isFieldRequired(field) ? <span className="ml-1 text-status-down">*</span> : null}
            </span>
            {field.description ? (
              <span className="mt-0.5 block text-[12px] leading-5 text-ink-3">
                {field.description}
              </span>
            ) : null}
          </div>
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              onChange([...rows, { id: crypto.randomUUID(), values: defaultsDraft(rowFields) }])
            }
          >
            {t('plugins.rows_add')}
          </Button>
        </div>
        {rows.length === 0 ? (
          <p className="mt-2 text-[12px] text-ink-3">{t('plugins.rows_empty')}</p>
        ) : (
          <div className="mt-2 space-y-3">
            {rows.map((row, index) => (
              <div key={row.id} className="rounded-lg border border-line px-4 py-3">
                <div className="flex items-center justify-end">
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => onChange(rows.filter((item) => item.id !== row.id))}
                  >
                    {t('plugins.rows_remove')}
                  </Button>
                </div>
                <div className="mt-1 grid gap-4 md:grid-cols-2">
                  {rowFields.map((rawRowField) => {
                    const rowField = localizeField?.(rawRowField) ?? rawRowField;
                    const rowContext =
                      rowField.optionsContext === undefined || rowField.optionsContext.length === 0
                        ? undefined
                        : Object.fromEntries(
                            rowField.optionsContext.map((key) => [key, row.values[key]]),
                          );
                    return (
                      <ConfigFieldControl
                        key={rowField.key}
                        pluginId={pluginId}
                        field={rowField}
                        value={row.values[rowField.key]}
                        error={errors?.[`${rowErrorPrefix}${field.key}.${index}.${rowField.key}`]}
                        contextValues={rowContext}
                        monitors={monitors}
                        secretNames={secretNames}
                        localizeField={localizeField}
                        onChange={(next) =>
                          onChange(
                            rows.map((item) =>
                              item.id === row.id
                                ? { ...item, values: { ...item.values, [rowField.key]: next } }
                                : item,
                            ),
                          )
                        }
                        t={t}
                      />
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
        {error ? <p className="mt-1 text-[12px] text-status-down">{error}</p> : null}
      </div>
    );
  }

  const dynamicOptions = optionsState.options;
  const label = field.label;
  const describedBy = field.description ? `${field.key}-description` : undefined;

  const optionsHint = hasDynamic ? (
    <p className="mt-1.5 text-[12px] text-ink-3">
      {optionsState.loading
        ? t('plugins.field_options_loading')
        : optionsState.error
          ? t('plugins.field_options_error', { message: optionsState.error })
          : dynamicOptions.length === 0
            ? t('plugins.field_options_free')
            : null}
    </p>
  ) : null;

  if (field.type === 'boolean') {
    return (
      <div className="py-1">
        <label className="flex cursor-pointer items-start gap-2.5">
          <input
            type="checkbox"
            className="ui-checkbox mt-0.5"
            checked={value === true}
            onChange={(event) => onChange(event.target.checked)}
          />
          <span className="min-w-0">
            <span className="block text-[13px] font-medium text-ink">{label}</span>
            {field.description ? (
              <span id={describedBy} className="mt-0.5 block text-[12px] leading-5 text-ink-3">
                {field.description}
              </span>
            ) : null}
          </span>
        </label>
        {error ? <p className="mt-1 text-[12px] text-status-down">{error}</p> : null}
      </div>
    );
  }

  const checkboxItems = field.type === 'monitors' ? monitors : [];
  const extraItems = field.type === 'monitors' ? dynamicOptions : [];

  return (
    <div>
      <label className="block text-[13px] font-medium text-ink" htmlFor={`field-${field.key}`}>
        {label}
        {isFieldRequired(field) ? <span className="ml-1 text-status-down">*</span> : null}
      </label>
      {field.description ? (
        <p id={describedBy} className="mt-0.5 text-[12px] leading-5 text-ink-3">
          {field.description}
        </p>
      ) : null}
      <div className="mt-1.5">
        {field.type === 'textarea' ? (
          <textarea
            id={`field-${field.key}`}
            aria-describedby={describedBy}
            className={cn(INPUT_CLASS, 'min-h-[84px] resize-y')}
            placeholder={field.placeholder}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => onChange(event.target.value)}
          />
        ) : field.type === 'number' ? (
          <input
            id={`field-${field.key}`}
            aria-describedby={describedBy}
            type="number"
            inputMode="numeric"
            className={INPUT_CLASS}
            placeholder={field.placeholder}
            min={field.min}
            max={field.max}
            step={field.step ?? (field.integer === true ? 1 : 'any')}
            value={typeof value === 'number' || typeof value === 'string' ? value : ''}
            onChange={(event) =>
              onChange(event.target.value === '' ? undefined : event.target.value)
            }
          />
        ) : field.type === 'select' && (!hasDynamic || dynamicOptions.length > 0) ? (
          <Select
            id={`field-${field.key}`}
            value={typeof value === 'string' ? value : ''}
            onChange={(next) => onChange(next)}
            {...(isFieldRequired(field) ? { placeholder: t('plugins.field_select_empty') } : {})}
          >
            {field.required === false ? (
              <option value="">{t('plugins.field_select_any')}</option>
            ) : null}
            {(hasDynamic
              ? dynamicOptions.map((option) => ({ ...option }))
              : (field.options ?? [])
            ).map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        ) : field.type === 'select' ? (
          <input
            id={`field-${field.key}`}
            aria-describedby={describedBy}
            className={INPUT_CLASS}
            placeholder={field.placeholder}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => onChange(event.target.value)}
          />
        ) : field.type === 'monitor' ? (
          <Select
            id={`field-${field.key}`}
            value={typeof value === 'string' ? value : ''}
            onChange={(next) => onChange(next)}
            placeholder={t('plugins.select_monitor')}
          >
            {monitors.map((monitor) => (
              <option key={monitor.id} value={String(monitor.id)}>
                {monitor.name} #{monitor.id}
              </option>
            ))}
            {dynamicOptions.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
        ) : field.type === 'monitors' ? (
          checkboxItems.length === 0 && extraItems.length === 0 ? (
            <p className="text-[12px] text-ink-3">{t('plugins.no_monitors')}</p>
          ) : (
            <div className="max-h-56 overflow-y-auto rounded-lg border border-line p-1.5">
              {checkboxItems.map((monitor) => {
                const list = monitorListOf(value);
                const checked = list.some((item) => String(item) === String(monitor.id));
                return (
                  <label
                    key={`monitor-${monitor.id}`}
                    className="flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 transition-colors hover:bg-surface-2"
                  >
                    <input
                      type="checkbox"
                      className="ui-checkbox"
                      checked={checked}
                      onChange={() =>
                        onChange(
                          checked
                            ? list.filter((item) => String(item) !== String(monitor.id))
                            : [...list, monitor.id],
                        )
                      }
                    />
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
                      {monitor.name}
                    </span>
                    <span className="shrink-0 text-[12px] tabular-nums text-ink-3">
                      #{monitor.id}
                    </span>
                  </label>
                );
              })}
              {extraItems.map((option) => {
                const list = monitorListOf(value);
                const checked = list.some((item) => String(item) === option.value);
                return (
                  <label
                    key={`extra-${option.value}`}
                    className="flex cursor-pointer items-center gap-2.5 rounded-md px-2.5 py-2 transition-colors hover:bg-surface-2"
                  >
                    <input
                      type="checkbox"
                      className="ui-checkbox"
                      checked={checked}
                      onChange={() =>
                        onChange(
                          checked
                            ? list.filter((item) => String(item) !== option.value)
                            : [...list, option.value],
                        )
                      }
                    />
                    <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
                      {option.label}
                    </span>
                  </label>
                );
              })}
            </div>
          )
        ) : field.type === 'secret' ? (
          <>
            <input
              id={`field-${field.key}`}
              aria-describedby={describedBy}
              list={`${field.key}-secrets`}
              className={INPUT_CLASS}
              placeholder={field.placeholder}
              value={typeof value === 'string' ? value : ''}
              onChange={(event) => onChange(event.target.value)}
            />
            <datalist id={`${field.key}-secrets`}>
              {secretNames.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
          </>
        ) : (
          <input
            id={`field-${field.key}`}
            aria-describedby={describedBy}
            className={INPUT_CLASS}
            placeholder={field.placeholder}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => onChange(event.target.value)}
          />
        )}
      </div>
      {optionsHint}
      {field.type === 'monitors' && Array.isArray(value) && value.length > 0 ? (
        <p className="mt-1.5 text-[12px] text-ink-3">
          {t('plugins.selected_count', { count: value.length })}
        </p>
      ) : null}
      {error ? <p className="mt-1 text-[12px] text-status-down">{error}</p> : null}
    </div>
  );
}

type EntryDraft = { id: string; values: Record<string, FieldValue> };

/** Renders a stored rule value for the read-only overview (monitors by name, rows flattened). */
function formatStoredRuleValue(
  field: AdminPluginConfigField,
  raw: unknown,
  monitors: Array<{ id: number; name: string }>,
  t: MaybeTranslate,
  optionLabels: Record<string, string>,
): string {
  const monitorName = (value: unknown): string => {
    const key = String(value);
    const found = monitors.find((monitor) => String(monitor.id) === key);
    return found ? found.name : key;
  };
  switch (field.type) {
    case 'monitors':
      return (Array.isArray(raw) ? raw : []).map(monitorName).join('、');
    case 'monitor':
      return raw === undefined || raw === null || raw === '' ? '' : monitorName(raw);
    case 'boolean':
      return raw === true ? t('common.yes') : t('common.no');
    case 'rows': {
      const rows = Array.isArray(raw) ? raw : [];
      return rows
        .map((row) => {
          if (row === null || typeof row !== 'object') return '';
          const record = row as Record<string, unknown>;
          return (field.rowFields ?? [])
            .map((rowField) => String(record[rowField.key] ?? '').trim())
            .filter((part) => part !== '')
            .join(' · ');
        })
        .filter((text) => text !== '')
        .join('；');
    }
    default: {
      if (raw === undefined || raw === null) return '';
      const key = String(raw);
      // A select fed by optionsFrom holds an id (an account, a zone): show the name the options
      // list carries, not the raw id. A select with static options shows its (localized) label.
      const staticLabel = field.options?.find((option) => option.value === key)?.label;
      return optionLabels[key] ?? staticLabel ?? key;
    }
  }
}

function entriesFromConfig(
  fields: AdminPluginConfigField[],
  entries: AdminPluginConfigEntry[],
): EntryDraft[] {
  return entries.map((entry) => ({ id: entry.id, values: draftFromConfig(fields, entry) }));
}

export function PluginConfigForm({ plugin }: { plugin: AdminPlugin }) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const settingsFields = plugin.settings_fields;
  const entryFields = plugin.entry_fields;

  const [settingsDraft, setSettingsDraft] = useState<Record<string, FieldValue>>(() =>
    draftFromConfig(settingsFields, plugin.config.settings),
  );
  const [entries, setEntries] = useState<EntryDraft[]>(() =>
    entriesFromConfig(entryFields, plugin.config.entries),
  );
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saveError, setSaveError] = useState<string | null>(null);

  const monitorsQuery = useQuery({
    queryKey: ['admin-monitors', 'all'],
    queryFn: () => fetchAllAdminMonitors(),
    enabled: [...settingsFields, ...entryFields].some(
      (field) => field.type === 'monitor' || field.type === 'monitors',
    ),
  });
  const monitors = (monitorsQuery.data?.monitors ?? []).map((monitor) => ({
    id: monitor.id,
    name: monitor.name,
  }));

  // For the read-only overview: selects whose choices come from the plugin (an account id, a zone
  // id) need the option labels so the summary can show names instead of ids.
  const optionFields = useMemo(
    () =>
      plugin.entry_editing === 'monitorMenu'
        ? entryFields.filter(
            (field) =>
              field.type === 'select' &&
              field.optionsFrom !== undefined &&
              (field.optionsContext === undefined || field.optionsContext.length === 0),
          )
        : [],
    [plugin.entry_editing, entryFields],
  );
  const optionLabelEntries = useQueries({
    queries: optionFields.map((field) => ({
      queryKey: ['admin-plugin-options', plugin.id, field.optionsFrom ?? '', '{}'],
      queryFn: () => fetchAdminPluginOptions(plugin.id, field.optionsFrom ?? ''),
      staleTime: 60_000,
    })),
  });
  const optionLabelsByField = useMemo(() => {
    const out: Record<string, Record<string, string>> = {};
    optionFields.forEach((field, index) => {
      const options = optionLabelEntries[index]?.data?.options ?? [];
      out[field.key] = Object.fromEntries(options.map((option) => [option.value, option.label]));
    });
    return out;
  }, [optionFields, optionLabelEntries]);

  const savedSnapshot = useMemo(
    () =>
      JSON.stringify({
        settings: draftFromConfig(settingsFields, plugin.config.settings),
        entries: entriesFromConfig(entryFields, plugin.config.entries),
      }),
    [settingsFields, entryFields, plugin.config],
  );
  const dirty = JSON.stringify({ settings: settingsDraft, entries }) !== savedSnapshot;

  // Read-only mode (entry_editing: monitorMenu) still needs a way to drop a stale rule; it writes
  // the saved configuration with that rule removed.
  const removeEntry = useMutation({
    mutationFn: (entryId: string) =>
      patchAdminPlugin(plugin.id, {
        config: {
          settings: plugin.config.settings,
          entries: plugin.config.entries.filter((entry) => entry.id !== entryId),
        },
      }),
    onSuccess: () => {
      setSaveError(null);
      void queryClient.invalidateQueries({ queryKey: PLUGINS_QUERY_KEY });
    },
    onError: (error) => setSaveError(error instanceof Error ? error.message : String(error)),
  });

  const save = useMutation({
    mutationFn: (config: unknown) => patchAdminPlugin(plugin.id, { config }),
    onSuccess: (response) => {
      setFieldErrors({});
      setSaveError(null);
      setSettingsDraft(draftFromConfig(settingsFields, response.plugin.config.settings));
      setEntries(entriesFromConfig(entryFields, response.plugin.config.entries));
      void queryClient.invalidateQueries({ queryKey: PLUGINS_QUERY_KEY });
    },
    onError: (error) => setSaveError(error instanceof Error ? error.message : String(error)),
  });

  if (settingsFields.length === 0 && entryFields.length === 0) return null;

  const submit = () => {
    const errors: Record<string, string> = {};
    for (const [key, message] of Object.entries(validateDraft(settingsFields, settingsDraft, t))) {
      errors[`settings.${key}`] = message;
    }
    for (const entry of entries) {
      for (const [key, message] of Object.entries(validateDraft(entryFields, entry.values, t))) {
        errors[`${entry.id}.${key}`] = message;
      }
    }
    setFieldErrors(errors);
    setSaveError(null);
    if (Object.keys(errors).length > 0) return;

    save.mutate({
      settings: draftToConfig(settingsFields, settingsDraft),
      entries: entries.map((entry) => ({
        id: entry.id,
        ...draftToConfig(entryFields, entry.values),
      })),
    });
  };

  const reset = () => {
    setSettingsDraft(defaultsDraft(settingsFields));
    setEntries([]);
    setFieldErrors({});
    setSaveError(null);
  };

  const localizedFields = plugin.locales?.[locale]?.fields;

  const contextValuesFor = (
    field: AdminPluginConfigField,
    scope: Record<string, FieldValue>,
  ): Record<string, unknown> | undefined => {
    if (field.optionsContext === undefined || field.optionsContext.length === 0) return undefined;
    return Object.fromEntries(field.optionsContext.map((key) => [key, scope[key]]));
  };

  const resolveField = (target: AdminPluginConfigField): AdminPluginConfigField => {
    const override = localizedFields?.[target.key];
    const description = override?.description ?? target.description;
    const optionLabels = override?.options;
    return {
      ...target,
      label: override?.label ?? target.label,
      ...(description === undefined ? {} : { description }),
      ...(optionLabels === undefined || target.options === undefined
        ? {}
        : {
            options: target.options.map((option) => ({
              ...option,
              label: optionLabels[option.value] ?? option.label,
            })),
          }),
    };
  };

  const renderField = (
    field: AdminPluginConfigField,
    value: FieldValue,
    error: string | undefined,
    onChange: (next: FieldValue) => void,
    scope: Record<string, FieldValue>,
    errorPrefix: string,
  ) => {
    const resolved = resolveField(field);

    const wide = resolved.type === 'monitors' || resolved.type === 'textarea';
    return (
      <div key={resolved.key} className={wide ? 'md:col-span-2' : undefined}>
        <ConfigFieldControl
          pluginId={plugin.id}
          field={resolved}
          value={value}
          error={error}
          errors={fieldErrors}
          rowErrorPrefix={errorPrefix}
          contextValues={contextValuesFor(resolved, scope)}
          monitors={monitors}
          secretNames={plugin.secret_names}
          localizeField={resolveField}
          onChange={onChange}
          t={t}
        />
      </div>
    );
  };

  const sectionsFor = (fields: AdminPluginConfigField[]) =>
    SECTION_ORDER.map((section) => ({
      section,
      fields: fields.filter((field) => (field.section ?? 'general') === section),
    })).filter((entry) => entry.fields.length > 0);

  return (
    <div className="space-y-6">
      {settingsFields.length > 0 ? (
        <div>
          <div className="flex flex-wrap items-baseline gap-2">
            <h4 className="text-[13px] font-semibold text-ink">{t('plugins.settings_title')}</h4>
            <span className="text-[12px] text-ink-3">{t('plugins.settings_hint')}</span>
          </div>
          <div className="mt-3 grid gap-4 md:grid-cols-2">
            {settingsFields.map((field) =>
              renderField(
                field,
                settingsDraft[field.key],
                fieldErrors[`settings.${field.key}`],
                (value) => setSettingsDraft((current) => ({ ...current, [field.key]: value })),
                settingsDraft,
                'settings.',
              ),
            )}
          </div>
        </div>
      ) : null}

      {entryFields.length > 0 && plugin.entry_editing === 'monitorMenu' ? (
        <div>
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-[13px] font-semibold text-ink">{t('plugins.entries_title')}</h4>
            <span className="text-[12px] text-ink-3">
              {t('plugins.entries_configured', { count: entries.length })}
            </span>
          </div>
          <p className="mt-2 max-w-[720px] text-[12px] leading-5 text-ink-3">
            {t('plugins.entries_managed_in_menu')}
          </p>
          {entries.length === 0 ? (
            <p className="mt-3 text-[12px] text-ink-3">{t('plugins.entries_empty_in_menu')}</p>
          ) : (
            <ul className="mt-3 space-y-3">
              {entries.map((entry) => (
                <li key={entry.id} className="rounded-lg border border-line px-4 py-3">
                  <div className="flex items-start justify-between gap-3">
                    <dl className="grid min-w-0 gap-x-6 gap-y-1.5 text-[12px] sm:grid-cols-2">
                      {entryFields.map((field) => {
                        const text = formatStoredRuleValue(
                          resolveField(field),
                          entry.values[field.key],
                          monitors,
                          t,
                          optionLabelsByField[field.key] ?? {},
                        );
                        if (text === '') return null;
                        return (
                          <div key={field.key} className="flex min-w-0 gap-2">
                            <dt className="shrink-0 text-ink-3">{resolveField(field).label}</dt>
                            <dd className="min-w-0 break-words text-ink-2">{text}</dd>
                          </div>
                        );
                      })}
                    </dl>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={removeEntry.isPending}
                      onClick={() => removeEntry.mutate(entry.id)}
                    >
                      {t('plugins.entry_remove')}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : entryFields.length > 0 ? (
        <div>
          <div className="flex items-center justify-between gap-2">
            <h4 className="text-[13px] font-semibold text-ink">{t('plugins.entries_title')}</h4>
            <Button
              size="sm"
              variant="secondary"
              onClick={() =>
                setEntries((current) => [
                  ...current,
                  { id: crypto.randomUUID(), values: defaultsDraft(entryFields) },
                ])
              }
            >
              {t('plugins.entry_add')}
            </Button>
          </div>
          {entries.length === 0 ? (
            <p className="mt-3 text-[12px] text-ink-3">{t('plugins.entries_empty')}</p>
          ) : (
            <div className="mt-3 space-y-4">
              {entries.map((entry, index) => (
                <div key={entry.id} className="rounded-lg border border-line">
                  <div className="flex items-center justify-between gap-2 border-b border-line px-4 py-2.5">
                    <span className="text-[12px] font-semibold uppercase tracking-[0.08em] text-ink-3">
                      {t('plugins.entry_label', { index: index + 1 })}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() =>
                        setEntries((current) => current.filter((item) => item.id !== entry.id))
                      }
                    >
                      {t('plugins.entry_remove')}
                    </Button>
                  </div>
                  <div className="space-y-5 px-4 py-4">
                    {sectionsFor(entryFields).map(({ section, fields }) => (
                      <div key={section}>
                        <h5 className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-3">
                          {t(SECTION_LABEL_KEY[section])}
                          {section !== 'general' && !plugin.hooks.includes(section) ? (
                            <span className="rounded-full bg-status-maintenance/10 px-2 py-0.5 text-[11px] font-medium normal-case tracking-normal text-status-maintenance">
                              {t('plugins.hook_missing')}
                            </span>
                          ) : null}
                        </h5>
                        <div className="mt-3 grid gap-4 md:grid-cols-2">
                          {fields.map((field) =>
                            renderField(
                              field,
                              entry.values[field.key],
                              fieldErrors[`${entry.id}.${field.key}`],
                              (value) =>
                                setEntries((current) =>
                                  current.map((item) =>
                                    item.id === entry.id
                                      ? { ...item, values: { ...item.values, [field.key]: value } }
                                      : item,
                                  ),
                                ),
                              entry.values,
                              `${entry.id}.`,
                            ),
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}

      {saveError ? <p className="text-[12px] text-status-down">{saveError}</p> : null}
      <div className="flex items-center justify-end gap-2">
        <Button size="sm" variant="ghost" disabled={!dirty} onClick={reset}>
          {t('plugins.config_reset')}
        </Button>
        <Button size="sm" disabled={!dirty || save.isPending} onClick={submit}>
          {save.isPending ? t('plugins.config_saving') : t('plugins.config_save')}
        </Button>
      </div>
    </div>
  );
}

export function PluginJobRow({ plugin, job }: { plugin: AdminPlugin; job: AdminPluginJob }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const cancel = useMutation({
    mutationFn: (jobId: number) => cancelAdminPluginJob(plugin.id, jobId),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ['admin-plugin-jobs', plugin.id] });
      void queryClient.invalidateQueries({ queryKey: PLUGINS_QUERY_KEY });
    },
  });

  return (
    <li className="flex flex-wrap items-start justify-between gap-3 border-t border-line px-4 py-3 first:border-t-0">
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant={JOB_STATUS_VARIANT[job.status]}>
            {t(JOB_STATUS_LABEL_KEY[job.status])}
          </Badge>
          <code className="truncate text-[12px] text-ink-2">{job.key}</code>
          {job.monitor_id !== null ? (
            <span className="text-[12px] text-ink-3">
              {job.monitor_name ?? `${t('plugins.job_monitor')} #${job.monitor_id}`}
            </span>
          ) : null}
        </div>
        {job.last_error ? (
          <p className="mt-1.5 break-words text-[12px] text-status-down">{job.last_error}</p>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-3 text-[12px] text-ink-3">
        {job.attempts > 0 ? (
          <span>
            {t('plugins.job_attempts')} {job.attempts}
          </span>
        ) : null}
        <span title={formatDateTime(job.due_at)}>
          {t('plugins.job_due')} {formatRelativeTime(job.due_at)}
        </span>
        {job.status === 'pending' ? (
          <Button
            size="sm"
            variant="secondary"
            disabled={cancel.isPending}
            onClick={() => cancel.mutate(job.id)}
          >
            {t('plugins.job_cancel')}
          </Button>
        ) : null}
      </div>
    </li>
  );
}
