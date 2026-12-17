import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import {
  cancelAdminPluginJob,
  fetchAdminPluginJobs,
  fetchAdminPluginOptions,
  fetchAdminPlugins,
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
import { AdminShell } from '../components/AdminShell';
import { EmptyState } from '../components/AdminSection';
import { Badge, Button, INPUT_CLASS, Skeleton, cn } from '../components/ui';
import { formatDateTime, formatRelativeTime } from '../utils/datetime';
import type { MessageKey } from '../i18n/messages';

const PLUGINS_QUERY_KEY = ['admin-plugins'] as const;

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

type RowValue = { id: string; values: Record<string, FieldValue> };
type FieldValue = string | number | boolean | Array<number | string> | RowValue[] | undefined;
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

function draftFromConfig(
  fields: AdminPluginConfigField[],
  config: unknown,
): Record<string, FieldValue> {
  return Object.fromEntries(
    fields.map((field) => [field.key, fieldValueFromConfig(field, config)]),
  );
}

function defaultsDraft(fields: AdminPluginConfigField[]): Record<string, FieldValue> {
  return Object.fromEntries(fields.map((field) => [field.key, fieldDefaultValue(field)]));
}

function monitorListOf(value: FieldValue): Array<number | string> {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (item): item is number | string => typeof item === 'number' || typeof item === 'string',
  );
}

