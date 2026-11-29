import { useEffect, useSyncExternalStore } from 'react';

import {
  fetchAdminAnalyticsOverview,
  fetchAdminEvents,
  fetchAdminIncidents,
  fetchAdminMonitorAnalytics,
  fetchAdminMonitorOutages,
  fetchAdminMonitors,
  fetchAdminProbeHistory,
  fetchAdminProbes,
  fetchAdminSettings,
  fetchAllAdminMonitors,
  fetchHomepage,
  fetchMaintenanceWindows,
  fetchNotificationChannels,
  fetchNotificationDeliveries,
  fetchNotificationGroups,
  fetchPublicIncidents,
  fetchPublicMaintenanceWindows,
  fetchPublicUptimeOverview,
  fetchStatus,
} from '../api/client';
import type { AdminSettingsResponse } from '../api/types';
import { ADMIN_PATH } from './adminPaths';
import { useAuth } from './AuthContext';
import { queryClient } from './queryClient';
import { adminRouteModules, publicRouteModules } from './routeModules';
import { router } from './router';

type PreloadTask = () => Promise<unknown>;

function canPreload() {
  const connection = (
    navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }
  ).connection;
  return !connection?.saveData && !['slow-2g', '2g'].includes(connection?.effectiveType ?? '');
}

function scheduleIdle(callback: () => void) {
  if (typeof window.requestIdleCallback === 'function') {
    const id = window.requestIdleCallback(callback);
    return () => window.cancelIdleCallback(id);
  }
  const id = window.setTimeout(callback, 150);
  return () => window.clearTimeout(id);
}

function publicDataTasks(): PreloadTask[] {
  return [
    () => queryClient.prefetchQuery({ queryKey: ['homepage'], queryFn: fetchHomepage }),
    () =>
      queryClient.prefetchQuery({
        queryKey: ['public-incidents', 'resolved', undefined],
        queryFn: () => fetchPublicIncidents(20, undefined, { resolvedOnly: true }),
      }),
    () =>
      queryClient.prefetchQuery({
        queryKey: ['public-maintenance-windows', 'history', undefined],
        queryFn: () => fetchPublicMaintenanceWindows(20, undefined),
      }),
    () => queryClient.prefetchQuery({ queryKey: ['status'], queryFn: fetchStatus }),
  ];
}

