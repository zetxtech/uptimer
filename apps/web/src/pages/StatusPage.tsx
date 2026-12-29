import { useStatusFavicon } from '../app/useStatusFavicon';
import { bannerFaviconStatus } from '../utils/statusFavicon';
import { useQuery } from '@tanstack/react-query';
import { Suspense, lazy, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';

import { useI18n } from '../app/I18nContext';
import { useApplyServerLocaleSetting } from '../app/useApplyServerLocaleSetting';
import {
  fetchLatency,
  fetchHomepage,
  fetchPublicDayContext,
  fetchPublicIncidentDetail,
  fetchPublicMonitorOutages,
  fetchPublicIncidents,
  fetchPublicUptimeOverview,
  fetchUptime,
} from '../api/client';
import type {
  Incident,
  IncidentSummary,
  Outage,
  PublicHomepageResponse,
  UptimeResponse,
} from '../api/types';
import { DayDowntimeModal } from '../components/DayDowntimeModal';
import { Markdown } from '../components/Markdown';
import { PublicDialog } from '../components/PublicDialog';
import { incidentImpactLabel, incidentStatusLabel } from '../i18n/labels';
import { formatDateTime, getBrowserTimeZone } from '../utils/datetime';
import { Badge, ThemeToggle } from '../components/ui';
import { UptimeRobotHeader } from '../components/UptimeRobotHeader';
import { UptimerMark } from '../components/UptimerMark';
import { UptimeRobotServiceRow } from '../components/UptimeRobotServiceRow';
import { UptimeRobotCalendarDialog } from '../components/UptimeRobotCalendarDialog';
import { UptimeRobotSubscribeDialog } from '../components/UptimeRobotSubscribeDialog';
import { formatPct } from '../utils/uptime';

type BannerStatus = PublicHomepageResponse['banner']['status'];
type IncidentCardData = IncidentSummary | Incident;

const LatencyChart = lazy(async () => {
  const mod = await import('../components/LatencyChart');
  return { default: mod.LatencyChart };
});

function getBannerConfig(status: BannerStatus, t: ReturnType<typeof useI18n>['t']) {
  const configs = {
    operational: {
      text: t('status_page.all_systems_operational'),
    },
    partial_outage: {
      text: t('status_page.partial_system_outage'),
    },
    major_outage: {
      text: t('status_page.major_system_outage'),
    },
    maintenance: {
      text: t('status_page.scheduled_maintenance'),
    },
    unknown: {
      text: t('status_page.status_unknown'),
    },
  };
  return configs[status] || configs.unknown;
}

function MonitorDetail({ monitorId, onClose }: { monitorId: number; onClose: () => void }) {
  const { t } = useI18n();
  const { data, isLoading } = useQuery({
    queryKey: ['latency', monitorId],
    queryFn: () => fetchLatency(monitorId),
  });

  return (
    <PublicDialog
      label={data?.monitor.name ?? t('monitor_detail.response_times')}
      onClose={onClose}
      panelClassName="sm:max-w-2xl p-5 sm:p-6"
    >
      <div className="flex justify-between items-center mb-6">
        <h2 className="text-xl font-semibold text-ink">
          {data?.monitor.name ?? t('common.loading')}
        </h2>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('common.close')}
          className="w-8 h-8 flex items-center justify-center rounded-full hover:bg-surface-2 dark:hover:bg-surface-2 text-ink-3 hover:text-ink-2 dark:hover:text-ink-2 transition-colors"
        >
          <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M6 18L18 6M6 6l12 12"
            />
          </svg>
        </button>
      </div>

      {isLoading ? (
        <div className="h-[200px] flex items-center justify-center text-ink-2 dark:text-ink-3">
          {t('status_page.loading_chart')}
        </div>
      ) : data ? (
        <>
          <div className="grid grid-cols-2 gap-3 sm:gap-6 mb-6">
            <div className="bg-surface-2 rounded-lg px-3 sm:px-4 py-2.5 sm:py-3">
              <div className="text-xs text-ink-2 dark:text-ink-3 uppercase tracking-wide mb-1">
                {t('status_page.avg_latency')}
              </div>
              <div className="text-base sm:text-base font-semibold text-ink">
                {data.avg_latency_ms ?? '-'}ms
              </div>
            </div>
            <div className="bg-surface-2 rounded-lg px-3 sm:px-4 py-2.5 sm:py-3">
              <div className="text-xs text-ink-2 dark:text-ink-3 uppercase tracking-wide mb-1">
                {t('status_page.p95_latency')}
              </div>
              <div className="text-base sm:text-base font-semibold text-ink">
                {data.p95_latency_ms ?? '-'}ms
              </div>
            </div>
          </div>
          <Suspense
            fallback={
              <div className="h-[200px] flex items-center justify-center text-ink-2 dark:text-ink-3">
                {t('status_page.loading_chart')}
              </div>
            }
          >
            <LatencyChart points={data.points} />
          </Suspense>
        </>
      ) : (
        <div className="h-[200px] flex items-center justify-center text-ink-2 dark:text-ink-3">
          {t('status_page.failed_load_data')}
        </div>
      )}
    </PublicDialog>
  );
}

