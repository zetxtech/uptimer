import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { useI18n } from '../app/I18nContext';
import {
  bumpAdminProbeConfig,
  createAdminProbe,
  deleteAdminProbe,
  fetchAllAdminMonitors,
  fetchAdminProbes,
  patchAdminProbe,
  rotateAdminProbeToken,
  updateMonitor,
} from '../api/client';
import type {
  AdminMonitor,
  AdminProbe,
  CreateAdminProbeInput,
  MonitorProbeMode,
  ProbeKind,
  ProbeScope,
  SupportedLocale,
} from '../api/types';
import { AdminShell } from '../components/AdminShell';
import { EmptyState } from '../components/AdminSection';
import { PublicDialog } from '../components/PublicDialog';
import { Select } from '../components/Select';
import {
  Badge,
  Button,
  FIELD_LABEL_CLASS,
  INPUT_CLASS,
  SELECT_CLASS,
  Skeleton,
  StatusDot,
  cn,
} from '../components/ui';
import { formatDateTime, formatRelativeTime } from '../utils/datetime';

const PROBE_KINDS: ProbeKind[] = ['edgeone', 'durable_object', 'worker', 'server'];
const PROBE_SCOPES: ProbeScope[] = ['domestic', 'overseas'];
const PROBE_MODES: MonitorProbeMode[] = ['worker', 'multi_region'];

const PROBES_QUERY_KEY = ['admin-probes'] as const;
const MONITORS_QUERY_KEY = ['admin-monitors', 'all'] as const;

type Translate = ReturnType<typeof useI18n>['t'];
type ProbeFormState = {
  id: string;
  name: string;
  kind: ProbeKind;
  scope: ProbeScope;
  region: string;
  is_required: boolean;
  offline_after_sec: number;
};

function errorMessage(err: unknown): string | null {
  if (!err) return null;
  return err instanceof Error ? err.message : String(err);
}

function regionLabel(region: string, fallback: string, t: Translate): string {
  switch (region) {
    case 'cn':
      return t('probes.region_cn');
    case 'apac-ne':
      return t('probes.region_apac_ne');
    case 'apac-se':
      return t('probes.region_apac_se');
    case 'weur':
      return t('probes.region_weur');
    case 'eeur':
      return t('probes.region_eeur');
    case 'enam':
      return t('probes.region_enam');
    case 'wnam':
      return t('probes.region_wnam');
    case 'oc':
      return t('probes.region_oc');
    default:
      return fallback;
  }
}

function kindLabel(kind: ProbeKind, t: Translate): string {
  switch (kind) {
    case 'edgeone':
      return t('probes.kind_edgeone');
    case 'durable_object':
      return t('probes.kind_durable_object');
    case 'worker':
      return t('probes.kind_worker');
    case 'server':
      return t('probes.kind_server');
  }
}

function scopeLabel(scope: ProbeScope, t: Translate): string {
  return scope === 'domestic' ? t('probes.scope_domestic') : t('probes.scope_overseas');
}

function healthLabel(status: AdminProbe['health_status'], t: Translate): string {
  switch (status) {
    case 'online':
      return t('probes.health_online');
    case 'offline':
      return t('probes.health_offline');
    case 'waiting':
      return t('probes.health_waiting');
    case 'disabled':
      return t('probes.health_disabled');
  }
}

function healthVariant(status: AdminProbe['health_status']): 'up' | 'down' | 'unknown' {
  if (status === 'online') return 'up';
  if (status === 'offline') return 'down';
  return 'unknown';
}

function ProbeGlobe({ className }: { className?: string }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
    >
      <circle cx="12" cy="12" r="9" />
      <path d="M3.5 9h17M3.5 15h17M12 3c2.3 2.4 3.4 5.4 3.4 9s-1.1 6.6-3.4 9c-2.3-2.4-3.4-5.4-3.4-9S9.7 5.4 12 3Z" />
    </svg>
  );
}

