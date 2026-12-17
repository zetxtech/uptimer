import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { fetchAdminPlugins, patchAdminPlugin } from '../api/client';
import type { AdminPlugin } from '../api/types';
import { useI18n } from '../app/I18nContext';
import { adminPluginDetailPath } from '../app/adminPaths';
import { AdminShell } from '../components/AdminShell';
import { EmptyState } from '../components/AdminSection';
import { PLUGINS_QUERY_KEY } from '../components/PluginConfigForm';
import { Button, Skeleton, cn } from '../components/ui';
import { formatRelativeTime } from '../utils/datetime';

/**
 * One card per plugin: what it is, whether it runs, and when it last did. Everything else —
 * configuration, entries, queued jobs — lives on the plugin's own page.
 */
function PluginListCard({ plugin }: { plugin: AdminPlugin }) {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();

  const localized = plugin.locales?.[locale];
  const name = localized?.name ?? plugin.name;
  const description = localized?.description ?? plugin.description;
  const queued = plugin.jobs.pending + plugin.jobs.running;

  const toggle = useMutation({
    mutationFn: (enabled: boolean) => patchAdminPlugin(plugin.id, { enabled }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: PLUGINS_QUERY_KEY }),
  });

  return (
    <div className="ui-panel ui-panel-hover flex flex-col rounded-xl border border-line">
      <Link
        to={adminPluginDetailPath(plugin.id)}
        className="flex min-w-0 flex-1 flex-col gap-3 p-4"
      >
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h2 className="truncate text-[15px] font-semibold text-ink">{name}</h2>
            <span
              className={cn(
                'rounded-full px-2 py-0.5 text-[11px] font-medium',
                plugin.enabled ? 'bg-status-up/10 text-status-up' : 'bg-surface-2 text-ink-3',
              )}
            >
              {plugin.enabled ? t('plugins.enabled') : t('plugins.disabled')}
            </span>
          </div>
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="h-4 w-4 shrink-0 text-ink-3"
            aria-hidden="true"
          >
            <path d="m9 5 7 7-7 7" />
          </svg>
        </div>

        <p className="line-clamp-3 text-[13px] leading-5 text-ink-2">{description}</p>

        <div className="mt-auto flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-ink-3">
          <span className="truncate">
            {t('plugins.version')} {plugin.version || '—'}
          </span>
          <span className="truncate">
            {t('plugins.last_run')}{' '}
            {plugin.last_run_at
              ? formatRelativeTime(plugin.last_run_at, locale)
              : t('plugins.never_run')}
          </span>
        </div>

        {queued > 0 ? (
          <p className="text-[12px] text-ink-3">
            {t('plugins.jobs_title')} {queued}
          </p>
        ) : null}

        {plugin.last_error ? (
          <p className="line-clamp-2 break-words rounded-lg bg-status-down/10 px-2.5 py-1.5 text-[12px] text-status-down">
            {t('plugins.last_error')}: {plugin.last_error}
          </p>
        ) : null}
      </Link>

      <div className="flex items-center justify-between gap-3 border-t border-line px-4 py-2.5">
        <label className="flex cursor-pointer items-center gap-2 text-[12px] text-ink-2">
          <input
            type="checkbox"
            className="ui-checkbox"
            checked={plugin.enabled}
            disabled={toggle.isPending}
            onChange={(event) => toggle.mutate(event.target.checked)}
          />
          {t('plugins.enabled')}
        </label>
        <Link
          to={adminPluginDetailPath(plugin.id)}
          className="text-[12px] font-medium text-accent hover:underline"
        >
          {t('plugins.configure')}
        </Link>
      </div>
    </div>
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
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {[0, 1, 2].map((index) => (
              <Skeleton key={index} className="h-[190px] rounded-xl" />
            ))}
          </div>
        ) : plugins.length === 0 ? (
          <EmptyState title={t('plugins.title')} description={t('plugins.empty')} />
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {plugins.map((plugin) => (
              <PluginListCard key={plugin.id} plugin={plugin} />
            ))}
          </div>
        )}
      </main>
    </AdminShell>
  );
}
