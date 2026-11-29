import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from './AuthContext';
import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { ADMIN_LOGIN_PATH } from './adminPaths';
import { useI18n } from './I18nContext';
import { PageLoading } from './PageLoading';
import { Button } from '../components/ui';

export function ProtectedRoute({ children }: { children: ReactNode }) {
  const { isAuthenticated, ensureValidToken } = useAuth();
  const location = useLocation();
  const { t } = useI18n();
  const [checked, setChecked] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (isAuthenticated) return;
    let cancelled = false;
    ensureValidToken()
      .then(() => {
        if (cancelled) return;
        setChecked(true);
      })
      .catch(() => {
        if (cancelled) return;
        setFailed(true);
        setChecked(true);
      });
    return () => {
      cancelled = true;
    };
  }, [ensureValidToken, isAuthenticated, attempt]);

  if (isAuthenticated) return <>{children}</>;

  if (!checked) {
    return <PageLoading />;
  }

  if (failed) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-surface-2 px-6 dark:bg-surface">
        <div role="alert" className="flex max-w-sm flex-col items-center gap-4 text-center">
          <p className="text-sm text-[color:var(--color-text-secondary)]">
            {t('common.loading_failed')}
          </p>
          <Button
            onClick={() => {
              setFailed(false);
              setChecked(false);
              setAttempt((value) => value + 1);
            }}
          >
            {t('common.retry')}
          </Button>
        </div>
      </div>
    );
  }

  return <Navigate to={ADMIN_LOGIN_PATH} state={{ from: location }} replace />;
}