function ProbeCard({
  probe,
  locale,
  t,
  onManage,
}: {
  probe: AdminProbe;
  locale: SupportedLocale;
  t: Translate;
  onManage: (probe: AdminProbe) => void;
}) {
  const status = probe.health_status;
  const lastSeen = probe.last_seen_at
    ? formatRelativeTime(probe.last_seen_at, locale)
    : t('probes.never');
  const lastResult = probe.last_result_at
    ? formatRelativeTime(probe.last_result_at, locale)
    : t('probes.never');

  return (
    <article
      className={cn(
        'min-w-0 rounded-xl border border-line bg-surface p-4 shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition-all duration-150',
        'hover:-translate-y-0.5 hover:border-line-strong hover:shadow-[0_8px_24px_rgba(15,23,42,0.07)]',
        !probe.is_enabled && 'opacity-75',
      )}
    >
      <div className="flex min-w-0 items-start gap-3">
        <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-surface-2 text-ink-2">
          <ProbeGlobe className="h-5 w-5" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="min-w-0 flex-1 truncate text-[15px] font-semibold leading-5 text-ink">
              {regionLabel(probe.region, probe.name, t)}
            </h3>
            <button
              type="button"
              className="ui-icon-btn -mr-1 -mt-1 h-8 w-8 shrink-0"
              aria-label={`${t('probes.manage')}: ${probe.name}`}
              title={t('probes.manage')}
              onClick={() => onManage(probe)}
            >
              <svg viewBox="0 0 24 24" fill="currentColor" className="h-4 w-4" aria-hidden="true">
                <circle cx="5" cy="12" r="1.5" />
                <circle cx="12" cy="12" r="1.5" />
                <circle cx="19" cy="12" r="1.5" />
              </svg>
            </button>
          </div>
          <div className="mt-1.5 flex min-w-0 items-center gap-2 text-[12px] text-ink-2">
            <Badge variant={healthVariant(status)}>{healthLabel(status, t)}</Badge>
            <span className="min-w-0 truncate">{kindLabel(probe.kind, t)}</span>
          </div>
        </div>
      </div>
      <div className="mt-4 grid grid-cols-2 gap-3 border-t border-line-soft pt-3 dark:border-line">
        <div className="min-w-0">
          <div className="text-[11px] font-medium text-ink-3">{t('probes.last_seen')}</div>
          <div
            className="mt-1 truncate text-[13px] font-medium tabular-nums text-ink"
            title={
              probe.last_seen_at ? formatDateTime(probe.last_seen_at, undefined, locale) : undefined
            }
          >
            {lastSeen}
          </div>
        </div>
        <div className="min-w-0">
          <div className="text-[11px] font-medium text-ink-3">{t('probes.last_result')}</div>
          <div
            className="mt-1 truncate text-[13px] font-medium tabular-nums text-ink"
            title={
              probe.last_result_at
                ? formatDateTime(probe.last_result_at, undefined, locale)
                : undefined
            }
          >
            {lastResult}
          </div>
        </div>
      </div>

      <div className="mt-3 flex items-center justify-between gap-2 border-t border-line-soft pt-3 text-[11px] dark:border-line">
        <div className="flex min-w-0 items-center gap-2 text-ink-2">
          <span className="shrink-0 font-mono uppercase">{probe.region}</span>
          <span aria-hidden="true" className="text-ink-3">
            ·
          </span>
          <span className="truncate">{scopeLabel(probe.scope, t)}</span>
          <span aria-hidden="true" className="text-ink-3">
            ·
          </span>
          <span className="shrink-0 font-mono">v{probe.config_version}</span>
        </div>
        {probe.is_required ? (
          <span className="shrink-0 rounded-md bg-surface-2 px-2 py-1 font-medium text-ink-2">
            {t('probes.required')}
          </span>
        ) : null}
      </div>
    </article>
  );
}

function MetricCard({
  label,
  value,
  note,
  tone = 'neutral',
}: {
  label: string;
  value: number;
  note?: string;
  tone?: 'neutral' | 'success' | 'danger' | 'warning';
}) {
  const valueClass = {
    neutral: 'text-ink',
    success: 'text-status-up',
    danger: 'text-status-down',
    warning: 'text-status-paused',
  }[tone];
  const dotClass = {
    neutral: 'bg-ink-3',
    success: 'bg-status-up',
    danger: 'bg-status-down',
    warning: 'bg-status-paused',
  }[tone];

  return (
    <div className="min-h-[96px] rounded-xl border border-line bg-surface px-4 py-3.5 shadow-[0_1px_2px_rgba(15,23,42,0.03)]">
      <div className="flex items-center gap-2 text-[12px] font-medium text-ink-2">
        <span className={cn('h-2 w-2 rounded-full', dotClass)} />
        {label}
      </div>
      <div
        className={cn(
          'mt-2 text-[26px] font-semibold leading-none tracking-[-0.03em] tabular-nums',
          valueClass,
        )}
      >
        {value}
      </div>
      {note ? <div className="mt-2 text-[11px] text-ink-3">{note}</div> : null}
    </div>
  );
}

