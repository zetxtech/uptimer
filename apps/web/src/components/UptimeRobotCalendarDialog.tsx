import { useMemo } from 'react';

import type { HomepageMonitorCard } from '../api/types';
import { useI18n } from '../app/I18nContext';
import { formatDate } from '../utils/datetime';
import { decodeUptimeDayStrip } from './UptimeBar30d';
import { PublicDialog } from './PublicDialog';

type CalendarStatus = 'up' | 'down' | 'unknown';

type CalendarDay = {
  dayStartAt: number;
  dayNumber: number;
  weekday: number;
  monthKey: string;
  monthLabel: string;
  status: CalendarStatus;
  monitorId: number | null;
};

const STATUS_CLASS: Record<CalendarStatus, string> = {
  up: 'bg-status-up text-white hover:brightness-95',
  down: 'bg-status-down text-white hover:brightness-95',
  unknown: 'bg-surface-2 text-ink-3 hover:bg-surface-3',
};

function dateParts(timestamp: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
  }).formatToParts(new Date(timestamp * 1000));
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  const year = Number(get('year'));
  const month = Number(get('month'));
  const day = Number(get('day'));
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  return { year, month, day, weekday: Math.max(0, weekday) };
}

export function UptimeRobotCalendarDialog({
  monitors,
  timeZone,
  onClose,
  onSelectDay,
}: {
  monitors: HomepageMonitorCard[];
  timeZone: string;
  onClose: () => void;
  onSelectDay: (monitorId: number, dayStartAt: number) => void;
}) {
  const { locale, t } = useI18n();

  const calendarMonths = useMemo(() => {
    const today = Math.floor(Date.now() / 1000 / 86400) * 86400;
    const perMonitor = monitors.map((monitor) => ({
      monitorId: monitor.id,
      days: new Map(
        decodeUptimeDayStrip(monitor.uptime_day_strip).map((day) => [day.day_start_at, day]),
      ),
    }));
    const monthMap = new Map<
      string,
      { label: string; days: CalendarDay[]; firstWeekday: number }
    >();

    for (let index = 89; index >= 0; index -= 1) {
      const dayStartAt = today - index * 86400;
      const parts = dateParts(dayStartAt, timeZone);
      const monthKey = String(parts.year) + '-' + String(parts.month).padStart(2, '0');
      const monthLabel = new Intl.DateTimeFormat(locale, {
        month: 'long',
        year: 'numeric',
        timeZone,
      }).format(new Date(dayStartAt * 1000));

      let status: CalendarStatus = 'up';
      let monitorId = perMonitor[0]?.monitorId ?? null;
      let hasAnyData = false;

      for (const entry of perMonitor) {
        const day = entry.days.get(dayStartAt);
        if (!day) {
          if (status === 'up') status = 'unknown';
          continue;
        }

        hasAnyData = true;
        if (day.downtime_sec > 0 || (day.uptime_pct !== null && day.uptime_pct < 99.999)) {
          status = 'down';
          monitorId = entry.monitorId;
          break;
        }
        if (day.uptime_pct === null) {
          status = 'unknown';
          monitorId = entry.monitorId;
        }
      }

      if (!hasAnyData) status = 'unknown';
      const day: CalendarDay = {
        dayStartAt,
        dayNumber: parts.day,
        weekday: parts.weekday,
        monthKey,
        monthLabel,
        status,
        monitorId,
      };
      const month = monthMap.get(monthKey);
      if (month) {
        month.days.push(day);
      } else {
        monthMap.set(monthKey, {
          label: monthLabel,
          days: [day],
          firstWeekday: parts.weekday,
        });
      }
    }

    return [...monthMap.entries()].map(([key, month]) => ({ key, ...month }));
  }, [locale, monitors, timeZone]);

  const weekdays = useMemo(
    () =>
      Array.from({ length: 7 }, (_, index) =>
        new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' }).format(
          new Date(Date.UTC(2024, 0, 7 + index)),
        ),
      ),
    [locale],
  );

  return (
    <PublicDialog
      label={t('status_page.calendar')}
      onClose={onClose}
      panelClassName="mx-auto my-auto max-h-[calc(100dvh-32px)] w-[min(96vw,920px)] overflow-y-auto rounded-xl border border-line bg-surface p-5 shadow-2xl sm:p-7"
    >
      <div className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-semibold text-ink">{t('status_page.calendar')}</h2>
          <p className="mt-1 text-sm text-ink-3">{t('status_page.calendar_hint')}</p>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg p-2 text-ink-3 hover:bg-surface-2 hover:text-ink"
          aria-label={t('common.close')}
        >
          <svg
            viewBox="0 0 20 20"
            className="h-5 w-5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            aria-hidden="true"
          >
            <path strokeLinecap="round" d="m5 5 10 10M15 5 5 15" />
          </svg>
        </button>
      </div>

      <div className="grid gap-6 sm:grid-cols-2 lg:grid-cols-3">
        {calendarMonths.map((month) => (
          <section key={month.key} className="min-w-0">
            <h3 className="mb-3 text-sm font-semibold text-ink">{month.label}</h3>
            <div className="mb-2 grid grid-cols-7 gap-1 text-center text-[10px] font-medium text-ink-3">
              {weekdays.map((weekday, index) => (
                <span key={index}>{weekday}</span>
              ))}
            </div>
            <div className="grid grid-cols-7 gap-1">
              {Array.from({ length: month.firstWeekday }).map((_, index) => (
                <span key={'blank-' + month.key + '-' + index} aria-hidden="true" />
              ))}
              {month.days.map((day) => (
                <button
                  key={day.dayStartAt}
                  type="button"
                  title={formatDate(day.dayStartAt, timeZone, locale)}
                  aria-label={
                    formatDate(day.dayStartAt, timeZone, locale) +
                    ': ' +
                    t(
                      day.status === 'up'
                        ? 'status.up'
                        : day.status === 'down'
                          ? 'status.down'
                          : 'status.unknown',
                    )
                  }
                  disabled={day.monitorId === null}
                  onClick={() => {
                    if (day.monitorId !== null) onSelectDay(day.monitorId, day.dayStartAt);
                  }}
                  className={
                    'aspect-square min-w-0 rounded-md text-xs font-medium tabular-nums transition-colors focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink disabled:cursor-default ' +
                    STATUS_CLASS[day.status]
                  }
                >
                  {day.dayNumber}
                </button>
              ))}
            </div>
          </section>
        ))}
      </div>

      <div className="mt-7 flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-line-soft pt-4 text-xs text-ink-2">
        <span className="flex items-center gap-2">
          <i className="h-2.5 w-2.5 rounded-full bg-status-up" />
          {t('status.up')}
        </span>
        <span className="flex items-center gap-2">
          <i className="h-2.5 w-2.5 rounded-full bg-status-down" />
          {t('status.down')}
        </span>
        <span className="flex items-center gap-2">
          <i className="h-2.5 w-2.5 rounded-full bg-surface-3" />
          {t('status.unknown')}
        </span>
      </div>
    </PublicDialog>
  );
}
