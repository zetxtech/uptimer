import { Link } from 'react-router-dom';

import { ADMIN_PATH } from '../app/adminPaths';
import { useI18n } from '../app/I18nContext';
import { UptimerMark } from './UptimerMark';

function formatClockTime(timestamp: number | null, locale: string, timeZone: string): string {
  if (timestamp === null) return '—';
  return new Intl.DateTimeFormat(locale, {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
    timeZone,
  }).format(new Date(timestamp * 1000));
}

export function UptimeRobotHeader({
  siteTitle,
  lastUpdatedAt,
  nextUpdateInSec,
  timeZone,
  onSubscribe,
}: {
  siteTitle: string;
  lastUpdatedAt: number | null;
  nextUpdateInSec: number | null;
  timeZone: string;
  onSubscribe: () => void;
}) {
  const { locale, t } = useI18n();

  return (
    <header className="ui-robot-hero">
      <div className="ui-robot-container ui-robot-hero-inner">
        <Link to="/" className="ui-robot-brand" aria-label={siteTitle}>
          <UptimerMark className="h-[19px] w-[52px] shrink-0 text-white" />
          <span className="truncate">{siteTitle}</span>
        </Link>
        <div className="ui-robot-hero-meta">
          <div className="ui-robot-hero-title">{t('status_page.service_status')}</div>
          <p className="ui-robot-hero-updated">
            {t('status_page.last_updated_next', {
              value: formatClockTime(lastUpdatedAt, locale, timeZone),
              seconds: nextUpdateInSec ?? '—',
            })}
          </p>
        </div>
        <div className="ui-robot-hero-actions">
          <Link
            to={ADMIN_PATH}
            className="ui-robot-admin-link"
            aria-label={t('status_page.admin_portal')}
            title={t('status_page.admin_portal')}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M12 3.25 19.25 6v5.1c0 4.2-2.75 7.55-7.25 9.65-4.5-2.1-7.25-5.45-7.25-9.65V6L12 3.25Z"
              />
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M9.25 11.5V10a2.75 2.75 0 0 1 5.5 0v1.5m-6 0h6.5v4h-6.5z"
              />
            </svg>
            <span>{t('status_page.admin_portal')}</span>
          </Link>

          <button
            type="button"
            onClick={onSubscribe}
            aria-label={t('status_page.subscribe_to_updates')}
            title={t('status_page.subscribe_to_updates')}
            className="ui-robot-subscribe-button"
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              aria-hidden="true"
            >
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"
              />
              <path strokeLinecap="round" strokeLinejoin="round" d="M10 21h4" />
            </svg>
          </button>
        </div>
      </div>
    </header>
  );
}