function ProbeSettingsDialog({
  probe,
  pending,
  rotatePending,
  bumpPending,
  deletePending,
  error,
  onClose,
  onSave,
  onRotate,
  onBump,
  onDelete,
}: {
  probe: AdminProbe;
  pending: boolean;
  rotatePending: boolean;
  bumpPending: boolean;
  deletePending: boolean;
  error: string | null;
  onClose: () => void;
  onSave: (patch: { is_enabled: boolean; is_required: boolean; offline_after_sec: number }) => void;
  onRotate: () => void;
  onBump: () => void;
  onDelete: () => void;
}) {
  const { t } = useI18n();
  const [enabled, setEnabled] = useState(probe.is_enabled);
  const [required, setRequired] = useState(probe.is_required);
  const [offlineAfter, setOfflineAfter] = useState(String(probe.offline_after_sec));
  const [confirmDelete, setConfirmDelete] = useState(false);
  const seconds = Number(offlineAfter);
  const validThreshold = Number.isInteger(seconds) && seconds >= 60 && seconds <= 86400;
  const changed =
    enabled !== probe.is_enabled ||
    required !== probe.is_required ||
    seconds !== probe.offline_after_sec;

  return (
    <PublicDialog
      label={t('probes.settings_title')}
      onClose={onClose}
      panelClassName="w-full max-w-xl p-6"
    >
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-3">
            {t('probes.settings_title')}
          </p>
          <h2 className="mt-1 truncate text-[20px] font-semibold tracking-[-0.02em] text-ink">
            {regionLabel(probe.region, probe.name, t)}
          </h2>
          <p className="mt-1 truncate font-mono text-[12px] text-ink-2">{probe.id}</p>
        </div>
        <Badge variant={healthVariant(probe.health_status)}>
          {healthLabel(probe.health_status, t)}
        </Badge>
      </div>

      <div className="mt-6 space-y-4">
        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300"
          >
            {error}
          </div>
        ) : null}
        <label className="flex items-center justify-between gap-4 rounded-xl border border-line px-4 py-3">
          <span className="min-w-0">
            <span className="block text-[13px] font-medium text-ink">{t('probes.enabled')}</span>
          </span>
          <span className="relative inline-flex h-5 w-9 shrink-0 items-center">
            <input
              type="checkbox"
              className="peer sr-only"
              checked={enabled}
              onChange={(event) => setEnabled(event.target.checked)}
            />
            <span className="absolute inset-0 rounded-full bg-line transition-colors peer-checked:bg-status-up" />
            <span className="absolute left-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform peer-checked:translate-x-4" />
          </span>
        </label>

        <label className="flex items-center justify-between gap-4 rounded-xl border border-line px-4 py-3">
          <span className="min-w-0">
            <span className="block text-[13px] font-medium text-ink">{t('probes.required')}</span>
          </span>
          <span className="relative inline-flex h-5 w-9 shrink-0 items-center">
            <input
              type="checkbox"
              className="peer sr-only"
              checked={required}
              onChange={(event) => setRequired(event.target.checked)}
            />
            <span className="absolute inset-0 rounded-full bg-line transition-colors peer-checked:bg-status-up" />
            <span className="absolute left-0.5 h-4 w-4 rounded-full bg-white shadow-sm transition-transform peer-checked:translate-x-4" />
          </span>
        </label>

        <label className="block space-y-1.5">
          <span className={FIELD_LABEL_CLASS}>{t('probes.offline_after')}</span>
          <input
            type="number"
            className={cn(INPUT_CLASS, 'w-full')}
            value={offlineAfter}
            min={60}
            max={86400}
            step={60}
            onChange={(event) => setOfflineAfter(event.target.value)}
          />
        </label>
      </div>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-2 border-t border-line-soft pt-4 dark:border-line">
        <div className="flex flex-wrap gap-1">
          <Button size="sm" variant="ghost" disabled={rotatePending} onClick={onRotate}>
            {t('probes.rotate')}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={bumpPending}
            title={t('probes.bump_config_hint')}
            onClick={onBump}
          >
            {t('probes.bump_config')}
          </Button>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            size="sm"
            disabled={!changed || !validThreshold || pending}
            onClick={() =>
              onSave({ is_enabled: enabled, is_required: required, offline_after_sec: seconds })
            }
          >
            {t('common.save')}
          </Button>
        </div>
      </div>

      <div className="mt-4 border-t border-line-soft pt-4 dark:border-line">
        {confirmDelete ? (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg bg-red-50 px-3 py-2.5 dark:bg-red-950/30">
            <span className="text-[12px] text-red-700 dark:text-red-300">
              {t('probes.delete_confirm')}
            </span>
            <div className="flex gap-2">
              <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                {t('common.cancel')}
              </Button>
              <Button size="sm" variant="danger" disabled={deletePending} onClick={onDelete}>
                {t('common.delete')}
              </Button>
            </div>
          </div>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            className="text-red-600 hover:bg-red-50 hover:text-red-700 dark:text-red-400 dark:hover:bg-red-950/30"
            onClick={() => setConfirmDelete(true)}
          >
            {t('common.delete')}
          </Button>
        )}
      </div>
    </PublicDialog>
  );
}