function IncidentCard({
  incident,
  onClick,
  timeZone,
}: {
  incident: IncidentCardData;
  onClick: () => void;
  timeZone: string;
}) {
  const { locale, t } = useI18n();

  return (
    <button
      type="button"
      onClick={onClick}
      className="w-full rounded border-l-2 border-line py-1 pl-5 text-left transition-colors hover:border-ink-3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ink"
    >
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-3">
        <time dateTime={new Date(incident.started_at * 1000).toISOString()}>
          {formatDateTime(incident.started_at, timeZone, locale)}
        </time>
        <span
          className={
            incident.status === 'resolved' ? 'text-status-up' : 'ui-robot-incident-state-active'
          }
        >
          {incidentStatusLabel(incident.status, t)}
        </span>
      </div>
      <h4 className="break-words text-[14px] font-semibold text-ink">{incident.title}</h4>
      {incident.message && (
        <p className="mt-2 line-clamp-3 break-words text-sm leading-relaxed text-ink-2">
          {incident.message}
        </p>
      )}
    </button>
  );
}

function IncidentDetail({
  incident,
  monitorNames,
  onClose,
  timeZone,
  isLoadingDetails,
  hasDetailsError,
}: {
  incident: Incident;
  monitorNames: Map<number, string>;
  onClose: () => void;
  timeZone: string;
  isLoadingDetails: boolean;
  hasDetailsError: boolean;
}) {
  const { locale, t } = useI18n();

  return (
    <PublicDialog label={incident.title} onClose={onClose} panelClassName="sm:max-w-2xl p-5 sm:p-6">
      <div className="flex justify-between items-start mb-4 sm:mb-6">
        <div>
          <h2 className="text-base sm:text-xl font-semibold text-ink mb-2">{incident.title}</h2>
          <div className="flex flex-wrap items-center gap-2">
            <Badge
              variant={
                incident.impact === 'critical' || incident.impact === 'major' ? 'down' : 'info'
              }
            >
              {incidentImpactLabel(incident.impact, t)}
            </Badge>
            <Badge variant="info">{incidentStatusLabel(incident.status, t)}</Badge>
          </div>
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('common.close')}
          className="w-8 h-8 flex items-center justify-center rounded-full hover:bg-surface-2 dark:hover:bg-surface-2 text-ink-3 hover:text-ink-2 dark:hover:text-ink-2 transition-colors"
        >
          <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor">
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              strokeWidth={2}
              d="M6 18L18 6M6 6l12 12"
            />
          </svg>
        </button>
      </div>

      <div className="space-y-2 sm:space-y-3 text-sm text-ink-2 mb-4 sm:mb-6 pb-4 sm:pb-6 border-b border-line-soft dark:border-line">
        <div className="flex flex-col sm:flex-row sm:gap-2">
          <span className="text-ink-3 dark:text-ink-2 sm:w-20 text-xs sm:text-sm">
            {t('common.affected')}:
          </span>
          <span className="text-sm">
            {incident.monitor_ids.length > 0
              ? incident.monitor_ids.map((id) => monitorNames.get(id) ?? `#${id}`).join(', ')
              : isLoadingDetails
                ? t('common.loading')
                : hasDetailsError
                  ? t('status_page.failed_load_data')
                  : '-'}
          </span>
        </div>
        <div className="flex flex-col sm:flex-row sm:gap-2">
          <span className="text-ink-3 dark:text-ink-2 sm:w-20 text-xs sm:text-sm">
            {t('common.started')}:
          </span>
          <span className="text-sm">{formatDateTime(incident.started_at, timeZone, locale)}</span>
        </div>
        {incident.resolved_at && (
          <div className="flex flex-col sm:flex-row sm:gap-2">
            <span className="text-ink-3 dark:text-ink-2 sm:w-20 text-xs sm:text-sm">
              {t('common.resolved')}:
            </span>
            <span className="text-sm">
              {formatDateTime(incident.resolved_at, timeZone, locale)}
            </span>
          </div>
        )}
      </div>

      <div className="space-y-4">
        {incident.message && (
          <div className="bg-surface-2 rounded-lg p-4">
            <div className="text-xs uppercase tracking-wide text-ink-3 dark:text-ink-2 mb-2">
              {t('status_page.initial_report')}
            </div>
            <Markdown text={incident.message} />
          </div>
        )}

        {incident.updates.map((u) => (
          <div key={u.id} className="border-l-2 border-line pl-4">
            <div className="flex items-center gap-3 mb-2">
              {u.status && <Badge variant="info">{incidentStatusLabel(u.status, t)}</Badge>}
              <span className="text-xs text-ink-3 dark:text-ink-2">
                {formatDateTime(u.created_at, timeZone, locale)}
              </span>
            </div>
            <Markdown text={u.message} />
          </div>
        ))}

        {incident.updates.length === 0 && isLoadingDetails && (
          <div className="text-sm text-ink-2 dark:text-ink-3">{t('common.loading')}</div>
        )}

        {incident.updates.length === 0 && hasDetailsError && (
          <div className="text-sm text-red-600 dark:text-red-400">
            {t('status_page.failed_load_data')}
          </div>
        )}
      </div>
    </PublicDialog>
  );
}

