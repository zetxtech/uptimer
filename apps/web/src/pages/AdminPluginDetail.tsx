import { useEffect } from 'react';
import { Link, useParams } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { fetchAdminPluginJobs, fetchAdminPlugins, patchAdminPlugin } from '../api/client';
import { useI18n } from '../app/I18nContext';
import { ADMIN_PLUGINS_PATH } from '../app/adminPaths';
import { AdminShell } from '../components/AdminShell';
import { EmptyState } from '../components/AdminSection';
import { PLUGINS_QUERY_KEY, PluginConfigForm, PluginJobRow } from '../components/PluginConfigForm';
import { Button, Skeleton, cn } from '../components/ui';
import { formatRelativeTime } from '../utils/datetime';

/** Everything about one plugin: configuration, rules, and the jobs it queued. */
export function AdminPluginDetail() {
  const { t, locale } = useI18n();
  const { pluginId } = useParams<{ pluginId: string }>();
  const queryClient = useQueryClient();

  const pluginsQuery = useQuery({ queryKey: PLUGINS_QUERY_KEY, queryFn: fetchAdminPlugins });
  const plugin = pluginsQuery.data?.plugins.find((item) => item.id === pluginId);

  const jobsQuery = useQuery({
    queryKey: ['admin-plugin-jobs', pluginId ?? ''],
    queryFn: () => fetchAdminPluginJobs(pluginId ?? ''),
    enabled: plugin !== undefined,
  });

  const toggle = useMutation({
    mutationFn: (enabled: boolean) => patchAdminPlugin(pluginId ?? '', { enabled }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: PLUGINS_QUERY_KEY }),
  });

  const localized = plugin?.locales?.[locale];
  const name = localized?.name ?? plugin?.name ?? t('plugins.title');

  useEffect(() => {
    document.title = plugin
      ? `${localized?.name ?? plugin.name} · ${t('plugins.title')}`
      : t('plugins.title');
  }, [plugin, localized?.name, t]);

  const jobs = jobsQuery.data?.jobs ?? [];

  return (
    <AdminShell active="plugins" layout="sidebar">
      <main className="mx-auto min-w-0 w-full max-w-[1024px] space-y-6 px-4 pb-14 pt-7 sm:px-7 lg:px-10">
        <nav className="flex items-center gap-1.5 text-[12px] text-ink-3">
          <Link to={ADMIN_PLUGINS_PATH} className="hover:text-ink-2 hover:underline">
            {t('plugins.title')}
          </Link>
          <span aria-hidden="true">/</span>
          <span className="truncate text-ink-2">{name}</span>
        </nav>

        {pluginsQuery.isLoading ? (
          <>
            <Skeleton className="h-8 w-64" />
            <Skeleton className="h-72 w-full rounded-xl" />
          </>
        ) : plugin === undefined ? (
          <EmptyState
            title={t('plugins.not_found')}
            description={pluginId ?? ''}
            action={
              <Link to={ADMIN_PLUGINS_PATH}>
                <Button size="sm" variant="secondary">
                  {t('plugins.back')}
                </Button>
              </Link>
            }
          />
        ) : (
          <>
            <header className="flex flex-col gap-4 sm:flex-row sm:items-start sm:justify-between">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-[24px] font-semibold leading-tight tracking-[-0.035em] text-ink sm:text-[28px]">
                    {name}
                  </h1>
                  <span
                    className={cn(
                      'rounded-full px-2 py-0.5 text-[11px] font-medium',
                      plugin.enabled ? 'bg-status-up/10 text-status-up' : 'bg-surface-2 text-ink-3',
                    )}
                  >
                    {plugin.enabled ? t('plugins.enabled') : t('plugins.disabled')}
                  </span>
                  {plugin.version ? (
                    <span className="text-[12px] text-ink-3">
                      {t('plugins.version')} {plugin.version}
                    </span>
                  ) : null}
                </div>
                <p className="mt-2 max-w-[720px] text-[13px] leading-5 text-ink-2">
                  {localized?.description ?? plugin.description}
                </p>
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
            </header>

            {plugin.last_error ? (
              <p className="break-words rounded-lg bg-status-down/10 px-3 py-2 text-[12px] text-status-down">
                {t('plugins.last_error')}: {plugin.last_error}
              </p>
            ) : null}

            {plugin.settings_fields.length > 0 || plugin.entry_fields.length > 0 ? (
              <section className="ui-panel rounded-xl border border-line p-4 sm:p-5">
                <PluginConfigForm plugin={plugin} />
              </section>
            ) : null}

            <section className="ui-panel rounded-xl border border-line">
              <div className="flex items-center justify-between gap-2 px-4 py-3 sm:px-5">
                <h2 className="text-[13px] font-semibold text-ink">
                  {t('plugins.jobs_title')}
                  {plugin.jobs.total > 0 ? (
                    <span className="ml-2 text-[12px] font-normal text-ink-3">
                      {plugin.jobs.pending + plugin.jobs.running} · {plugin.jobs.total}
                    </span>
                  ) : null}
                </h2>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={jobsQuery.isFetching}
                  onClick={() => void jobsQuery.refetch()}
                >
                  {t('common.refresh')}
                </Button>
              </div>
              {jobsQuery.isLoading ? (
                <div className="space-y-2 px-4 pb-4 sm:px-5">
                  <Skeleton className="h-10 w-full" />
                  <Skeleton className="h-10 w-full" />
                </div>
              ) : jobs.length === 0 ? (
                <p className="border-t border-line px-4 py-4 text-[12px] text-ink-3 sm:px-5">
                  {t('plugins.jobs_empty')}
                </p>
              ) : (
                <ul className="overflow-hidden border-t border-line">
                  {jobs.map((job) => (
                    <PluginJobRow key={job.id} plugin={plugin} job={job} />
                  ))}
                </ul>
              )}
            </section>
          </>
        )}
      </main>
    </AdminShell>
  );
}