function RegisterProbeDialog({
  pending,
  error,
  onClose,
  onSubmit,
}: {
  pending: boolean;
  error: string | null;
  onClose: () => void;
  onSubmit: (input: CreateAdminProbeInput) => void;
}) {
  const { t } = useI18n();
  const [form, setForm] = useState<ProbeFormState>({
    id: '',
    name: '',
    kind: 'edgeone',
    scope: 'domestic',
    region: '',
    is_required: true,
    offline_after_sec: 900,
  });
  const update = <K extends keyof ProbeFormState>(key: K, value: ProbeFormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  return (
    <PublicDialog
      label={t('probes.create_title')}
      onClose={onClose}
      panelClassName="w-full max-w-2xl p-6"
    >
      <div>
        <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-3">
          {t('probes.network_title')}
        </p>
        <h2 className="mt-1 text-[20px] font-semibold tracking-[-0.02em] text-ink">
          {t('probes.create_title')}
        </h2>
        <p className="mt-1 text-[13px] text-ink-2">{t('probes.register_description')}</p>
      </div>
      <form
        className="mt-6 grid gap-4 sm:grid-cols-2"
        onSubmit={(event) => {
          event.preventDefault();
          onSubmit({
            id: form.id.trim(),
            name: form.name.trim(),
            kind: form.kind,
            scope: form.scope,
            region: form.region.trim(),
            is_required: form.is_required,
            offline_after_sec: form.offline_after_sec,
          });
        }}
      >
        {error ? (
          <div
            role="alert"
            className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[12px] text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300 sm:col-span-2"
          >
            {error}
          </div>
        ) : null}
        <label className="block space-y-1.5">
          <span className={FIELD_LABEL_CLASS}>ID</span>
          <input
            className={INPUT_CLASS}
            value={form.id}
            onChange={(event) => update('id', event.target.value)}
            placeholder="probe-apac-ne"
            required
          />
        </label>
        <label className="block space-y-1.5">
          <span className={FIELD_LABEL_CLASS}>{t('common.name')}</span>
          <input
            className={INPUT_CLASS}
            value={form.name}
            onChange={(event) => update('name', event.target.value)}
            placeholder="Asia-Pacific Northeast"
            required
          />
        </label>
        <label className="block space-y-1.5">
          <span className={FIELD_LABEL_CLASS}>{t('common.type')}</span>
          <Select
            className={SELECT_CLASS}
            value={form.kind}
            onChange={(value) => update('kind', value as ProbeKind)}
          >
            {PROBE_KINDS.map((kind) => (
              <option key={kind} value={kind}>
                {kindLabel(kind, t)}
              </option>
            ))}
          </Select>
        </label>
        <label className="block space-y-1.5">
          <span className={FIELD_LABEL_CLASS}>{t('probes.scope')}</span>
          <Select
            className={SELECT_CLASS}
            value={form.scope}
            onChange={(value) => update('scope', value as ProbeScope)}
          >
            {PROBE_SCOPES.map((scope) => (
              <option key={scope} value={scope}>
                {scopeLabel(scope, t)}
              </option>
            ))}
          </Select>
        </label>
        <label className="block space-y-1.5">
          <span className={FIELD_LABEL_CLASS}>{t('probes.region')}</span>
          <input
            className={INPUT_CLASS}
            value={form.region}
            onChange={(event) => update('region', event.target.value)}
            placeholder="apac-ne"
            required
          />
        </label>
        <label className="block space-y-1.5">
          <span className={FIELD_LABEL_CLASS}>{t('probes.offline_after')}</span>
          <input
            className={INPUT_CLASS}
            type="number"
            min={60}
            max={86400}
            step={60}
            value={form.offline_after_sec}
            onChange={(event) => update('offline_after_sec', Number(event.target.value))}
            required
          />
        </label>
        <label className="flex items-center gap-2 text-[13px] text-ink-2 sm:col-span-2">
          <input
            type="checkbox"
            checked={form.is_required}
            onChange={(event) => update('is_required', event.target.checked)}
          />
          {t('probes.required')}
        </label>
        <div className="flex justify-end gap-2 border-t border-line-soft pt-4 dark:border-line sm:col-span-2">
          <Button size="sm" variant="ghost" onClick={onClose}>
            {t('common.cancel')}
          </Button>
          <Button
            size="sm"
            type="submit"
            disabled={pending || !form.id.trim() || !form.name.trim() || !form.region.trim()}
          >
            {pending ? t('common.loading') : t('probes.create_title')}
          </Button>
        </div>
      </form>
    </PublicDialog>
  );
}

function ProbeTokenDialog({
  issued,
  onClose,
}: {
  issued: { probeId: string; token: string };
  onClose: () => void;
}) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);

  return (
    <PublicDialog
      label={t('probes.token_once')}
      onClose={onClose}
      panelClassName="w-full max-w-xl p-6"
    >
      <div className="flex items-start gap-3">
        <div className="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300">
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.7"
            className="h-5 w-5"
            aria-hidden="true"
          >
            <path
              strokeLinecap="round"
              strokeLinejoin="round"
              d="M7 10V7a5 5 0 0110 0v3m-11 0h12a2 2 0 012 2v7a2 2 0 01-2 2H6a2 2 0 01-2-2v-7a2 2 0 012-2Zm5 4v3"
            />
          </svg>
        </div>
        <div className="min-w-0">
          <h2 className="text-[18px] font-semibold text-ink">{t('probes.token_once')}</h2>
          <p className="mt-1 text-[13px] text-ink-2">{issued.probeId}</p>
        </div>
      </div>
      <div className="mt-5 rounded-xl border border-line bg-surface-2 p-3 dark:bg-surface-2">
        <code className="block break-all font-mono text-[12px] leading-5 text-ink">
          {issued.token}
        </code>
      </div>
      <div className="mt-5 flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onClose}>
          {t('common.close')}
        </Button>
        <Button
          size="sm"
          onClick={() => {
            void navigator.clipboard
              .writeText(issued.token)
              .then(() => setCopied(true))
              .catch(() => setCopied(false));
          }}
        >
          {copied ? t('common.copied') : t('common.copy')}
        </Button>
      </div>
    </PublicDialog>
  );
}

