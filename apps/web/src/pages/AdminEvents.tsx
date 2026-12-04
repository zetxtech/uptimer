import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useInfiniteQuery, useQuery } from '@tanstack/react-query';

import { adminEventDetailPath, adminMonitorDetailPath } from '../app/adminPaths';
import { useApplyServerLocaleSetting } from '../app/useApplyServerLocaleSetting';
import { useI18n } from '../app/I18nContext';
import { fetchAdminEvents, fetchAdminSettings } from '../api/client';
import type { MonitorEvent } from '../api/types';
import { AdminPageHeader, AdminShell } from '../components/AdminShell';
import { AdminSearchField } from '../components/AdminResourceLists';
import { IncidentStatusMark } from '../components/IncidentStatusMark';
import { MenuItem, RowMenu } from '../components/MonitorList';
import { Select } from '../components/Select';
import { Button, SkeletonRows } from '../components/ui';
import { formatProseDuration, formatRelativeTime } from '../utils/datetime';
import { eventCauseLabel } from '../utils/eventCause';
import { useDebouncedValue } from '../utils/useDebouncedValue';

type EventStatusFilter = 'all' | 'open' | 'resolved';

function eventDurationSec(event: MonitorEvent, nowSec: number): number {
  return Math.max(0, (event.ended_at ?? nowSec) - event.started_at);
}