function StatusPageSkeleton() {
  const { t } = useI18n();

  return (
    <div className="ui-robot-page" aria-busy="true">
      <UptimeRobotHeader
        siteTitle="Uptimer"
        lastUpdatedAt={null}
        nextUpdateInSec={null}
        timeZone="UTC"
        onSubscribe={() => {}}
      />
      <div className="ui-robot-container ui-robot-summary-wrap">
        <div className="ui-robot-summary-card">
          <div className="ui-skeleton h-9 w-9 shrink-0 rounded-full" />
          <div className="ui-skeleton h-9 w-72 max-w-full rounded" />
        </div>
      </div>

      <main className="ui-robot-container ui-robot-main">
        <section>
          <div className="ui-robot-section-heading">
            <h2>
              {t('status_page.uptime')} <span>{t('status_page.last_90_days')}</span>
            </h2>
            <div className="ui-skeleton h-5 w-24 rounded" />
          </div>
          <div className="ui-robot-service-list">
            {Array.from({ length: 7 }).map((_, index) => (
              <div key={index} className="ui-robot-service-row">
                <div className="ui-skeleton h-4 w-32 max-w-full rounded" />
                <div className="ui-skeleton h-4 w-16 rounded" />
                <div className="ui-skeleton h-[18px] w-full rounded" />
                <div className="ui-skeleton h-4 w-12 rounded" />
              </div>
            ))}
          </div>
        </section>

        <section>
          <div className="ui-robot-section-heading">
            <h2>{t('status_page.overall_uptime')}</h2>
          </div>
          <div className="ui-robot-overall-card">
            {Array.from({ length: 4 }).map((_, index) => (
              <div key={index} className="ui-robot-overall-stat">
                <div className="ui-skeleton h-7 w-24 rounded" />
                <div className="ui-skeleton mt-2 h-4 w-24 rounded" />
              </div>
            ))}
          </div>
        </section>

        <section>
          <div className="ui-robot-section-heading">
            <h2>
              {t('status_page.status_updates')} <span>{t('status_page.last_7_days')}</span>
            </h2>
          </div>
          <div className="ui-robot-updates-card">
            <div className="ui-skeleton h-4 w-72 max-w-full rounded" />
          </div>
        </section>
      </main>
    </div>
  );
}

type ShortRangeOverview = {
  day: number | null;
  week: number | null;
};

type StatusUpdateItem =
  | {
      kind: 'incident';
      id: number;
      timestamp: number;
      incident: IncidentCardData;
      resolvedOnly: boolean;
    }
  | {
      kind: 'maintenance';
      id: number;
      timestamp: number;
      window: PublicHomepageResponse['maintenance_windows']['active'][number];
    };

function aggregateUptimePercent(rows: Array<UptimeResponse | null>): number | null {
  let totalSec = 0;
  let uptimeSec = 0;
  for (const row of rows) {
    if (!row || row.total_sec <= 0) continue;
    totalSec += row.total_sec;
    uptimeSec += row.uptime_sec;
  }
  return totalSec > 0 ? (uptimeSec / totalSec) * 100 : null;
}

