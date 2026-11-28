import { useI18n } from '../app/I18nContext';
import { PublicDialog } from './PublicDialog';

export function UptimeRobotSubscribeDialog({
  enabled,
  permission,
  message,
  onEnable,
  onDisable,
  onClose,
}: {
  enabled: boolean;
  permission: NotificationPermission | 'unsupported';
  message: string | null;
  onEnable: () => void;
  onDisable: () => void;
  onClose: () => void;
}) {
  const { t } = useI18n();

  return (
    <PublicDialog
      label={t('status_page.subscribe_to_updates')}
      onClose={onClose}
      panelClassName="mx-auto my-auto w-[min(94vw,480px)] rounded-xl border border-line bg-surface p-6 shadow-2xl sm:p-7"
    >
      <div className="mb-5 flex items-start gap-4">
        <span className="grid h-11 w-11 shrink-0 place-items-center rounded-xl bg-status-up/10 text-status-up">
          <svg viewBox="0 0 24 24" className="h-6 w-6" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
            <path strokeLinecap="round" strokeLinejoin="round" d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9" />
            <path strokeLinecap="round" strokeLinejoin="round" d="M10 21h4" />
          </svg>
        </span>
        <div className="min-w-0">
          <h2 className="text-lg font-semibold text-ink">{t('status_page.subscribe_to_updates')}</h2>
          <p className="mt-1 text-sm leading-relaxed text-ink-3">{t('status_page.subscribe_browser_description')}</p>
        </div>
      </div>

      {message && (
        <p className="mb-4 rounded-lg bg-surface-2 px-3 py-2 text-sm text-ink-2">{message}</p>
      )}

      {enabled ? (
        <button type="button" onClick={onDisable} className="w-full rounded-lg border border-line px-4 py-3 text-sm font-semibold text-ink transition-colors hover:bg-surface-2">
          {t('status_page.disable_notifications')}
        </button>
      ) : (
        <button
          type="button"
          onClick={onEnable}
          disabled={permission === 'unsupported' || permission === 'denied'}
          className="w-full rounded-lg bg-status-up px-4 py-3 text-sm font-semibold text-white transition-colors hover:brightness-95 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t('status_page.enable_notifications')}
        </button>
      )}

      {permission === 'denied' && (
        <p className="mt-3 text-xs text-status-down">{t('status_page.notifications_blocked')}</p>
      )}
      {permission === 'unsupported' && (
        <p className="mt-3 text-xs text-ink-3">{t('status_page.notifications_unsupported')}</p>
      )}

      <button type="button" onClick={onClose} className="mt-4 w-full rounded-lg py-2 text-sm font-medium text-ink-3 hover:bg-surface-2 hover:text-ink">
        {t('common.close')}
      </button>
    </PublicDialog>
  );
}
