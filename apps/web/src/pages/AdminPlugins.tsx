import { useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import {
  cancelAdminPluginJob,
  fetchAdminPluginJobs,
  fetchAdminPlugins,
  patchAdminPlugin,
} from '../api/client';
import type { AdminPlugin, AdminPluginJob, AdminPluginJobStatus } from '../api/types';
import { useI18n } from '../app/I18nContext';
import type { MessageKey } from '../i18n/messages';
import { AdminShell } from '../components/AdminShell';
import { EmptyState } from '../components/AdminSection';
import { Badge, Button, Skeleton, TEXTAREA_CLASS, cn } from '../components/ui';
import { formatDateTime, formatRelativeTime } from '../utils/datetime';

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

function formatConfig(config: unknown): string {
  if (config === null || config === undefined) return '{}';
  try {
    return JSON.stringify(config, null, 2);
  } catch {
    return '{}';
  }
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
  const [configText, setConfigText] = useState(() => formatConfig(plugin.config));
  const [configError, setConfigError] = useState<string | null>(null);
  const [jobsOpen, setJobsOpen] = useState(false);

  const localized = plugin.locales?.[locale];
  const name = localized?.name ?? plugin.name;
  const description = localized?.description ?? plugin.description;
  const savedConfig = useMemo(() => formatConfig(plugin.config), [plugin.config]);
  const configDirty = configText !== savedConfig;

  const toggle = useMutation({
    mutationFn: (enabled: boolean) => patchAdminPlugin(plugin.id, { enabled }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: PLUGINS_QUERY_KEY }),
  });

  const saveConfig = useMutation({
    mutationFn: (config: unknown) => patchAdminPlugin(plugin.id, { config }),
    onSuccess: () => {
      setConfigError(null);
      void queryClient.invalidateQueries({ queryKey: PLUGINS_QUERY_KEY });
    },
    onError: (error) => setConfigError(error instanceof Error ? error.message : String(error)),
  });

  const jobsQuery = useQuery({
    queryKey: ['admin-plugin-jobs', plugin.id],
    queryFn: () => fetchAdminPluginJobs(plugin.id),
    enabled: jobsOpen,
  });

  const submitConfig = () => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(configText);
    } catch {
      setConfigError(t('plugins.config_invalid_json'));
      return;
    }
    saveConfig.mutate(parsed);
  };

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

      <div className="border-t border-line px-4 py-4 sm:px-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[13px] font-semibold text-ink">{t('plugins.config')}</h3>
          <div className="flex items-center gap-2">
            {plugin.default_config !== undefined ? (
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setConfigText(formatConfig(plugin.default_config));
                  setConfigError(null);
                }}
              >
                {t('plugins.config_reset')}
              </Button>
            ) : null}
            <Button
              size="sm"
              disabled={!configDirty || saveConfig.isPending}
              onClick={submitConfig}
            >
              {saveConfig.isPending ? t('plugins.config_saving') : t('plugins.config_save')}
            </Button>
          </div>
        </div>
        {plugin.config_hint ? (
          <p className="mt-2 whitespace-pre-wrap text-[12px] leading-5 text-ink-3">
            {plugin.config_hint}
          </p>
        ) : null}
        <textarea
          className={cn(TEXTAREA_CLASS, 'mt-2 min-h-[132px] font-mono text-[12.5px]')}
          value={configText}
          spellCheck={false}
          onChange={(event) => {
            setConfigText(event.target.value);
            setConfigError(null);
          }}
        />
        {configError ? <p className="mt-2 text-[12px] text-status-down">{configError}</p> : null}
      </div>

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