async function fetchShortRangeOverview(monitorIds: number[]): Promise<ShortRangeOverview> {
  const rows = await Promise.all(
    monitorIds.map(async (monitorId) => {
      const [dayResult, weekResult] = await Promise.allSettled([
        fetchUptime(monitorId, '24h'),
        fetchUptime(monitorId, '7d'),
      ]);
      return {
        day: dayResult.status === 'fulfilled' ? dayResult.value : null,
        week: weekResult.status === 'fulfilled' ? weekResult.value : null,
      };
    }),
  );

  return {
    day: aggregateUptimePercent(rows.map((row) => row.day)),
    week: aggregateUptimePercent(rows.map((row) => row.week)),
  };
}

function playStatusAlertSound(): void {
  if (typeof window === 'undefined') return;
  const AudioContextConstructor =
    window.AudioContext ??
    (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioContextConstructor) return;

  try {
    const context = new AudioContextConstructor();
    const oscillator = context.createOscillator();
    const gain = context.createGain();
    oscillator.type = 'sine';
    oscillator.frequency.setValueAtTime(880, context.currentTime);
    gain.gain.setValueAtTime(0.0001, context.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.12, context.currentTime + 0.025);
    gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + 0.28);
    oscillator.connect(gain);
    gain.connect(context.destination);
    oscillator.start();
    oscillator.stop(context.currentTime + 0.3);
    oscillator.onended = () => void context.close();
  } catch {
    // Audio is optional; the status page remains fully functional without it.
  }
}

const BROWSER_NOTIFICATIONS_KEY = 'uptimer-status-browser-notifications-v1';
const ALERT_SOUND_KEY = 'uptimer-status-alert-sound-v1';

