import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';

import {
  fetchAllAdminMonitors,
  loadPluginMonitorAction,
  runPluginMonitorAction,
} from '../api/client';
import type { AdminMonitor, AdminPluginConfigField, AdminPluginMonitorAction } from '../api/types';
import { useI18n } from '../app/I18nContext';
import { PublicDialog } from './PublicDialog';
import {
  ConfigFieldControl,
  draftFromConfig,
  draftToConfig,
  validateDraft,
  type FieldValue,
} from './PluginConfigForm';
import { Button, Skeleton } from './ui';

type MonitorLike = Pick<AdminMonitor, 'id' | 'name'>;

/** Applies the plugin's per-locale label/description overrides to one declared field. */
function resolveLocalizedField(
  field: AdminPluginConfigField,
  overrides:
    | Record<string, { label?: string; description?: string; options?: Record<string, string> }>
    | undefined,
): AdminPluginConfigField {
  const override = overrides?.[field.key];
  const description = override?.description ?? field.description;
  const optionLabels = override?.options;
  return {
    ...field,
    label: override?.label ?? field.label,
    ...(description === undefined ? {} : { description }),
    ...(optionLabels === undefined || field.options === undefined
      ? {}
      : {
          options: field.options.map((option) => ({
            ...option,
            label: optionLabels[option.value] ?? option.label,
          })),
        }),
  };
}

/**
 * The dialog a plugin action opens on a monitor (for example "configure DNS failover"): the
 * plugin declares the fields, the server supplies the current values, and the submitted values go
 * back to the plugin which saves them however it wants.
 */