function validateDraft(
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

function draftToConfig(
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

function ConfigFieldControl({
  pluginId,
  field,
  value,
  error,
  contextValues,
  monitors,
  secretNames,
  onChange,
  t,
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
          <select
            id={`field-${field.key}`}
            aria-describedby={describedBy}
            className={cn(INPUT_CLASS, 'pr-8')}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => onChange(event.target.value)}
          >
            {!isFieldRequired(field) ? <option value="" /> : null}
            {(hasDynamic
              ? dynamicOptions.map((option) => ({ ...option }))
              : (field.options ?? [])
            ).map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </select>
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
          <select
            id={`field-${field.key}`}
            aria-describedby={describedBy}
            className={cn(INPUT_CLASS, 'pr-8')}
            value={typeof value === 'string' ? value : ''}
            onChange={(event) => onChange(event.target.value)}
          >
            <option value="">{t('plugins.select_monitor')}</option>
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
          </select>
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

function entriesFromConfig(
  fields: AdminPluginConfigField[],
  entries: AdminPluginConfigEntry[],
): EntryDraft[] {
  return entries.map((entry) => ({ id: entry.id, values: draftFromConfig(fields, entry) }));
}

function PluginConfigForm({ plugin }: { plugin: AdminPlugin }) {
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

  const savedSnapshot = useMemo(
    () =>
      JSON.stringify({
        settings: draftFromConfig(settingsFields, plugin.config.settings),
        entries: entriesFromConfig(entryFields, plugin.config.entries),
      }),
    [settingsFields, entryFields, plugin.config],
  );
  const dirty = JSON.stringify({ settings: settingsDraft, entries }) !== savedSnapshot;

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

  const renderField = (
    field: AdminPluginConfigField,
    value: FieldValue,
    error: string | undefined,
    onChange: (next: FieldValue) => void,
    scope: Record<string, FieldValue>,
    errorPrefix: string,
  ) => {
    const localized = localizedFields?.[field.key];
    const description = localized?.description ?? field.description;
    const resolved: AdminPluginConfigField = {
      ...field,
      label: localized?.label ?? field.label,
      ...(description === undefined ? {} : { description }),
    };

    if (resolved.type === 'rows') {
      const rows = Array.isArray(value) ? (value as RowValue[]) : [];
      const rowFields = resolved.rowFields ?? [];
      return (
        <div key={resolved.key} className="md:col-span-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <span className="block text-[13px] font-medium text-ink">
                {resolved.label}
                {isFieldRequired(resolved) ? (
                  <span className="ml-1 text-status-down">*</span>
                ) : null}
              </span>
              {resolved.description ? (
                <span className="mt-0.5 block text-[12px] leading-5 text-ink-3">
                  {resolved.description}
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
                    {rowFields.map((rowField) =>
                      renderField(
                        rowField,
                        row.values[rowField.key],
                        fieldErrors[`${errorPrefix}${resolved.key}.${index}.${rowField.key}`],
                        (next) =>
                          onChange(
                            rows.map((item) =>
                              item.id === row.id
                                ? { ...item, values: { ...item.values, [rowField.key]: next } }
                                : item,
                            ),
                          ),
                        row.values,
                        `${errorPrefix}${resolved.key}.${index}.`,
                      ),
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
          {error ? <p className="mt-1 text-[12px] text-status-down">{error}</p> : null}
        </div>
      );
    }

    const wide = resolved.type === 'monitors' || resolved.type === 'textarea';
    return (
      <div key={resolved.key} className={wide ? 'md:col-span-2' : undefined}>
        <ConfigFieldControl
          pluginId={plugin.id}
          field={resolved}
          value={value}
          error={error}
          contextValues={contextValuesFor(resolved, scope)}
          monitors={monitors}
          secretNames={plugin.secret_names}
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

      {entryFields.length > 0 ? (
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

function PluginJobRow({ plugin, job }: { plugin: AdminPlugin; job: AdminPluginJob }) {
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

function PluginCard({ plugin }: { plugin: AdminPlugin }) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const [jobsOpen, setJobsOpen] = useState(false);

  const localized = plugin.locales?.[locale];
  const name = localized?.name ?? plugin.name;
  const description = localized?.description ?? plugin.description;

  const toggle = useMutation({
    mutationFn: (enabled: boolean) => patchAdminPlugin(plugin.id, { enabled }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: PLUGINS_QUERY_KEY }),
  });

  const jobsQuery = useQuery({
    queryKey: ['admin-plugin-jobs', plugin.id],
    queryFn: () => fetchAdminPluginJobs(plugin.id),
    enabled: jobsOpen,
  });

  return (
    <section className="ui-panel rounded-xl border border-line">
      <div className="flex flex-wrap items-start justify-between gap-4 px-4 py-4 sm:px-5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[15px] font-semibold text-ink">{name}</h2>
            <span
              className={cn(
                'rounded-full px-2 py-0.5 text-[11px] font-medium',
                plugin.enabled ? 'bg-status-up/10 text-status-up' : 'bg-surface-2 text-ink-3',
              )}
            >
              {plugin.enabled ? t('plugins.enabled') : t('plugins.disabled')}
            </span>
            {plugin.version ? (
              <span className="text-[11px] text-ink-3">
                {t('plugins.version')} {plugin.version}
              </span>
            ) : null}
          </div>
          <p className="mt-1.5 max-w-[720px] text-[13px] leading-5 text-ink-2">{description}</p>
          <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px] text-ink-3">
            <span>
              {t('plugins.hooks')}: {plugin.hooks.join(', ')}
            </span>
            <span>
              {t('plugins.last_run')}:{' '}
              {plugin.last_run_at
                ? formatRelativeTime(plugin.last_run_at, locale)
                : t('plugins.never_run')}
            </span>
            <span className="font-mono">{plugin.id}</span>
          </div>
          {plugin.last_error ? (
            <p className="mt-2 break-words rounded-lg bg-status-down/10 px-2.5 py-1.5 text-[12px] text-status-down">
              {t('plugins.last_error')}: {plugin.last_error}
            </p>
          ) : null}
        </div>
        <label className="flex shrink-0 cursor-pointer items-center gap-2 text-[13px] text-ink-2">
          <input
            type="checkbox"
            className="ui-checkbox"
            checked={plugin.enabled}
            disabled={toggle.isPending}
            onChange={(event) => toggle.mutate(event.target.checked)}
          />
          {t('plugins.enabled')}
        </label>
      </div>

      {plugin.settings_fields.length > 0 || plugin.entry_fields.length > 0 ? (
        <div className="border-t border-line px-4 py-4 sm:px-5">
          <PluginConfigForm plugin={plugin} />
        </div>
      ) : null}

      <div className="border-t border-line px-4 py-3 sm:px-5">
        <div className="flex items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold text-ink">
            {t('plugins.jobs_title')}
            {plugin.jobs.total > 0 ? (
              <span className="ml-2 text-[12px] font-normal text-ink-3">
                {plugin.jobs.pending + plugin.jobs.running} · {plugin.jobs.total}
              </span>
            ) : null}
          </h3>
          <Button size="sm" variant="ghost" onClick={() => setJobsOpen((open) => !open)}>
            {jobsOpen ? t('plugins.jobs_hide') : t('plugins.jobs_show')}
          </Button>
        </div>
        {jobsOpen ? (
          jobsQuery.isLoading ? (
            <div className="mt-3 space-y-2">
              <Skeleton className="h-10 w-full" />
              <Skeleton className="h-10 w-full" />
            </div>
          ) : (jobsQuery.data?.jobs.length ?? 0) === 0 ? (
            <p className="mt-3 text-[12px] text-ink-3">{t('plugins.jobs_empty')}</p>
          ) : (
            <ul className="mt-3 overflow-hidden rounded-lg border border-line">
              {jobsQuery.data?.jobs.map((job) => (
                <PluginJobRow key={job.id} plugin={plugin} job={job} />
              ))}
            </ul>
          )
        ) : null}
      </div>
    </section>
  );
}

export function AdminPlugins() {
  const { t } = useI18n();
  const pluginsQuery = useQuery({ queryKey: PLUGINS_QUERY_KEY, queryFn: fetchAdminPlugins });
  const plugins = pluginsQuery.data?.plugins ?? [];
  const enabledCount = plugins.filter((plugin) => plugin.enabled).length;

  return (
    <AdminShell active="plugins" layout="sidebar">
      <main className="mx-auto min-w-0 w-full max-w-[1280px] space-y-8 px-4 pb-14 pt-7 sm:px-7 lg:px-10">
        <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0">
            <div className="mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-3">
              <span>{t('plugins.title')}</span>
              <span aria-hidden="true" className="h-1 w-1 rounded-full bg-ink-3" />
              <span>
                {enabledCount}/{plugins.length} {t('plugins.enabled_count')}
              </span>
            </div>
            <h1 className="text-[26px] font-semibold leading-tight tracking-[-0.035em] text-ink sm:text-[30px]">
              {t('plugins.title')}
            </h1>
            <p className="mt-2 max-w-[720px] text-[13px] leading-5 text-ink-2">
              {t('plugins.subtitle')}
            </p>
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={pluginsQuery.isFetching}
            onClick={() => void pluginsQuery.refetch()}
          >
            {t('common.refresh')}
          </Button>
        </header>

        {pluginsQuery.isLoading ? (
          <div className="space-y-4">
            <Skeleton className="h-52 w-full" />
            <Skeleton className="h-52 w-full" />
          </div>
        ) : plugins.length === 0 ? (
          <EmptyState title={t('plugins.title')} description={t('plugins.empty')} />
        ) : (
          <div className="space-y-4">
            {plugins.map((plugin) => (
              <PluginCard key={plugin.id} plugin={plugin} />
            ))}
          </div>
        )}
      </main>
    </AdminShell>
  );
}
