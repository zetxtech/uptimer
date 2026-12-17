import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';

import { ADMIN_HEARTBEATS_PATH, adminMonitorDetailPath } from '../app/adminPaths';
import { useApplyServerLocaleSetting } from '../app/useApplyServerLocaleSetting';
import { useI18n } from '../app/I18nContext';
import {
  ApiError,
  createMonitor,
  deleteMonitor,
  fetchAllAdminMonitors,
  fetchAdminSettings,
  pauseMonitor,
  resumeMonitor,
} from '../api/client';
import type { AdminMonitor } from '../api/types';
import { AdminBreadcrumbs, AdminShell } from '../components/AdminShell';
import { AdminSearchField } from '../components/AdminResourceLists';
import { EmptyState } from '../components/AdminSection';
import { MenuItem, MenuSeparator, MonitorStatusIcon, RowMenu } from '../components/MonitorList';
import { MonitorForm } from '../components/MonitorForm';
import { Button, SkeletonRows, Toast, ToastStack, cn } from '../components/ui';
import { statusLabel } from '../i18n/labels';
import { formatRelativeTime } from '../utils/datetime';
import { heartbeatPingUrl } from '../utils/heartbeat';

const CONFIGURE_ICON =
  'M11 4.5a1 1 0 012 0l.2 1.1a6.6 6.6 0 011.6.7l.9-.6a1 1 0 011.4.4l1 1.7a1 1 0 01-.4 1.4l-1 .6a6.4 6.4 0 010 1.8l1 .6a1 1 0 01.4 1.4l-1 1.7a1 1 0 01-1.4.4l-.9-.6a6.6 6.6 0 01-1.6.7l-.2 1.1a1 1 0 01-2 0l-.2-1.1a6.6 6.6 0 01-1.6-.7l-.9.6a1 1 0 01-1.4-.4l-1-1.7a1 1 0 01.4-1.4l1-.6a6.4 6.4 0 010-1.8l-1-.6a1 1 0 01-.4-1.4l1-1.7a1 1 0 011.4-.4l.9.6a6.6 6.6 0 011.6-.7L11 4.5zM12 9a3 3 0 100 6 3 3 0 000-6z';
const COPY_ICON =
  'M8 8V5.5A1.5 1.5 0 019.5 4h9A1.5 1.5 0 0120 5.5v9a1.5 1.5 0 01-1.5 1.5H16M5.5 8h9A1.5 1.5 0 0116 9.5v9a1.5 1.5 0 01-1.5 1.5h-9A1.5 1.5 0 014 18.5v-9A1.5 1.5 0 015.5 8z';
const PAUSE_ICON = 'M8 5v14M16 5v14';
const PLAY_ICON = 'm7 4 13 8-13 8V4z';
const DELETE_ICON = 'M4 7h16M10 11v6m4-6v6M6 7l1 13h10l1-13M9 7V4h6v3';