export function AdminProbes() {
  const { locale, t } = useI18n();
  const queryClient = useQueryClient();
  const [showCreate, setShowCreate] = useState(false);
  const [selectedProbe, setSelectedProbe] = useState<AdminProbe | null>(null);
  const [issued, setIssued] = useState<{ probeId: string; token: string } | null>(null);

  const probesQuery = useQuery({
    queryKey: PROBES_QUERY_KEY,
    queryFn: fetchAdminProbes,
    refetchInterval: 30000,
  });
  const monitorsQuery = useQuery({
    queryKey: MONITORS_QUERY_KEY,
    queryFn: () => fetchAllAdminMonitors(),
  });

  const invalidateProbes = () => {
    void queryClient.invalidateQueries({ queryKey: PROBES_QUERY_KEY });
  };

  const createMutation = useMutation({
    mutationFn: (input: CreateAdminProbeInput) => createAdminProbe(input),
    onSuccess: (result, input) => {
      setShowCreate(false);
      setIssued({ probeId: result.probe?.id ?? input.id, token: result.token });
      invalidateProbes();
    },
  });
  const patchMutation = useMutation({
    mutationFn: (input: {
      id: string;
      patch: { is_enabled?: boolean; is_required?: boolean; offline_after_sec?: number };
    }) => patchAdminProbe(input.id, input.patch),
    onSuccess: () => {
      setSelectedProbe(null);
      invalidateProbes();
    },
  });
  const rotateMutation = useMutation({
    mutationFn: (id: string) => rotateAdminProbeToken(id),
    onSuccess: (result) => {
      setSelectedProbe(null);
      setIssued({ probeId: result.probe_id, token: result.token });
      invalidateProbes();
    },
  });
  const bumpMutation = useMutation({
    mutationFn: (id: string) => bumpAdminProbeConfig(id),
    onSuccess: invalidateProbes,
  });
  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteAdminProbe(id),
    onSuccess: () => {
      setSelectedProbe(null);
      invalidateProbes();
    },
  });
  const monitorModeMutation = useMutation({
    mutationFn: (input: { id: number; probe_mode: MonitorProbeMode }) =>
      updateMonitor(input.id, { probe_mode: input.probe_mode }),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: MONITORS_QUERY_KEY }),
  });

  const openCreateDialog = () => {
    createMutation.reset();
    setShowCreate(true);
  };
  const openProbeSettings = (probe: AdminProbe) => {
    patchMutation.reset();
    rotateMutation.reset();
    bumpMutation.reset();
    deleteMutation.reset();
    setSelectedProbe(probe);
  };

  const probes = probesQuery.data?.probes ?? [];
  const enabledProbes = probes.filter((probe) => probe.is_enabled);
  const disabledProbes = probes.filter((probe) => !probe.is_enabled);
  const monitors: AdminMonitor[] = monitorsQuery.data?.monitors ?? [];
  const multiRegionMonitors = monitors.filter((monitor) => monitor.probe_mode === 'multi_region');
  const healthCounts = enabledProbes.reduce(
    (counts, probe) => {
      counts[probe.health_status] += 1;
      return counts;
    },
    { online: 0, offline: 0, waiting: 0, disabled: 0 },
  );
  const actionError =
    errorMessage(createMutation.error) ??
    errorMessage(patchMutation.error) ??
    errorMessage(rotateMutation.error) ??
    errorMessage(bumpMutation.error) ??
    errorMessage(deleteMutation.error) ??
    errorMessage(monitorModeMutation.error);
  const settingsError =
    errorMessage(patchMutation.error) ??
    errorMessage(rotateMutation.error) ??
    errorMessage(bumpMutation.error) ??
    errorMessage(deleteMutation.error);
  const registerError = errorMessage(createMutation.error);
  return (
    <AdminShell active="probes" layout="sidebar">
      <main className="mx-auto min-w-0 w-full max-w-[1280px] space-y-8 px-4 pb-14 pt-7 sm:px-7 lg:px-10">
        <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0">
            <div className="mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-3">
              <span>{t('probes.network_title')}</span>
              <span aria-hidden="true" className="h-1 w-1 rounded-full bg-ink-3" />
              <span>
                {enabledProbes.length} {t('probes.active_probes')}
              </span>
            </div>
            <h1 className="text-[26px] font-semibold leading-tight tracking-[-0.035em] text-ink sm:text-[30px]">
              {t('probes.title')}
            </h1>
            <p className="mt-2 max-w-[680px] text-[13px] leading-5 text-ink-2">
              {t('probes.subtitle')}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              size="sm"
              variant="secondary"
              disabled={probesQuery.isFetching || monitorsQuery.isFetching}
              onClick={() => void Promise.all([probesQuery.refetch(), monitorsQuery.refetch()])}
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="h-4 w-4"
                aria-hidden="true"
              >
                <path d="M20 7v5h-5M4 17v-5h5" />
                <path d="M5.6 9A7 7 0 0118 6l2 1M4 17l2 1a7 7 0 0012.4-3" />
              </svg>
              {t('common.refresh')}
            </Button>
            <Button size="sm" onClick={openCreateDialog}>
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                className="h-4 w-4"
                aria-hidden="true"
              >
                <path d="M12 5v14M5 12h14" />
              </svg>
              {t('probes.create_title')}
            </Button>
          </div>
        </header>

        {actionError ? (
          <div
            role="alert"
            className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-[13px] text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300"
          >
            {actionError}
          </div>
        ) : null}

        <section
          aria-label={t('probes.network_title')}
          className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"
        >
          <MetricCard
            label={t('probes.summary_total')}
            value={enabledProbes.length}
            note={t('probes.active_probes')}
          />
          <MetricCard
            label={t('probes.summary_online')}
            value={healthCounts.online}
            note={`${enabledProbes.length ? Math.round((healthCounts.online / enabledProbes.length) * 100) : 0}%`}
            tone="success"
          />
          <MetricCard
            label={t('probes.summary_offline')}
            value={healthCounts.offline}
            tone={healthCounts.offline > 0 ? 'danger' : 'neutral'}
          />
          <MetricCard
            label={t('probes.summary_waiting')}
            value={healthCounts.waiting}
            tone={healthCounts.waiting > 0 ? 'warning' : 'neutral'}
          />
        </section>

        <section className="space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 className="text-[17px] font-semibold tracking-[-0.02em] text-ink">
                {t('probes.network_title')}
              </h2>
              <p className="mt-1 text-[12px] text-ink-2">{t('probes.network_description')}</p>
            </div>
            {probesQuery.data ? (
              <div className="flex items-center gap-2 text-[12px] tabular-nums text-ink-2">
                <StatusDot
                  status={
                    healthCounts.offline > 0 ? 'down' : healthCounts.waiting > 0 ? 'unknown' : 'up'
                  }
                  pulse={healthCounts.offline > 0}
                  size="sm"
                />
                <span>
                  {healthCounts.online} / {enabledProbes.length}{' '}
                  {t('probes.summary_online').toLowerCase()}
                </span>
              </div>
            ) : null}
          </div>

          {probesQuery.isError ? (
            <div
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 px-4 py-4 text-[13px] text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300"
            >
              <p>{errorMessage(probesQuery.error)}</p>
              <Button
                size="sm"
                variant="secondary"
                className="mt-3"
                disabled={probesQuery.isFetching}
                onClick={() => void probesQuery.refetch()}
              >
                {t('common.retry')}
              </Button>
            </div>
          ) : probesQuery.isLoading ? (
            <div
              className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4"
              role="status"
              aria-busy="true"
            >
              {Array.from({ length: 8 }, (_, index) => (
                <div key={index} className="rounded-xl border border-line bg-surface p-4">
                  <div className="flex items-center gap-3">
                    <Skeleton className="h-10 w-10 rounded-xl" />
                    <div className="flex-1 space-y-2">
                      <Skeleton className="h-4 w-28" />
                      <Skeleton className="h-3 w-20" />
                    </div>
                  </div>
                  <div className="mt-5 grid grid-cols-2 gap-3">
                    <Skeleton className="h-8 w-full" />
                    <Skeleton className="h-8 w-full" />
                  </div>
                </div>
              ))}
            </div>
          ) : enabledProbes.length === 0 ? (
            <div className="rounded-xl border border-line bg-surface px-5">
              <EmptyState
                icon="pulse"
                title={t('probes.empty')}
                description={t('probes.empty_help')}
                action={
                  <Button size="sm" onClick={openCreateDialog}>
                    {t('probes.create_title')}
                  </Button>
                }
              />
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              {enabledProbes.map((probe) => (
                <ProbeCard
                  key={probe.id}
                  probe={probe}
                  locale={locale}
                  t={t}
                  onManage={openProbeSettings}
                />
              ))}
            </div>
          )}

          {disabledProbes.length > 0 ? (
            <details className="group rounded-xl border border-line bg-surface">
              <summary className="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3.5 text-[13px] font-medium text-ink [&::-webkit-details-marker]:hidden">
                <span>
                  {t('probes.disabled_title')}{' '}
                  <span className="ml-1 text-ink-3">{disabledProbes.length}</span>
                </span>
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="h-4 w-4 text-ink-3 transition-transform group-open:rotate-180"
                  aria-hidden="true"
                >
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </summary>
              <div className="grid gap-3 border-t border-line-soft p-3 dark:border-line sm:grid-cols-2 xl:grid-cols-4">
                {disabledProbes.map((probe) => (
                  <ProbeCard
                    key={probe.id}
                    probe={probe}
                    locale={locale}
                    t={t}
                    onManage={openProbeSettings}
                  />
                ))}
              </div>
            </details>
          ) : null}
        </section>

        <section className="space-y-4">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 className="text-[17px] font-semibold tracking-[-0.02em] text-ink">
                {t('probes.routing_title')}
              </h2>
              <p className="mt-1 text-[12px] text-ink-2">{t('probes.routing_description')}</p>
            </div>
            {monitorsQuery.data ? (
              <div className="text-[12px] tabular-nums text-ink-2">
                <span className="font-semibold text-ink">{multiRegionMonitors.length}</span> /{' '}
                {monitors.length} {t('probes.multi_region_monitors')}
              </div>
            ) : null}
          </div>

          {monitorsQuery.isError ? (
            <div
              role="alert"
              className="rounded-xl border border-red-200 bg-red-50 px-4 py-4 text-[13px] text-red-700 dark:border-red-900 dark:bg-red-950/30 dark:text-red-300"
            >
              <p>{errorMessage(monitorsQuery.error)}</p>
              <Button
                size="sm"
                variant="secondary"
                className="mt-3"
                disabled={monitorsQuery.isFetching}
                onClick={() => void monitorsQuery.refetch()}
              >
                {t('common.retry')}
              </Button>
            </div>
          ) : monitorsQuery.isLoading ? (
            <div className="grid gap-3 md:grid-cols-2" role="status" aria-busy="true">
              {Array.from({ length: 4 }, (_, index) => (
                <div
                  key={index}
                  className="flex flex-col gap-3 rounded-xl border border-line bg-surface p-4 sm:flex-row sm:items-center"
                >
                  <Skeleton className="h-9 w-9 rounded-lg" />
                  <div className="flex-1 space-y-2">
                    <Skeleton className="h-4 w-40" />
                    <Skeleton className="h-3 w-24" />
                  </div>
                  <Skeleton className="h-9 w-full sm:w-40" />
                </div>
              ))}
            </div>
          ) : monitors.length === 0 ? (
            <div className="rounded-xl border border-line bg-surface px-5">
              <EmptyState
                icon="pulse"
                title={t('admin_dashboard.no_monitors_yet')}
                description={t('probes.monitor_mode_hint')}
              />
            </div>
          ) : (
            <div className="grid gap-2 md:grid-cols-2">
              {monitors.map((monitor) => (
                <div
                  key={monitor.id}
                  className="flex min-w-0 flex-col gap-3 rounded-xl border border-line bg-surface px-4 py-3 transition-colors hover:border-line-strong sm:flex-row sm:items-center"
                >
                  <div className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-surface-2 text-ink-2">
                    <svg
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.7"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      className="h-[17px] w-[17px]"
                      aria-hidden="true"
                    >
                      <rect x="3" y="4" width="18" height="13" rx="2" />
                      <path d="M8 21h8m-4-4v4" />
                    </svg>
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-medium text-ink">{monitor.name}</div>
                    <div className="mt-0.5 flex items-center gap-1.5 text-[11px] text-ink-3">
                      <span className="uppercase">{monitor.type}</span>
                      {monitor.display_url || monitor.target ? (
                        <>
                          <span aria-hidden="true">·</span>
                          <span className="truncate">{monitor.display_url ?? monitor.target}</span>
                        </>
                      ) : null}
                    </div>
                  </div>
                  <Select
                    className={cn(SELECT_CLASS, 'ui-compact w-full shrink-0 sm:w-[10.5rem]')}
                    value={monitor.probe_mode ?? 'worker'}
                    disabled={monitorModeMutation.isPending}
                    aria-label={`${t('probes.region_mode')}: ${monitor.name}`}
                    onChange={(value) =>
                      monitorModeMutation.mutate({
                        id: monitor.id,
                        probe_mode: value as MonitorProbeMode,
                      })
                    }
                  >
                    {PROBE_MODES.map((mode) => (
                      <option key={mode} value={mode}>
                        {mode === 'worker'
                          ? t('probes.mode_worker')
                          : t('probes.mode_multi_region')}
                      </option>
                    ))}
                  </Select>
                </div>
              ))}
            </div>
          )}
        </section>
      </main>

      {showCreate ? (
        <RegisterProbeDialog
          pending={createMutation.isPending}
          error={registerError}
          onClose={() => setShowCreate(false)}
          onSubmit={(input) => createMutation.mutate(input)}
        />
      ) : null}
      {selectedProbe ? (
        <ProbeSettingsDialog
          key={selectedProbe.id}
          probe={selectedProbe}
          pending={patchMutation.isPending}
          rotatePending={rotateMutation.isPending}
          bumpPending={bumpMutation.isPending}
          deletePending={deleteMutation.isPending}
          error={settingsError}
          onClose={() => setSelectedProbe(null)}
          onSave={(patch) => patchMutation.mutate({ id: selectedProbe.id, patch })}
          onRotate={() => rotateMutation.mutate(selectedProbe.id)}
          onBump={() => bumpMutation.mutate(selectedProbe.id)}
          onDelete={() => deleteMutation.mutate(selectedProbe.id)}
        />
      ) : null}
      {issued ? <ProbeTokenDialog issued={issued} onClose={() => setIssued(null)} /> : null}
    </AdminShell>
  );
}
