import type { HomepageMonitorCard, UptimeRatingLevel } from '../api/types';
import { useI18n } from '../app/I18nContext';
import { statusLabel } from '../i18n/labels';
import { formatPct } from '../utils/uptime';
import { UptimeBar30d } from './UptimeBar30d';

const STATUS_DOT_CLASS = {
  up: 'ui-robot-dot-up',
  down: 'ui-robot-dot-down',
  maintenance: 'ui-robot-dot-maintenance',
  paused: 'ui-robot-dot-paused',
  unknown: 'ui-robot-dot-unknown',
} as const;

export function UptimeRobotServiceRow({
  monitor,
  uptimePct,
  ratingLevel,
  timeZone,
  onSelect,
  onDayClick,
}: {
  monitor: HomepageMonitorCard;
  uptimePct: number | null;
  ratingLevel: UptimeRatingLevel;
  timeZone: string;
  onSelect: () => void;
  onDayClick: (dayStartAt: number) => void;
}) {
  const { t } = useI18n();

  return (
    <article className="ui-robot-service-row">
      <button type="button" onClick={onSelect} className="ui-robot-service-name">
        <span className="truncate">{monitor.name}</span>
        <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <path strokeLinecap="round" strokeLinejoin="round" d="M4 10h11m-4-4 4 4-4 4" />
        </svg>
      </button>

      <span className="ui-robot-service-uptime" title={t('status_page.last_90_days')}>
        {uptimePct === null ? '—' : formatPct(uptimePct)}
      </span>

      <div className="ui-robot-service-history">
        <UptimeBar30d
          variant="status"
          strip={monitor.uptime_day_strip}
          ratingLevel={ratingLevel}
          maxBars={90}
          timeZone={timeZone}
          onDayClick={onDayClick}
          fillMode="pad"
          blockClassName="h-[18px]"
        />
      </div>

      <span className="ui-robot-service-state" data-status={monitor.status}>
        <span className={"ui-robot-service-state-dot " + STATUS_DOT_CLASS[monitor.status]} />
        {statusLabel(monitor.status, t)}
      </span>
    </article>
  );
}