function formatError(err: unknown): string | undefined {
  if (!err) return undefined;
  if (err instanceof ApiError) return `${err.code}: ${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}

function formatIntervalLabel(seconds: number): string {
  if (seconds % 86_400 === 0) return `${seconds / 86_400}d`;
  if (seconds % 3600 === 0) return `${seconds / 3600}h`;
  if (seconds % 60 === 0) return `${seconds / 60}m`;
  return `${seconds}s`;
}

export function AdminHeartbeats() {
  const { locale, t } = useI18n();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState('');
  const [groupCollapsed, setGroupCollapsed] = useState(false);
  const [introVisible, setIntroVisible] = useState(true);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [copyFailed, setCopyFailed] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const settingsQuery = useQuery({ queryKey: ['admin-settings'], queryFn: fetchAdminSettings });
  const monitorsQuery = useQuery({
    queryKey: ['admin-monitors', 'all'],
    queryFn: () => fetchAllAdminMonitors(),
  });

  const settings = settingsQuery.data?.settings;
  useApplyServerLocaleSetting(settings?.site_locale);
  const siteTitle = settings?.site_title?.trim() || 'Uptimer';

  useEffect(() => {
    document.title = `${siteTitle} · ${t('heartbeats.title')}`;
  }, [siteTitle, t]);

  const heartbeats = useMemo(
    () => (monitorsQuery.data?.monitors ?? []).filter((monitor) => monitor.type === 'heartbeat'),
    [monitorsQuery.data?.monitors],
  );
  const filteredHeartbeats = useMemo(() => {
    const query = search.trim().toLocaleLowerCase();
    if (!query) return heartbeats;
    return heartbeats.filter((monitor) =>
      [monitor.name, String(monitor.id), monitor.group_name ?? '']
        .join(' ')
        .toLocaleLowerCase()
        .includes(query),
    );
  }, [heartbeats, search]);

  const refreshHeartbeats = async () => {
    await queryClient.invalidateQueries({ queryKey: ['admin-monitors'] });
  };

  const createMut = useMutation({
    mutationFn: createMonitor,
    onSuccess: refreshHeartbeats,
  });
  const pauseMut = useMutation({
    mutationFn: pauseMonitor,
    onSuccess: refreshHeartbeats,
    onError: (error) => setActionError(formatError(error) ?? t('heartbeats.action_failed')),
  });
  const resumeMut = useMutation({
    mutationFn: resumeMonitor,
    onSuccess: refreshHeartbeats,
    onError: (error) => setActionError(formatError(error) ?? t('heartbeats.action_failed')),
  });
  const deleteMut = useMutation({
    mutationFn: deleteMonitor,
    onSuccess: refreshHeartbeats,
    onError: (error) => setActionError(formatError(error) ?? t('heartbeats.action_failed')),
  });

  const copyPingUrl = async (monitor: AdminMonitor) => {
    setCopyFailed(false);
    const url = heartbeatPingUrl(monitor.heartbeat_token);
    try {
      await navigator.clipboard.writeText(url);
      setCopiedId(monitor.id);
      window.setTimeout(
        () => setCopiedId((current) => (current === monitor.id ? null : current)),
        1500,
      );
    } catch {
      setCopiedId(null);
      setCopyFailed(true);
    }
  };

  const actionPending = pauseMut.isPending || resumeMut.isPending || deleteMut.isPending;

  if (creating) {
    return (
      <AdminShell
        active="heartbeats"
        layout="sidebar"
        workspaceHeader={
          <AdminBreadcrumbs
            items={[
              { label: t('heartbeats.title'), to: ADMIN_HEARTBEATS_PATH },
              { label: t('heartbeats.create') },
            ]}
          />
        }
      >
        <MonitorForm
          variant="page"
          showBreadcrumb={false}
          initialType="heartbeat"
          isLoading={createMut.isPending}
          error={createMut.error ? formatError(createMut.error) : undefined}
          onCancel={() => {
            createMut.reset();
            setCreating(false);
          }}
          onSubmit={(data) => createMut.mutate(data)}
        />
      </AdminShell>
    );
  }

  return (
    <AdminShell active="heartbeats" layout="sidebar">
      <main className="mx-auto w-full max-w-[1120px] ui-admin-page px-5 pb-12">
        <div className="flex flex-col gap-4 sm:flex-row sm:flex-wrap sm:items-start sm:justify-between">
          <div className="min-w-0">
            <h1 className="ui-page-title">{t('heartbeats.title')}</h1>
            <p className="mt-2 max-w-[46rem] ui-admin-description">{t('heartbeats.subtitle')}</p>
          </div>
          <div className="flex w-full min-w-0 flex-col gap-2 sm:ml-auto sm:w-auto sm:shrink-0 sm:flex-row sm:flex-nowrap sm:items-center">
            <AdminSearchField value={search} onChange={setSearch} label={t('heartbeats.search')} />
            <Button
              className="min-w-[104px] shrink-0 whitespace-nowrap"
              onClick={() => {
                createMut.reset();
                setCreating(true);
              }}
            >
              {t('heartbeats.create')}
            </Button>
          </div>
        </div>

        {introVisible ? (
          <section className="ui-panel mt-6 flex items-center gap-4 px-4 py-4 sm:px-5">
            <div className="grid h-[76px] w-[116px] shrink-0 place-items-center overflow-hidden rounded-lg bg-surface-2 text-ink-3">
              <svg className="h-9 w-20" viewBox="0 0 80 36" fill="none" aria-hidden>
                <path
                  d="M2 19h12l6-12 9 25 8-19 6 8h11l6-13 7 11h11"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                />
              </svg>
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="text-[14px] font-semibold text-ink">{t('heartbeats.intro_title')}</h2>
              <p className="mt-1 text-[13px] leading-5 text-ink-2">
                {t('heartbeats.intro_description')}
              </p>
              <span className="mt-2 inline-flex text-[11px] text-ink-3">
                {t('heartbeats.intro_duration')}
              </span>
            </div>
            <button
              type="button"
              onClick={() => setIntroVisible(false)}
              aria-label={t('common.close')}
              className="grid h-7 w-7 shrink-0 place-items-center rounded-md text-ink-3 transition-colors hover:bg-surface-2 hover:text-ink"
            >
              <svg
                className="h-4 w-4"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                aria-hidden
              >
                <path strokeLinecap="round" d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
          </section>
        ) : null}

        {settingsQuery.isError ? (
          <div
            role="alert"
            className="mt-4 flex flex-wrap items-center gap-3 text-[13px] text-status-down"
          >
            {t('admin_dashboard.failed_load_settings')}
            <Button
              size="sm"
              variant="secondary"
              disabled={settingsQuery.isFetching}
              onClick={() => void settingsQuery.refetch()}
            >
              {t('common.retry')}
            </Button>
          </div>
        ) : null}

        {monitorsQuery.isError ? (
          <div
            role="alert"
            className="ui-panel mt-5 flex flex-wrap items-center justify-between gap-3 px-4 py-3"
          >
            <div className="min-w-0 flex-1">
              <p className="text-[13px] font-medium text-status-down">
                {t('status_page.failed_load_data')}
              </p>
              <p className="mt-1 break-words text-[13px] text-ink-2">
                {formatError(monitorsQuery.error)}
              </p>
            </div>
            <Button
              variant="secondary"
              onClick={() => void monitorsQuery.refetch()}
              disabled={monitorsQuery.isFetching}
              aria-busy={monitorsQuery.isFetching}
            >
              {t('common.retry')}
            </Button>
          </div>
        ) : null}

        {monitorsQuery.isLoading ? (
          <div className="ui-panel mt-5 overflow-hidden">
            <div className="border-b border-line px-4 py-3 text-[13px] font-medium text-ink-2">
              {t('heartbeats.group_title')}
            </div>
            <SkeletonRows
              className="divide-y divide-line-soft"
              rows={3}
              rowClassName="flex items-center gap-4 px-4 py-4"
              cells={['h-5 w-40', 'w-24', 'ml-auto w-12']}
            />
          </div>
        ) : heartbeats.length === 0 ? (
          !monitorsQuery.isError && (
            <EmptyState
              icon="pulse"
              className="mt-8"
              title={t('heartbeats.empty_title')}
              description={t('heartbeats.empty_help')}
              action={
                <Button
                  onClick={() => {
                    createMut.reset();
                    setCreating(true);
                  }}
                >
                  {t('heartbeats.create')}
                </Button>
              }
            />
          )
        ) : filteredHeartbeats.length === 0 ? (
          <EmptyState
            icon="pulse"
            className="mt-8"
            title={t('heartbeats.no_results')}
            description={t('heartbeats.no_results_help')}
          />
        ) : (
          <section className="ui-panel mt-6 overflow-hidden">
            <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
              <button
                type="button"
                onClick={() => setGroupCollapsed((previous) => !previous)}
                aria-expanded={!groupCollapsed}
                className="flex min-w-0 items-center gap-2 text-left"
              >
                <svg
                  className={cn(
                    'h-4 w-4 shrink-0 text-ink-3 transition-transform',
                    groupCollapsed && '-rotate-90',
                  )}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  aria-hidden
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="m6 9 6 6 6-6" />
                </svg>
                <span className="text-[13px] font-semibold text-ink">
                  {t('heartbeats.group_title')}
                </span>
                <span className="text-[12px] text-ink-3">{filteredHeartbeats.length}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  createMut.reset();
                  setCreating(true);
                }}
                className="ui-icon-btn"
                aria-label={t('heartbeats.create')}
                title={t('heartbeats.create')}
              >
                <svg
                  className="h-4 w-4"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  aria-hidden
                >
                  <path strokeLinecap="round" d="M12 5v14M5 12h14" />
                </svg>
              </button>
            </div>

            {!groupCollapsed ? (
              <div className="divide-y divide-line-soft">
                {filteredHeartbeats.map((monitor) => {
                  const lastActivityAt = monitor.last_heartbeat_at ?? monitor.created_at;
                  const stateText =
                    monitor.status === 'unknown' && monitor.last_heartbeat_at === null
                      ? t('heartbeats.pending')
                      : statusLabel(monitor.status, t);
                  const lastActivity = formatRelativeTime(lastActivityAt, locale);
                  const menuLabel = t('heartbeats.row_menu');

                  return (
                    <div
                      key={monitor.id}
                      className="flex min-w-0 items-center gap-3 px-4 py-3.5 transition-colors hover:bg-surface-2/50 sm:gap-4"
                    >
                      <MonitorStatusIcon status={monitor.status} />
                      <div className="min-w-0 flex-1">
                        <Link
                          to={adminMonitorDetailPath(monitor.id)}
                          className="block truncate text-[14px] font-semibold text-ink hover:underline"
                        >
                          {monitor.name}
                        </Link>
                        <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 text-[12px] text-ink-2">
                          <span>{stateText}</span>
                          <span className="text-ink-3">·</span>
                          <span>{lastActivity}</span>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-3">
                        <span className="inline-flex items-center gap-1.5 text-[12px] tabular-nums text-ink-2">
                          <svg
                            className="h-3.5 w-3.5 text-ink-3"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.6"
                            aria-hidden
                          >
                            <circle cx="12" cy="12" r="8.5" />
                            <path strokeLinecap="round" strokeLinejoin="round" d="M12 7v5l3 2" />
                          </svg>
                          {formatIntervalLabel(monitor.interval_sec)}
                        </span>
                        <RowMenu label={menuLabel}>
                          {(close) => (
                            <>
                              <MenuItem
                                icon={CONFIGURE_ICON}
                                onClick={() => {
                                  close();
                                  navigate(adminMonitorDetailPath(monitor.id));
                                }}
                              >
                                {t('heartbeats.configure')}
                              </MenuItem>
                              <MenuItem
                                icon={COPY_ICON}
                                onClick={() => {
                                  close();
                                  void copyPingUrl(monitor);
                                }}
                              >
                                {copiedId === monitor.id
                                  ? t('common.copied')
                                  : t('heartbeats.copy_ping_url')}
                              </MenuItem>
                              <MenuSeparator />
                              <MenuItem
                                icon={monitor.status === 'paused' ? PLAY_ICON : PAUSE_ICON}
                                disabled={actionPending}
                                onClick={() => {
                                  close();
                                  setActionError(null);
                                  if (monitor.status === 'paused') resumeMut.mutate(monitor.id);
                                  else pauseMut.mutate(monitor.id);
                                }}
                              >
                                {monitor.status === 'paused'
                                  ? t('common.resume')
                                  : t('common.pause')}
                              </MenuItem>
                              <MenuSeparator />
                              <MenuItem
                                icon={DELETE_ICON}
                                tone="danger"
                                disabled={actionPending}
                                onClick={() => {
                                  close();
                                  if (window.confirm(t('heartbeats.remove_confirm'))) {
                                    setActionError(null);
                                    deleteMut.mutate(monitor.id);
                                  }
                                }}
                              >
                                {t('common.delete')}
                              </MenuItem>
                            </>
                          )}
                        </RowMenu>
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : null}
          </section>
        )}

        {heartbeats.length > 0 ? (
          <p className="mt-3 text-[12px] text-ink-3">{t('heartbeats.hint')}</p>
        ) : null}
      </main>
      <ToastStack>
        {copyFailed ? (
          <Toast
            tone="danger"
            title={t('common.copy_failed')}
            onClose={() => setCopyFailed(false)}
            closeLabel={t('common.close')}
          />
        ) : null}
        {actionError ? (
          <Toast
            tone="danger"
            title={actionError}
            onClose={() => setActionError(null)}
            closeLabel={t('common.close')}
          />
        ) : null}
      </ToastStack>
    </AdminShell>
  );
}