export function AdminEvents() {
  const { locale, t } = useI18n();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const monitorParam = Number(searchParams.get('monitor'));
  const monitorId = Number.isFinite(monitorParam) && monitorParam > 0 ? monitorParam : undefined;
  const [status, setStatus] = useState<EventStatusFilter>('all');
  const [search, setSearch] = useState('');
  const debouncedSearch = useDebouncedValue(search.trim(), 350);

  const settingsQuery = useQuery({ queryKey: ['admin-settings'], queryFn: fetchAdminSettings });
  const settings = settingsQuery.data?.settings;
  useApplyServerLocaleSetting(settings?.site_locale);
  const siteTitle = settings?.site_title?.trim() || 'Uptimer';

  const eventsQuery = useInfiniteQuery({
    queryKey: [
      'admin-events',
      { monitorId: monitorId ?? null, status, q: debouncedSearch || null },
    ],
    queryFn: ({ pageParam }) =>
      fetchAdminEvents({
        limit: 50,
        status,
        ...(monitorId ? { monitorId } : {}),
        ...(debouncedSearch ? { q: debouncedSearch } : {}),
        ...(pageParam === undefined ? {} : { cursor: pageParam }),
      }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (lastPage) => lastPage.next_cursor ?? undefined,
    placeholderData: keepPreviousData,
  });

  useEffect(() => {
    document.title = `${siteTitle} · ${t('events.title')}`;
  }, [siteTitle, t]);

  const nowSec = Date.now() / 1000;
  const events = useMemo(
    () => eventsQuery.data?.pages.flatMap((page) => page.events) ?? [],
    [eventsQuery.data?.pages],
  );
  const monitorName = events.length > 0 && monitorId !== undefined ? events[0]?.monitor_name : null;

  return (
    <AdminShell active="events" layout="sidebar">
      <main className="ui-admin-page ui-monitor-page mx-auto w-full max-w-[90rem] px-5 pb-10 pt-16 sm:px-8 lg:px-12">
        {eventsQuery.isFetching && !eventsQuery.isFetchingNextPage ? (
          <div className="ui-admin-loading-bar" role="status" aria-label={t('common.loading')} />
        ) : null}
        <AdminPageHeader
          title={t('events.title')}
          className="ui-monitor-page-header"
          search={
            <AdminSearchField value={search} onChange={setSearch} label={t('events.search')} />
          }
          actions={
            <div className="ui-event-filter">
              <Select
                className="ui-select"
                value={status}
                aria-label={t('events.filter_state')}
                onChange={(next) => setStatus(next as EventStatusFilter)}
              >
                <option value="all">{t('events.filter_all')}</option>
                <option value="open">{t('events.filter_open')}</option>
                <option value="resolved">{t('events.filter_resolved')}</option>
              </Select>
            </div>
          }
        />

        {monitorId !== undefined ? (
          <div className="mt-4 flex flex-wrap items-center gap-2 text-[13px] text-ink-2">
            <span>{t('events.filtered_by_monitor')}</span>
            <span className="font-medium text-ink">{monitorName ?? `#${monitorId}`}</span>
            <Button
              size="sm"
              variant="secondary"
              onClick={() => setSearchParams({}, { replace: true })}
            >
              {t('events.clear_filter')}
            </Button>
          </div>
        ) : null}

        {eventsQuery.isError ? (
          <div
            role="alert"
            className="ui-panel mt-10 flex flex-wrap items-center justify-between gap-3 px-4 py-3"
          >
            <span className="text-[13px] text-status-down">{t('events.load_failed')}</span>
            <Button
              variant="secondary"
              size="sm"
              disabled={eventsQuery.isFetching}
              onClick={() => void eventsQuery.refetch()}
            >
              {t('common.retry')}
            </Button>
          </div>
        ) : eventsQuery.isLoading ? (
          <SkeletonRows
            className="ui-event-list mt-10 overflow-hidden"
            rows={6}
            rowClassName="ui-event-row"
            cells={['w-56', 'ml-auto h-5 w-5']}
          />
        ) : events.length === 0 ? (
          <p className="ui-panel mt-10 px-4 py-10 text-center text-[13px] text-ink-3">
            {debouncedSearch || status !== 'all' || monitorId !== undefined
              ? t('events.empty_search')
              : t('events.empty')}
          </p>
        ) : (
          <div className="ui-event-list mt-10">
            <div className="ui-event-row ui-event-head">
              <div className="ui-event-row-content">
                <span>{t('events.col_event')}</span>
                <span className="ui-event-duration">{t('events.col_duration')}</span>
                <span className="ui-event-state">{t('events.col_state')}</span>
              </div>
              <RowMenu label={t('common.actions')}>
                {(close) => (
                  <MenuItem
                    icon="M20 7v5h-5M4 17v-5h5M5.5 9a7 7 0 0 1 12-4L20 12M4 12l2.5 7a7 7 0 0 0 12-4"
                    disabled={eventsQuery.isFetching}
                    onClick={() => {
                      close();
                      void eventsQuery.refetch();
                    }}
                  >
                    {t('common.refresh')}
                  </MenuItem>
                )}
              </RowMenu>
            </div>
            <div className="divide-y divide-line">
              {events.map((event) => {
                const open = event.ended_at === null;
                const cause = eventCauseLabel(event, [], t);
                const title = event.title?.trim() || event.monitor_name;
                const stateLabel = open ? t('events.state_open') : t('events.state_resolved');
                return (
                  <div key={event.id} className="ui-event-row">
                    <Link to={adminEventDetailPath(event.id)} className="ui-event-row-content">
                      <div className="ui-event-main flex min-w-0 items-start gap-3">
                        <IncidentStatusMark resolved={!open} label={stateLabel} />
                        <div className="min-w-0">
                          <span className="ui-incident-name block truncate" title={title}>
                            {title}
                          </span>
                          <div className="ui-incident-row-state truncate text-ink-2" title={cause}>
                            {cause}
                          </div>
                          <div className="ui-incident-row-meta">
                            {t('events.started')} {formatRelativeTime(event.started_at, locale)}
                          </div>
                          {title !== event.monitor_name ? (
                            <div
                              className="ui-incident-row-meta truncate"
                              title={event.monitor_name}
                            >
                              {event.monitor_name}
                            </div>
                          ) : null}
                        </div>
                      </div>
                      <div className="ui-event-duration tabular-nums">
                        {formatProseDuration(eventDurationSec(event, nowSec), locale, true)}
                      </div>
                      <div className="ui-event-state" data-open={open}>
                        {stateLabel}
                      </div>
                    </Link>
                    <RowMenu label={t('common.actions')}>
                      {(close) => (
                        <>
                          <MenuItem
                            icon="M8 5h8l3 3v11H5V5h3m7 0v4h4M8 13h8M8 16h5"
                            onClick={() => {
                              close();
                              navigate(adminEventDetailPath(event.id));
                            }}
                          >
                            {t('incident_detail.details')}
                          </MenuItem>
                          <MenuItem
                            icon="M3 5h18v12H3zM8 21h8m-4-4v4"
                            onClick={() => {
                              close();
                              navigate(adminMonitorDetailPath(event.monitor_id));
                            }}
                          >
                            {t('events.view_monitor')}
                          </MenuItem>
                        </>
                      )}
                    </RowMenu>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {events.length > 0 && (eventsQuery.hasNextPage || eventsQuery.isFetchNextPageError) ? (
          <div className="mt-4 flex justify-center">
            <Button
              variant="secondary"
              disabled={eventsQuery.isFetchingNextPage}
              aria-busy={eventsQuery.isFetchingNextPage}
              onClick={() => void eventsQuery.fetchNextPage()}
            >
              {eventsQuery.isFetchingNextPage
                ? t('common.loading_ellipsis')
                : eventsQuery.isFetchNextPageError
                  ? t('common.retry')
                  : t('common.load_more')}
            </Button>
          </div>
        ) : null}
      </main>
    </AdminShell>
  );
}
