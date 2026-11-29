import { useI18n } from './I18nContext';

export function PageLoading() {
  const { t } = useI18n();

  return (
    <div className="flex min-h-screen items-center justify-center bg-surface-2 dark:bg-surface">
      <div
        role="status"
        className="flex items-center gap-3 text-sm text-[color:var(--color-text-secondary)]"
      >
        <span
          aria-hidden="true"
          className="h-5 w-5 animate-spin rounded-full border-2 border-current border-r-transparent motion-reduce:animate-none"
        />
        {t('common.loading')}
      </div>
    </div>
  );
}
