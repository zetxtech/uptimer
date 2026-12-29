import { useEffect, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import {
  ApiError,
  fetchAdminSettings,
  fetchCloudflareUsage,
  putCloudflareUsageConfig,
} from '../api/client';
import type { CloudflareUsageMetric, CloudflareUsageMetricKey } from '../api/types';
import { useI18n } from '../app/I18nContext';
import type { MessageKey } from '../i18n/messages';
import { AdminShell } from '../components/AdminShell';
import {
  Button,
  Card,
  FIELD_HELP_CLASS,
  FIELD_LABEL_CLASS,
  INPUT_CLASS,
  Skeleton,
  Toast,
  ToastStack,
  cn,
} from '../components/ui';
import {
  formatDateTime,
  formatRelativeTime,
  formatTime,
  type Locale,
  type TimeZone,
} from '../utils/datetime';

type Notice = { tone: 'success' | 'danger'; title: string };

function formatError(err: unknown): string | undefined {
  if (!err) return undefined;
  if (err instanceof ApiError) return `${err.code}: ${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}

function compactNumber(value: number, locale: Locale, digits = 1): string {
  try {
    return new Intl.NumberFormat(locale, {
      notation: 'compact',
      maximumFractionDigits: digits,
    }).format(value);
  } catch {
    return String(Math.round(value));
  }
}

function formatBytes(value: number, locale: Locale): string {
  if (!Number.isFinite(value) || value <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let size = value;
  let unit = 0;
  while (size >= 1024 && unit < units.length - 1) {
    size /= 1024;
    unit += 1;
  }
  let formatted: string;
  try {
    formatted = new Intl.NumberFormat(locale, {
      maximumFractionDigits: size >= 10 ? 1 : 2,
    }).format(size);
  } catch {
    formatted = size >= 10 ? size.toFixed(1) : size.toFixed(2);
  }
  return `${formatted} ${units[unit]}`;
}

function formatMetricValue(metric: CloudflareUsageMetric, locale: Locale): string {
  switch (metric.unit) {
    case 'bytes':
      return formatBytes(metric.value, locale);
    case 'ms_per_request':
      return `${metric.value.toFixed(1)} ms`;
    case 'gb_s':
      return metric.value >= 1000
        ? `${(metric.value / 1000).toFixed(2)}k GB-s`
        : `${metric.value.toFixed(1)} GB-s`;
    default:
      return compactNumber(metric.value, locale);
  }
}

function formatTooltipValue(value: number, metric: CloudflareUsageMetric, locale: Locale): string {
  switch (metric.unit) {
    case 'bytes':
      return formatBytes(value, locale);
    case 'ms_per_request':
      return `${value.toFixed(2)} ms`;
    case 'gb_s':
      return `${value.toFixed(2)} GB-s`;
    default:
      return compactNumber(value, locale, 2);
  }
}

function formatLimitValue(metric: CloudflareUsageMetric, locale: Locale): string {
  if (metric.limit === null) return '';
  if (metric.unit === 'bytes') return formatBytes(metric.limit, locale);
  if (metric.unit === 'ms_per_request') return `${compactNumber(metric.limit, locale, 0)} ms`;
  if (metric.unit === 'gb_s') return `${compactNumber(metric.limit, locale, 0)} GB-s`;
  return compactNumber(metric.limit, locale, 0);
}

const METRIC_LABEL_KEYS: Record<CloudflareUsageMetricKey, MessageKey> = {
  workers_requests: 'cloudflare_usage.metric.workers_requests',
  workers_cpu: 'cloudflare_usage.metric.workers_cpu',
  d1_rows_read: 'cloudflare_usage.metric.d1_rows_read',
  d1_rows_written: 'cloudflare_usage.metric.d1_rows_written',
  do_requests: 'cloudflare_usage.metric.do_requests',
  do_duration: 'cloudflare_usage.metric.do_duration',
  kv_reads: 'cloudflare_usage.metric.kv_reads',
  kv_writes: 'cloudflare_usage.metric.kv_writes',
  kv_deletes: 'cloudflare_usage.metric.kv_deletes',
  kv_lists: 'cloudflare_usage.metric.kv_lists',
  d1_storage: 'cloudflare_usage.metric.d1_storage',
  kv_storage: 'cloudflare_usage.metric.kv_storage',
};

const METRIC_HELP_KEYS: Partial<Record<CloudflareUsageMetricKey, MessageKey>> = {
  workers_cpu: 'cloudflare_usage.metric.workers_cpu_help',
  d1_rows_read: 'cloudflare_usage.metric.d1_rows_read_help',
  d1_rows_written: 'cloudflare_usage.metric.d1_rows_written_help',
  do_duration: 'cloudflare_usage.metric.do_duration_help',
};

const METRIC_GROUPS: Array<{ labelKey: MessageKey; keys: CloudflareUsageMetricKey[] }> = [
  { labelKey: 'cloudflare_usage.group.workers', keys: ['workers_requests', 'workers_cpu'] },
  {
    labelKey: 'cloudflare_usage.group.d1',
    keys: ['d1_rows_read', 'd1_rows_written', 'd1_storage'],
  },
  { labelKey: 'cloudflare_usage.group.do', keys: ['do_requests', 'do_duration'] },
  {
    labelKey: 'cloudflare_usage.group.kv',
    keys: ['kv_reads', 'kv_writes', 'kv_deletes', 'kv_lists', 'kv_storage'],
  },
];

const CHART_KEYS: CloudflareUsageMetricKey[] = [
  'workers_requests',
  'workers_cpu',
  'd1_rows_read',
  'do_duration',
];

/** Metrics whose number describes the account's current state, not today's consumption. */
const SNAPSHOT_KEYS: CloudflareUsageMetricKey[] = ['d1_storage', 'kv_storage'];

function toneForRatio(ratio: number | null): { bar: string; text: string } {
  if (ratio === null) return { bar: 'bg-accent', text: 'text-ink-3' };
  if (ratio >= 1) return { bar: 'bg-status-down', text: 'text-status-down' };
  if (ratio >= 0.8) return { bar: 'bg-status-paused', text: 'text-status-paused' };
  return { bar: 'bg-status-up', text: 'text-ink-3' };
}

function UsageTile({
  metric,
  locale,
  t,
}: {
  metric: CloudflareUsageMetric;
  locale: Locale;
  t: (key: MessageKey) => string;
}) {
  const ratio = metric.limit !== null && metric.limit > 0 ? metric.value / metric.limit : null;
  const tone = toneForRatio(ratio);
  const width = ratio === null ? 0 : Math.min(100, Math.max(2, ratio * 100));
  const snapshot = SNAPSHOT_KEYS.includes(metric.key);
  return (
    <Card className="flex flex-col gap-2 p-4">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[12px] font-medium text-ink-2">
          {t(METRIC_LABEL_KEYS[metric.key])}
        </span>
        {ratio !== null ? (
          <span className={cn('text-[11px] font-semibold tabular-nums', tone.text)}>
            {(ratio * 100).toFixed(ratio >= 0.1 ? 0 : 1)}%
          </span>
        ) : null}
      </div>
      <div className="flex items-baseline gap-1.5">
        <span className="text-[22px] font-semibold tracking-[-0.02em] text-ink tabular-nums">
          {formatMetricValue(metric, locale)}
        </span>
        {metric.limit !== null ? (
          <span className="text-[11px] text-ink-3">/ {formatLimitValue(metric, locale)}</span>
        ) : null}
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-line">
        <div className={cn('h-full rounded-full', tone.bar)} style={{ width: `${width}%` }} />
      </div>
      <p className="text-[11px] text-ink-3">
        {METRIC_HELP_KEYS[metric.key]
          ? t(METRIC_HELP_KEYS[metric.key]!)
          : snapshot
            ? t('cloudflare_usage.storage_now')
            : t('cloudflare_usage.today')}
      </p>
    </Card>
  );
}

function UsageChart({
  metric,
  locale,
  timeZone,
  t,
}: {
  metric: CloudflareUsageMetric;
  locale: Locale;
  timeZone: TimeZone;
  t: (key: MessageKey) => string;
}) {
  const color = 'var(--color-accent)';
  const data = metric.series;
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[12px] font-medium text-ink-2">
          {t(METRIC_LABEL_KEYS[metric.key])}
        </span>
        <span className="text-[12px] font-semibold text-ink tabular-nums">
          {formatMetricValue(metric, locale)}
        </span>
      </div>
      <div className="h-[120px]">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: 0 }}>
            <CartesianGrid stroke="var(--color-border-light)" vertical={false} />
            <XAxis
              dataKey="t"
              type="number"
              domain={['dataMin', 'dataMax']}
              tickFormatter={(value: number) => formatTime(value, { timeZone, locale })}
              minTickGap={42}
              tick={{ fontSize: 10, fill: 'var(--color-text-muted)' }}
              axisLine={false}
              tickLine={false}
            />
            <YAxis
              width={46}
              tickFormatter={(value: number) =>
                metric.unit === 'bytes'
                  ? formatBytes(value, locale)
                  : metric.unit === 'ms_per_request'
                    ? `${value.toFixed(0)} ms`
                    : compactNumber(value, locale, 0)
              }
              tick={{ fontSize: 10, fill: 'var(--color-text-muted)' }}
              axisLine={false}
              tickLine={false}
            />
            <Tooltip
              formatter={(value: number | string) =>
                formatTooltipValue(Number(value), metric, locale)
              }
              labelFormatter={(label: number | string) =>
                formatDateTime(Number(label), timeZone, locale)
              }
              contentStyle={{
                backgroundColor: 'var(--color-card)',
                border: '1px solid var(--color-border)',
                borderRadius: 10,
                fontSize: 11,
                padding: '6px 10px',
              }}
              labelStyle={{ color: 'var(--color-text-muted)', fontSize: 11 }}
              itemStyle={{ color: 'var(--color-text-primary)', fontSize: 11, fontWeight: 600 }}
            />
            <Area
              type="monotone"
              dataKey="v"
              stroke={color}
              strokeWidth={1.6}
              fill={color}
              fillOpacity={0.14}
              isAnimationActive={false}
              dot={false}
            />
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </Card>
  );
}

export function AdminCloudflare() {
  const { t, locale } = useI18n();
  const queryClient = useQueryClient();
  const [notice, setNotice] = useState<Notice | null>(null);
  const [editing, setEditing] = useState(false);
  const [accountId, setAccountId] = useState('');
  const [tokenSecret, setTokenSecret] = useState('');

  const usageQuery = useQuery({
    queryKey: ['admin-cloudflare-usage'],
    queryFn: fetchCloudflareUsage,
    refetchInterval: 60_000,
    staleTime: 30_000,
  });
  const settingsQuery = useQuery({ queryKey: ['admin-settings'], queryFn: fetchAdminSettings });

  const settings = settingsQuery.data?.settings;
  const siteTitle = settings?.site_title?.trim() || 'Uptimer';
  const timeZone = settings?.site_timezone || 'UTC';

  useEffect(() => {
    document.title = `${siteTitle} · ${t('cloudflare_usage.title')}`;
  }, [siteTitle, t]);

  const usage = usageQuery.data;
  useEffect(() => {
    if (!usage || editing) return;
    setAccountId(usage.account_id ?? '');
    setTokenSecret(usage.token_secret);
  }, [usage, editing]);

  const saveMut = useMutation({
    mutationFn: () => {
      const secret = tokenSecret.trim();
      return putCloudflareUsageConfig({
        account_id: accountId.trim(),
        ...(secret === '' ? {} : { token_secret: secret }),
      });
    },
    onSuccess: async () => {
      setEditing(false);
      setNotice({ tone: 'success', title: t('cloudflare_usage.config_saved') });
      await queryClient.invalidateQueries({ queryKey: ['admin-cloudflare-usage'] });
      await usageQuery.refetch();
    },
    onError: (err) => {
      const detail = formatError(err);
      setNotice({
        tone: 'danger',
        title: detail
          ? `${t('cloudflare_usage.config_failed')} ${detail}`
          : t('cloudflare_usage.config_failed'),
      });
    },
  });

  const metricsByKey = useMemo(() => {
    const map = new Map<CloudflareUsageMetricKey, CloudflareUsageMetric>();
    for (const metric of usage?.metrics ?? []) map.set(metric.key, metric);
    return map;
  }, [usage?.metrics]);

  const showConfigForm = usage !== undefined && (!usage.configured || editing);

  return (
    <AdminShell active="cloudflare" layout="sidebar">
      <main className="mx-auto min-w-0 w-full max-w-[1280px] space-y-8 px-4 pb-14 pt-7 sm:px-7 lg:px-10">
        <header className="flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
          <div className="min-w-0">
            <div className="mb-2 flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.14em] text-ink-3">
              <span>Cloudflare</span>
            </div>
            <h1 className="text-[26px] font-semibold leading-tight tracking-[-0.035em] text-ink sm:text-[30px]">
              {t('cloudflare_usage.title')}
            </h1>
            <p className="mt-2 max-w-[680px] text-[13px] leading-5 text-ink-2">
              {t('cloudflare_usage.subtitle')}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            {usage?.fetched_at ? (
              <span className="hidden text-[12px] text-ink-3 sm:inline">
                {t('cloudflare_usage.updated').replace(
                  '{time}',
                  formatRelativeTime(usage.fetched_at, locale),
                )}
              </span>
            ) : null}
            <Button
              size="sm"
              variant="secondary"
              disabled={usageQuery.isFetching}
              onClick={() => void usageQuery.refetch()}
            >
              {t('common.refresh')}
            </Button>
          </div>
        </header>

        {usageQuery.isPending ? (
          <div className="grid gap-4 md:grid-cols-3">
            {[0, 1, 2].map((index) => (
              <Skeleton key={index} className="h-[124px] rounded-xl" />
            ))}
          </div>
        ) : null}

        {usage === undefined && usageQuery.isError ? (
          <Card className="p-5">
            <p className="text-[13px] text-status-down">{formatError(usageQuery.error)}</p>
          </Card>
        ) : null}

        {showConfigForm ? (
          <Card className="p-5">
            <h2 className="text-[15px] font-semibold text-ink">
              {usage.configured
                ? t('cloudflare_usage.edit_title')
                : t('cloudflare_usage.unconfigured_title')}
            </h2>
            <p className="mt-2 max-w-[760px] text-[13px] leading-5 text-ink-2">
              {t('cloudflare_usage.unconfigured_body')}
            </p>
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <label className="space-y-1.5">
                <span className={FIELD_LABEL_CLASS}>{t('cloudflare_usage.account_id')}</span>
                <input
                  className={INPUT_CLASS}
                  value={accountId}
                  placeholder={t('cloudflare_usage.account_id_placeholder')}
                  onChange={(event) => setAccountId(event.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                />
              </label>
              <label className="space-y-1.5">
                <span className={FIELD_LABEL_CLASS}>{t('cloudflare_usage.token_secret')}</span>
                <input
                  className={INPUT_CLASS}
                  value={tokenSecret}
                  placeholder="CLOUDFLARE_ANALYTICS_TOKEN"
                  onChange={(event) => setTokenSecret(event.target.value)}
                  spellCheck={false}
                  autoComplete="off"
                />
                <span className={FIELD_HELP_CLASS}>{t('cloudflare_usage.token_secret_help')}</span>
              </label>
            </div>
            <div className="mt-4 flex items-center justify-end gap-2">
              {usage.configured ? (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    setEditing(false);
                    setAccountId(usage.account_id ?? '');
                    setTokenSecret(usage.token_secret);
                  }}
                >
                  {t('common.cancel')}
                </Button>
              ) : null}
              <Button size="sm" disabled={saveMut.isPending} onClick={() => saveMut.mutate()}>
                {saveMut.isPending ? t('common.saving') : t('common.save')}
              </Button>
            </div>
          </Card>
        ) : null}

        {usage?.configured && !usage.token_present ? (
          <Card className="border-status-paused/40 p-5">
            <h2 className="text-[14px] font-semibold text-ink">
              {t('cloudflare_usage.missing_secret_title')}
            </h2>
            <p className="mt-2 text-[13px] leading-5 text-ink-2">
              {t('cloudflare_usage.missing_secret_body').replace('{name}', usage.token_secret)}
            </p>
          </Card>
        ) : null}

        {usage?.errors.length ? (
          <Card className="border-status-down/30 p-5">
            <h2 className="text-[14px] font-semibold text-ink">
              {t('cloudflare_usage.errors_title')}
            </h2>
            <ul className="mt-2 space-y-1 text-[12px] text-ink-2">
              {usage.errors.map((error) => (
                <li key={error} className="font-mono">
                  {error}
                </li>
              ))}
            </ul>
          </Card>
        ) : null}

        {usage?.configured && usage.metrics.length > 0 ? (
          <>
            {METRIC_GROUPS.map((group) => {
              const metrics = group.keys
                .map((key) => metricsByKey.get(key))
                .filter((metric): metric is CloudflareUsageMetric => metric !== undefined);
              if (metrics.length === 0) return null;
              return (
                <section key={group.labelKey} className="space-y-3">
                  <h2 className="text-[13px] font-semibold uppercase tracking-[0.12em] text-ink-3">
                    {t(group.labelKey)}
                  </h2>
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                    {metrics.map((metric) => (
                      <UsageTile key={metric.key} metric={metric} locale={locale} t={t} />
                    ))}
                  </div>
                </section>
              );
            })}

            <section className="space-y-3">
              <h2 className="text-[13px] font-semibold uppercase tracking-[0.12em] text-ink-3">
                {t('cloudflare_usage.charts_title')}
              </h2>
              <div className="grid gap-3 sm:grid-cols-2">
                {CHART_KEYS.map((key) => {
                  const metric = metricsByKey.get(key);
                  if (!metric || metric.series.length === 0) return null;
                  return (
                    <UsageChart
                      key={metric.key}
                      metric={metric}
                      locale={locale}
                      timeZone={timeZone}
                      t={t}
                    />
                  );
                })}
              </div>
            </section>

            <p className="text-[12px] leading-5 text-ink-3">{t('cloudflare_usage.footnote')}</p>
          </>
        ) : null}

        <ToastStack>
          {notice ? (
            <Toast
              tone={notice.tone}
              title={notice.title}
              onClose={() => setNotice(null)}
              closeLabel={t('common.close')}
            />
          ) : null}
        </ToastStack>
      </main>
    </AdminShell>
  );
}