export function PluginActionDialog({
  action,
  monitor,
  onClose,
  onSaved,
}: {
  action: AdminPluginMonitorAction;
  monitor: MonitorLike;
  onClose: () => void;
  onSaved: (message: string | undefined) => void;
}) {
  const { t, locale } = useI18n();
  const fields = useMemo(() => action.form?.fields ?? [], [action.form?.fields]);
  const [draft, setDraft] = useState<Record<string, FieldValue>>({});
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saveError, setSaveError] = useState<string | null>(null);

  const valuesQuery = useQuery({
    queryKey: ['plugin-action-values', action.plugin_id, action.key, monitor.id, locale],
    queryFn: () => loadPluginMonitorAction(action.plugin_id, action.key, monitor.id, locale),
    staleTime: 0,
  });

  useEffect(() => {
    if (valuesQuery.data === undefined) return;
    setDraft(draftFromConfig(fields, valuesQuery.data.values));
  }, [valuesQuery.data, fields]);

  const monitorsQuery = useQuery({
    queryKey: ['admin-monitors', 'all'],
    queryFn: () => fetchAllAdminMonitors(),
    enabled: fields.some((field) => field.type === 'monitor' || field.type === 'monitors'),
  });
  const monitors = (monitorsQuery.data?.monitors ?? []).map((item) => ({
    id: item.id,
    name: item.name,
  }));

  const save = useMutation({
    mutationFn: (values: Record<string, unknown>) =>
      runPluginMonitorAction(action.plugin_id, action.key, monitor.id, locale, values),
    onSuccess: (data) => {
      onSaved(data.message);
      onClose();
    },
    onError: (error) => setSaveError(error instanceof Error ? error.message : String(error)),
  });

  const submit = () => {
    const errors = validateDraft(fields, draft, t);
    setFieldErrors(errors);
    setSaveError(null);
    if (Object.keys(errors).length > 0) return;
    save.mutate(draftToConfig(fields, draft));
  };

  const localizedPlugin = action.plugin_locales?.[locale];
  const localizedAction = localizedPlugin?.actions?.[action.key];
  const title = localizedAction?.label ?? action.label;
  const submitLabel = localizedAction?.submitLabel ?? action.form?.submit_label ?? t('common.save');
  const localizedFields = localizedPlugin?.fields;

  if (action.panel) {
    const panel = valuesQuery.data?.panel;
    const rows = panel?.rows ?? [];
    const columns = panel?.columns ?? (rows[0] ? Object.keys(rows[0]) : []);
    const columnLabel = (key: string) =>
      action.plugin_locales?.[locale]?.actions?.[action.key]?.columns?.[key] ??
      action.panel?.columns?.[key] ??
      key;
    const description =
      action.plugin_locales?.[locale]?.actions?.[action.key]?.description ??
      action.panel.description;
    return (
      <PublicDialog
        label={title}
        onClose={onClose}
        panelClassName="w-[min(94vw,760px)] max-h-[86vh] overflow-y-auto"
      >
        <div className="p-5">
          <h2 className="text-[16px] font-semibold text-ink">{title}</h2>
          <p className="mt-1 text-[12px] text-ink-3">
            {action.plugin_name} · {monitor.name} #{monitor.id}
          </p>
          {description ? (
            <p className="mt-2 max-w-[640px] text-[13px] leading-5 text-ink-2">{description}</p>
          ) : null}

          {valuesQuery.isLoading ? (
            <div className="mt-4 space-y-2">
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
            </div>
          ) : valuesQuery.isError ? (
            <p className="mt-4 text-[13px] text-status-down">
              {valuesQuery.error instanceof Error
                ? valuesQuery.error.message
                : String(valuesQuery.error)}
            </p>
          ) : rows.length === 0 ? (
            <p className="mt-4 text-[13px] text-ink-3">{t('plugins.panel_empty')}</p>
          ) : (
            <div className="mt-4 overflow-x-auto rounded-lg border border-line">
              <table className="w-full text-left text-[12px]">
                <thead className="bg-surface-2 text-ink-3">
                  <tr>
                    {columns.map((column) => (
                      <th key={column} className="whitespace-nowrap px-3 py-2 font-medium">
                        {columnLabel(column)}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row, index) => (
                    <tr key={index} className="border-t border-line align-top">
                      {columns.map((column) => (
                        <td key={column} className="px-3 py-2 text-ink-2">
                          {row[column] === null || row[column] === undefined
                            ? '—'
                            : String(row[column])}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="mt-5 flex items-center justify-end">
            <Button size="sm" variant="secondary" onClick={onClose}>
              {t('common.close')}
            </Button>
          </div>
        </div>
      </PublicDialog>
    );
  }

  return (
    <PublicDialog
      label={title}
      onClose={onClose}
      panelClassName="w-[min(92vw,540px)] max-h-[86vh] overflow-y-auto"
    >
      <form
        noValidate
        className="p-5"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <h2 className="text-[16px] font-semibold text-ink">{title}</h2>
        <p className="mt-1 text-[12px] text-ink-3">
          {action.plugin_name} · {monitor.name} #{monitor.id}
        </p>

        {valuesQuery.isLoading ? (
          <div className="mt-4 space-y-3">
            <Skeleton className="h-10 w-full" />
            <Skeleton className="h-10 w-full" />
          </div>
        ) : (
          <div className="mt-4 grid gap-4">
            {fields.map((field) => (
              <ConfigFieldControl
                key={field.key}
                pluginId={action.plugin_id}
                field={resolveLocalizedField(field, localizedFields)}
                value={draft[field.key]}
                error={fieldErrors[field.key]}
                errors={fieldErrors}
                contextValues={Object.fromEntries(
                  (field.optionsContext ?? []).map((key) => [key, draft[key]]),
                )}
                monitors={monitors}
                secretNames={[]}
                localizeField={(target) => resolveLocalizedField(target, localizedFields)}
                onChange={(value) => setDraft((current) => ({ ...current, [field.key]: value }))}
                t={t}
              />
            ))}
          </div>
        )}

        {saveError ? (
          <p className="mt-3 break-words text-[12px] text-status-down">{saveError}</p>
        ) : null}

        <div className="mt-5 flex items-center justify-end gap-2">
          <Button size="sm" variant="secondary" type="button" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button size="sm" type="submit" disabled={save.isPending || valuesQuery.isLoading}>
            {save.isPending ? t('common.saving') : submitLabel}
          </Button>
        </div>
      </form>
    </PublicDialog>
  );
}