function adminDataTasks(): PreloadTask[] {
  return [
    () => queryClient.prefetchQuery({ queryKey: ['admin-settings'], queryFn: fetchAdminSettings }),
    () =>
      queryClient.prefetchQuery({
        queryKey: ['admin-monitors', 'all'],
        queryFn: () => fetchAllAdminMonitors(),
      }),
    () =>
      queryClient.prefetchInfiniteQuery({
        queryKey: ['admin-events', { monitorId: null, status: 'all', q: null }],
        queryFn: ({ pageParam }) =>
          fetchAdminEvents({
            limit: 50,
            status: 'all',
            ...(pageParam === undefined ? {} : { cursor: pageParam }),
          }),
        initialPageParam: undefined as number | undefined,
        getNextPageParam: (page: Awaited<ReturnType<typeof fetchAdminEvents>>) =>
          page.next_cursor ?? undefined,
      }),
    () => queryClient.prefetchQuery({ queryKey: ['admin-probes'], queryFn: fetchAdminProbes }),
    async () => {
      const monitors = queryClient.getQueryData<Awaited<ReturnType<typeof fetchAllAdminMonitors>>>([
        'admin-monitors',
        'all',
      ]);
      const id = monitors?.monitors[0]?.id;
      if (id === undefined) return;
      const range =
        queryClient.getQueryData<AdminSettingsResponse>(['admin-settings'])?.settings
          .admin_default_monitor_range ?? '24h';
      await queryClient.prefetchQuery({
        queryKey: ['admin-monitor-analytics', id, range],
        queryFn: () => fetchAdminMonitorAnalytics(id, range),
      });
    },
    async () => {
      const id = queryClient.getQueryData<Awaited<ReturnType<typeof fetchAllAdminMonitors>>>([
        'admin-monitors',
        'all',
      ])?.monitors[0]?.id;
      if (id === undefined) return;
      const range =
        queryClient.getQueryData<AdminSettingsResponse>(['admin-settings'])?.settings
          .admin_default_monitor_range ?? '24h';
      await queryClient.prefetchQuery({
        queryKey: ['admin-probe-history', id, range],
        queryFn: () => fetchAdminProbeHistory(id, range),
      });
    },
    async () => {
      const id = queryClient.getQueryData<Awaited<ReturnType<typeof fetchAllAdminMonitors>>>([
        'admin-monitors',
        'all',
      ])?.monitors[0]?.id;
      if (id === undefined) return;
      const range =
        queryClient.getQueryData<AdminSettingsResponse>(['admin-settings'])?.settings
          .admin_default_monitor_range ?? '24h';
      await queryClient.prefetchInfiniteQuery({
        queryKey: ['admin-monitor-outages', id, range],
        queryFn: ({ pageParam }) =>
          fetchAdminMonitorOutages(id, {
            range,
            limit: 50,
            ...(typeof pageParam === 'number' ? { cursor: pageParam } : {}),
          }),
        initialPageParam: undefined as number | undefined,
        getNextPageParam: (page: Awaited<ReturnType<typeof fetchAdminMonitorOutages>>) =>
          page.next_cursor ?? undefined,
      });
    },
    () =>
      queryClient.prefetchQuery({
        queryKey: ['admin-analytics-overview', '24h'],
        queryFn: () => fetchAdminAnalyticsOverview('24h'),
      }),
    async () => {
      const range = queryClient.getQueryData<AdminSettingsResponse>(['admin-settings'])?.settings
        .admin_default_overview_range;
      if (range && range !== '24h') {
        await queryClient.prefetchQuery({
          queryKey: ['admin-analytics-overview', range],
          queryFn: () => fetchAdminAnalyticsOverview(range),
        });
      }
    },
    () =>
      queryClient.prefetchInfiniteQuery({
        queryKey: ['admin-monitors'],
        queryFn: ({ pageParam }) => fetchAdminMonitors(200, pageParam),
        initialPageParam: 0,
        getNextPageParam: (page: Awaited<ReturnType<typeof fetchAdminMonitors>>) =>
          page.next_offset ?? undefined,
      }),
    () =>
      queryClient.prefetchQuery({
        queryKey: ['admin-incidents', 'open'],
        queryFn: () => fetchAdminIncidents(200),
      }),
    () =>
      queryClient.prefetchQuery({
        queryKey: ['admin-channels'],
        queryFn: () => fetchNotificationChannels(),
      }),
    () =>
      queryClient.prefetchQuery({
        queryKey: ['admin-notification-groups'],
        queryFn: fetchNotificationGroups,
      }),
    () =>
      queryClient.prefetchQuery({
        queryKey: ['admin-maintenance-windows'],
        queryFn: () => fetchMaintenanceWindows(),
      }),
    () =>
      queryClient.prefetchQuery({
        queryKey: [
          'admin-incidents',
          'list',
          { q: null, status: null, sort: 'default', dir: 'desc', page: 0 },
        ],
        queryFn: () =>
          fetchAdminIncidents({
            limit: 50,
            offset: 0,
            groupSimilar: true,
            sort: 'default',
            dir: 'desc',
          }),
      }),
    () =>
      queryClient.prefetchQuery({
        queryKey: ['admin-notification-deliveries'],
        queryFn: () => fetchNotificationDeliveries(50),
      }),
    () =>
      queryClient.prefetchQuery({
        queryKey: ['public-uptime-overview', '30d'],
        queryFn: () => fetchPublicUptimeOverview('30d'),
      }),
    () => queryClient.prefetchQuery({ queryKey: ['homepage'], queryFn: fetchHomepage }),
  ];
}

const getPathname = () => router.state.location.pathname;

export function RoutePreloader() {
  const pathname = useSyncExternalStore(router.subscribe, getPathname);
  const { isAuthenticated } = useAuth();
  const adminPath = ADMIN_PATH.toLowerCase();
  const currentPath = pathname.toLowerCase();
  const isAdmin = currentPath === adminPath || currentPath.startsWith(adminPath + '/');
  const scope = isAdmin ? (isAuthenticated ? 'admin' : null) : 'public';

  useEffect(() => {
    if (!scope || !canPreload()) return;
    let cancelled = false;
    let cancelIdle: (() => void) | undefined;
    let timer: number | undefined;
    const initialToken = localStorage.getItem('admin_token');
    const modules = scope === 'admin' ? adminRouteModules : publicRouteModules;
    const tasks = [
      ...modules.map((module) => () => module.preload()),
      ...(scope === 'admin' ? adminDataTasks() : publicDataTasks()),
    ];
    let index = 0;

    function schedule(delay = 200) {
      if (cancelled || index >= tasks.length) return;
      timer = window.setTimeout(() => {
        cancelIdle = scheduleIdle(() => {
          if (cancelled) return;
          if (localStorage.getItem('admin_token') !== initialToken) return;
          if (
            document.visibilityState !== 'visible' ||
            queryClient.isFetching() > 0 ||
            router.state.navigation.state !== 'idle'
          ) {
            schedule(500);
            return;
          }
          const task = tasks[index++];
          void Promise.resolve()
            .then(task)
            .catch(() => undefined)
            .finally(() => schedule());
        });
      }, delay);
    }

    const start = () => schedule(600);
    if (document.readyState === 'complete') start();
    else window.addEventListener('load', start, { once: true });

    return () => {
      cancelled = true;
      window.removeEventListener('load', start);
      window.clearTimeout(timer);
      cancelIdle?.();
    };
  }, [scope]);

  return null;
}