export function StatusPage() {
  const { locale, t } = useI18n();
  const [selectedMonitorId, setSelectedMonitorId] = useState<number | null>(null);
  const [selectedIncidentRequest, setSelectedIncidentRequest] = useState<{
    incident: IncidentCardData;
    resolvedOnly: boolean;
  } | null>(null);
  const [selectedDay, setSelectedDay] = useState<{ monitorId: number; dayStartAt: number } | null>(
    null,
  );
  const [calendarOpen, setCalendarOpen] = useState(false);
  const [subscribeOpen, setSubscribeOpen] = useState(false);
  const [notificationMessage, setNotificationMessage] = useState<string | null>(null);
  const [notificationPermission, setNotificationPermission] = useState<
    NotificationPermission | 'unsupported'
  >(() => {
    if (typeof window === 'undefined' || !('Notification' in window)) return 'unsupported';
    return Notification.permission;
  });
  const [notificationsEnabled, setNotificationsEnabled] = useState(() => {
    if (typeof window === 'undefined' || !('Notification' in window)) return false;
    return (
      window.localStorage.getItem(BROWSER_NOTIFICATIONS_KEY) === '1' &&
      Notification.permission === 'granted'
    );
  });
  const [alertSoundEnabled, setAlertSoundEnabled] = useState(
    () => typeof window !== 'undefined' && window.localStorage.getItem(ALERT_SOUND_KEY) === '1',
  );
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const previousBannerStatus = useRef<BannerStatus | null>(null);

  const homepageQuery = useQuery({
    queryKey: ['homepage'],
    queryFn: fetchHomepage,
    staleTime: 30_000,
    refetchInterval: 30_000,
    refetchOnMount: (query) => {
      const data = query.state.data as PublicHomepageResponse | undefined;
      if (!data || typeof data.generated_at !== 'number') return true;
      return Date.now() - data.generated_at * 1000 > 60_000;
    },
  });

  const data = homepageQuery.data;
  useStatusFavicon(bannerFaviconStatus(homepageQuery.isError ? undefined : data?.banner.status));
  const derivedTitle = data?.site_title || 'Uptimer';
  const derivedTimeZone = getBrowserTimeZone() || data?.site_timezone || 'UTC';
  const timeZone = data?.site_timezone || derivedTimeZone;
  const monitorIds = useMemo(
    () => (data?.monitors ?? []).map((monitor) => monitor.id),
    [data?.monitors],
  );

  useApplyServerLocaleSetting(data?.site_locale);

  useEffect(() => {
    document.title = derivedTitle;
  }, [derivedTitle]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    const updateFullscreen = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', updateFullscreen);
    return () => document.removeEventListener('fullscreenchange', updateFullscreen);
  }, []);

  useEffect(() => {
    window.localStorage.setItem(ALERT_SOUND_KEY, alertSoundEnabled ? '1' : '0');
  }, [alertSoundEnabled]);

  const uptime30Query = useQuery({
    queryKey: ['public-uptime-overview', '30d'],
    queryFn: () => fetchPublicUptimeOverview('30d'),
    enabled: Boolean(data),
    staleTime: 5 * 60_000,
    refetchInterval: 5 * 60_000,
  });

  const uptime90Query = useQuery({
    queryKey: ['public-uptime-overview', '90d'],
    queryFn: () => fetchPublicUptimeOverview('90d'),
    enabled: Boolean(data),
    staleTime: 5 * 60_000,
    refetchInterval: 5 * 60_000,
  });

  const shortRangeQuery = useQuery({
    queryKey: ['public-uptime-short-ranges', monitorIds],
    queryFn: () => fetchShortRangeOverview(monitorIds),
    enabled: monitorIds.length > 0,
    staleTime: 60_000,
    refetchInterval: 5 * 60_000,
  });

  const incidentsFeedQuery = useQuery({
    queryKey: ['public-incidents', 'status-page'],
    queryFn: () => fetchPublicIncidents(20),
    enabled: Boolean(data),
    staleTime: 60_000,
    refetchInterval: 60_000,
  });

  const uptime90ById = useMemo(
    () =>
      new Map(
        (uptime90Query.data?.monitors ?? []).map((monitor) => [
          monitor.id,
          monitor.total_sec > 0 ? monitor.uptime_pct : null,
        ]),
      ),
    [uptime90Query.data?.monitors],
  );

  const outagesQuery = useQuery({
    queryKey: ['public-monitor-outages', selectedDay?.monitorId, selectedDay?.dayStartAt],
    queryFn: () =>
      fetchPublicMonitorOutages(selectedDay?.monitorId as number, { range: '30d', limit: 200 }),
    enabled: selectedDay !== null,
  });

  const dayContextQuery = useQuery({
    queryKey: ['public-day-context', selectedDay?.monitorId, selectedDay?.dayStartAt],
    queryFn: () =>
      fetchPublicDayContext(selectedDay?.monitorId as number, selectedDay?.dayStartAt as number),
    enabled: selectedDay !== null,
  });

  const currentDayOutages = useMemo((): Outage[] => {
    if (!selectedDay) return [];
    const all = outagesQuery.data?.outages ?? [];
    const dayStart = selectedDay.dayStartAt;
    const dayEnd = dayStart + 86400;
    return all.filter(
      (outage) => outage.started_at < dayEnd && (outage.ended_at ?? dayEnd) > dayStart,
    );
  }, [outagesQuery.data?.outages, selectedDay]);

  const incidentDetailQuery = useQuery({
    queryKey: [
      'public-incident-detail',
      selectedIncidentRequest?.incident.id,
      selectedIncidentRequest?.resolvedOnly,
    ],
    queryFn: () => {
      const resolvedOnly = selectedIncidentRequest?.resolvedOnly;
      return fetchPublicIncidentDetail(
        selectedIncidentRequest?.incident.id as number,
        resolvedOnly === undefined ? {} : { resolvedOnly },
      );
    },
    enabled: selectedIncidentRequest !== null,
  });

  const selectedIncident =
    incidentDetailQuery.data ??
    (selectedIncidentRequest
      ? {
          ...selectedIncidentRequest.incident,
          show_on_status_page: true,
          monitor_ids: [],
          updates: [],
        }
      : null);

  const nowSec = Math.floor(nowMs / 1000);
  const statusUpdates = useMemo<StatusUpdateItem[]>(() => {
    if (!data) return [];
    const cutoff = nowSec - 7 * 86400;
    const incidentRows = incidentsFeedQuery.data?.incidents ?? data.active_incidents;
    const incidents: StatusUpdateItem[] = incidentRows
      .filter(
        (incident) =>
          incident.status !== 'resolved' || (incident.resolved_at ?? incident.started_at) >= cutoff,
      )
      .map((incident) => ({
        kind: 'incident' as const,
        id: incident.id,
        timestamp: incident.resolved_at ?? incident.started_at,
        incident,
        resolvedOnly: incident.status === 'resolved',
      }));
    const maintenance: StatusUpdateItem[] = [
      ...data.maintenance_windows.active,
      ...data.maintenance_windows.upcoming,
    ]
      .filter((window) => window.ends_at >= cutoff && window.starts_at <= nowSec + 7 * 86400)
      .map((window) => ({
        kind: 'maintenance' as const,
        id: window.id,
        timestamp: window.starts_at,
        window,
      }));
    return [...incidents, ...maintenance].sort((a, b) => b.timestamp - a.timestamp).slice(0, 6);
  }, [data, incidentsFeedQuery.data?.incidents, nowSec]);

  const bannerConfig = getBannerConfig(data?.banner.status ?? 'unknown', t);
  const nextUpdateInSec = data
    ? Math.max(0, 30 - (Math.max(0, nowSec - data.generated_at) % 30))
    : null;

  useEffect(() => {
    const current = data?.banner.status ?? null;
    if (!current) return;
    const previous = previousBannerStatus.current;
    previousBannerStatus.current = current;
    if (!previous || previous === current) return;

    const message = getBannerConfig(current, t).text;
    if (notificationsEnabled && notificationPermission === 'granted' && 'Notification' in window) {
      try {
        new Notification(derivedTitle, { body: message, tag: 'uptimer-status-change' });
      } catch {
        // Browser notification delivery is best-effort.
      }
    }
    if (alertSoundEnabled && current !== 'operational' && current !== 'maintenance') {
      playStatusAlertSound();
    }
  }, [
    alertSoundEnabled,
    data?.banner.status,
    derivedTitle,
    notificationPermission,
    notificationsEnabled,
    t,
  ]);

  const enableBrowserNotifications = async () => {
    if (typeof window === 'undefined' || !('Notification' in window)) {
      setNotificationPermission('unsupported');
      setNotificationMessage(t('status_page.notifications_unsupported'));
      return;
    }
    const permission = await Notification.requestPermission();
    setNotificationPermission(permission);
    if (permission === 'granted') {
      setNotificationsEnabled(true);
      window.localStorage.setItem(BROWSER_NOTIFICATIONS_KEY, '1');
      setNotificationMessage(t('status_page.notifications_enabled'));
    } else {
      setNotificationsEnabled(false);
      window.localStorage.removeItem(BROWSER_NOTIFICATIONS_KEY);
      setNotificationMessage(t('status_page.notifications_blocked'));
    }
  };

  const disableBrowserNotifications = () => {
    setNotificationsEnabled(false);
    window.localStorage.removeItem(BROWSER_NOTIFICATIONS_KEY);
    setNotificationMessage(t('status_page.notifications_disabled'));
  };

  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
      } else if (document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      }
    } catch {
      // Fullscreen is optional and may be unavailable in embedded browsers.
    }
  };

  if (homepageQuery.isLoading && !data) {
    return <StatusPageSkeleton />;
  }

  if (!data) {
    return (
      <div className="ui-robot-page">
        <UptimeRobotHeader
          siteTitle={derivedTitle}
          lastUpdatedAt={null}
          nextUpdateInSec={null}
          timeZone={timeZone}
          onSubscribe={() => setSubscribeOpen(true)}
        />
        <main className="ui-robot-container ui-robot-error">
          <div className="ui-robot-summary-card" data-status="unknown">
            <span className="ui-robot-summary-mark" />
            <h1>{t('status_page.unable_to_load_status')}</h1>
          </div>
          <div className="ui-robot-updates-card mt-8">
            <p>{t('status_page.check_connection')}</p>
            <button
              type="button"
              onClick={() => void homepageQuery.refetch()}
              className="mt-4 rounded-lg bg-status-up px-4 py-2 text-sm font-semibold text-white"
            >
              {t('common.retry')}
            </button>
          </div>
        </main>
        {subscribeOpen && (
          <UptimeRobotSubscribeDialog
            enabled={notificationsEnabled}
            permission={notificationPermission}
            message={notificationMessage}
            onEnable={() => void enableBrowserNotifications()}
            onDisable={disableBrowserNotifications}
            onClose={() => setSubscribeOpen(false)}
          />
        )}
      </div>
    );
  }

  const isOperational = data.banner.status === 'operational';
  const summaryStats = [
    { label: t('status_page.last_24_hours'), value: shortRangeQuery.data?.day ?? null },
    { label: t('status_page.last_7_days'), value: shortRangeQuery.data?.week ?? null },
    { label: t('status_page.last_30_days'), value: uptime30Query.data?.overall.uptime_pct ?? null },
    { label: t('status_page.last_90_days'), value: uptime90Query.data?.overall.uptime_pct ?? null },
  ];
  const monitorNames = new Map(data.monitors.map((monitor) => [monitor.id, monitor.name] as const));

  return (
    <div className="ui-robot-page">
      <UptimeRobotHeader
        siteTitle={derivedTitle}
        lastUpdatedAt={data.generated_at}
        nextUpdateInSec={nextUpdateInSec}
        timeZone={timeZone}
        onSubscribe={() => {
          setNotificationMessage(null);
          setSubscribeOpen(true);
        }}
      />

      <div className="ui-robot-container ui-robot-summary-wrap">
        <section className="ui-robot-summary-card" data-status={data.banner.status}>
          <span className="ui-robot-summary-mark" aria-hidden="true">
            {isOperational ? (
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4">
                <path strokeLinecap="round" strokeLinejoin="round" d="m6 12 4 4 8-9" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path strokeLinecap="round" d="M12 7v6m0 4h.01" />
              </svg>
            )}
          </span>
          <h1 className="ui-robot-summary-title">
            {isOperational ? (
              <>
                <span>{t('status_page.all_systems')}</span>
                <strong>{t('status_page.operational')}</strong>
              </>
            ) : (
              <strong>{bannerConfig.text}</strong>
            )}
          </h1>
        </section>
      </div>

      <main className="ui-robot-container ui-robot-main">
        <section>
          <div className="ui-robot-section-heading">
            <h2>
              {t('status_page.uptime')} <span>{t('status_page.last_90_days')}</span>
            </h2>
            <button
              type="button"
              onClick={() => setCalendarOpen(true)}
              className="ui-robot-calendar-link"
            >
              <svg
                viewBox="0 0 24 24"
                className="h-5 w-5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.7"
                aria-hidden="true"
              >
                <rect x="3.5" y="5" width="17" height="16" rx="2" />
                <path strokeLinecap="round" d="M7.5 3v4M16.5 3v4M4 9.5h16" />
              </svg>
              {t('status_page.calendar')}
            </button>
          </div>

          <div className="ui-robot-service-list">
            {data.monitors.length === 0 ? (
              <div className="px-5 py-10 text-center text-sm text-ink-3">
                {t('status_page.no_monitors')}
              </div>
            ) : (
              data.monitors.map((monitor) => (
                <UptimeRobotServiceRow
                  key={monitor.id}
                  monitor={monitor}
                  uptimePct={uptime90ById.get(monitor.id) ?? null}
                  ratingLevel={data.uptime_rating_level}
                  timeZone={timeZone}
                  onSelect={() => setSelectedMonitorId(monitor.id)}
                  onDayClick={(dayStartAt) => setSelectedDay({ monitorId: monitor.id, dayStartAt })}
                />
              ))
            )}
          </div>
        </section>

        <section>
          <div className="ui-robot-section-heading">
            <h2>{t('status_page.overall_uptime')}</h2>
          </div>
          <div className="ui-robot-overall-card">
            {summaryStats.map((stat) => (
              <div key={stat.label} className="ui-robot-overall-stat">
                <div className="ui-robot-overall-value">
                  {stat.value === null ? '—' : formatPct(stat.value)}
                </div>
                <div className="ui-robot-overall-label">{stat.label}</div>
              </div>
            ))}
          </div>
        </section>

        <section>
          <div className="ui-robot-section-heading">
            <h2>
              {t('status_page.status_updates')} <span>{t('status_page.last_7_days')}</span>
            </h2>
            <Link to="/history/incidents" className="ui-robot-history-link">
              {t('status_page.status_update_history')}
            </Link>
          </div>

          <div className="ui-robot-updates-card">
            {statusUpdates.length === 0 ? (
              <p className="ui-robot-empty-updates">{t('status_page.no_updates_last_7_days')}</p>
            ) : (
              <div className="divide-y divide-line-soft">
                {statusUpdates.map((update) =>
                  update.kind === 'incident' ? (
                    <div key={'incident-' + update.id} className="py-4 first:pt-0 last:pb-0">
                      <IncidentCard
                        incident={update.incident}
                        timeZone={timeZone}
                        onClick={() =>
                          setSelectedIncidentRequest({
                            incident: update.incident,
                            resolvedOnly: update.resolvedOnly,
                          })
                        }
                      />
                    </div>
                  ) : (
                    <Link
                      key={'maintenance-' + update.id}
                      to="/history/maintenance"
                      className="block py-4 first:pt-0 last:pb-0"
                    >
                      <div className="mb-2 flex flex-wrap items-center gap-3 text-xs text-ink-3">
                        <time>{formatDateTime(update.timestamp, timeZone, locale)}</time>
                        <span className="text-status-maintenance">
                          {t('status_page.scheduled_maintenance')}
                        </span>
                      </div>
                      <h3 className="text-sm font-semibold text-ink">{update.window.title}</h3>
                      {update.window.message && (
                        <p className="mt-1 text-sm text-ink-2">{update.window.message}</p>
                      )}
                    </Link>
                  ),
                )}
              </div>
            )}
          </div>
        </section>

        <footer className="ui-robot-footer">
          <div className="ui-robot-footer-controls">
            <button
              type="button"
              onClick={() => void toggleFullscreen()}
              aria-pressed={isFullscreen}
              className="ui-robot-footer-control"
            >
              <svg
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                aria-hidden="true"
              >
                <path
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  d="M7 3H3v4m10-4h4v4M3 13v4h4m10-4v4h-4"
                />
              </svg>
              {t('status_page.fullscreen_mode')}
            </button>
            <button
              type="button"
              onClick={() => setAlertSoundEnabled((value) => !value)}
              className="ui-robot-footer-control"
            >
              <svg
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                aria-hidden="true"
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M3 8v4h3l4 3V5L6 8H3Z" />
                {alertSoundEnabled ? (
                  <path strokeLinecap="round" d="M13 7a4 4 0 0 1 0 6m2-8a7 7 0 0 1 0 10" />
                ) : (
                  <path strokeLinecap="round" d="m13 8 4 4m0-4-4 4" />
                )}
              </svg>
              {t('status_page.alert_sound')}{' '}
              <span>{alertSoundEnabled ? t('status_page.on') : t('status_page.off')}</span>
            </button>
            {notificationsEnabled && (
              <button
                type="button"
                onClick={disableBrowserNotifications}
                className="ui-robot-footer-control"
              >
                {t('status_page.unsubscribe')}
              </button>
            )}
          </div>

          <div className="ui-robot-footer-links">
            <Link to="/history/incidents">{t('status_page.incident_history')}</Link>
            <Link to="/history/maintenance">{t('status_page.maintenance_history')}</Link>
            <ThemeToggle />
          </div>
          <div className="ui-robot-powered">
            {t('status_page.powered_by', { value: 'Uptimer' })}
          </div>
        </footer>
      </main>

      <div className="ui-robot-bottom-bar">
        <div className="ui-robot-container ui-robot-bottom-inner">
          <div className="ui-robot-bottom-brand">
            <UptimerMark className="h-[10px] w-[27px] shrink-0 text-white" />
            {derivedTitle}
          </div>
          <div className="ui-robot-bottom-stats">
            <span>
              {t('common.total')} <strong>{data.monitor_count_total}</strong>
            </span>
            <span>
              <i className="bg-status-up" />
              {t('status.up')} <strong>{data.summary.up}</strong>
            </span>
            <span>
              <i className="bg-status-down" />
              {t('status.down')} <strong>{data.summary.down}</strong>
            </span>
            <span>
              <i className="bg-status-paused" />
              {t('status.paused')} <strong>{data.summary.paused}</strong>
            </span>
            {data.summary.maintenance > 0 && (
              <span>
                <i className="bg-status-maintenance" />
                {t('status.maintenance')} <strong>{data.summary.maintenance}</strong>
              </span>
            )}
            {data.summary.unknown > 0 && (
              <span>
                <i className="bg-status-unknown" />
                {t('status.unknown')} <strong>{data.summary.unknown}</strong>
              </span>
            )}
          </div>
        </div>
      </div>

      {calendarOpen && (
        <UptimeRobotCalendarDialog
          monitors={data.monitors}
          timeZone={timeZone}
          onClose={() => setCalendarOpen(false)}
          onSelectDay={(monitorId, dayStartAt) => {
            setCalendarOpen(false);
            setSelectedDay({ monitorId, dayStartAt });
          }}
        />
      )}

      {subscribeOpen && (
        <UptimeRobotSubscribeDialog
          enabled={notificationsEnabled}
          permission={notificationPermission}
          message={notificationMessage}
          onEnable={() => void enableBrowserNotifications()}
          onDisable={disableBrowserNotifications}
          onClose={() => setSubscribeOpen(false)}
        />
      )}

      {selectedMonitorId !== null && (
        <MonitorDetail monitorId={selectedMonitorId} onClose={() => setSelectedMonitorId(null)} />
      )}

      {selectedDay && (
        <DayDowntimeModal
          dayStartAt={selectedDay.dayStartAt}
          timeZone={timeZone}
          outages={currentDayOutages}
          incidents={dayContextQuery.data?.incidents ?? []}
          maintenanceWindows={dayContextQuery.data?.maintenance_windows ?? []}
          isLoading={outagesQuery.isLoading || dayContextQuery.isLoading}
          error={
            outagesQuery.isError || dayContextQuery.isError
              ? t('status_page.failed_load_data')
              : undefined
          }
          onRetry={() => {
            void outagesQuery.refetch();
            void dayContextQuery.refetch();
          }}
          onClose={() => setSelectedDay(null)}
        />
      )}

      {selectedIncident && (
        <IncidentDetail
          incident={selectedIncident}
          monitorNames={monitorNames}
          onClose={() => setSelectedIncidentRequest(null)}
          timeZone={timeZone}
          isLoadingDetails={incidentDetailQuery.isLoading}
          hasDetailsError={incidentDetailQuery.isError}
        />
      )}
    </div>
  );
}
