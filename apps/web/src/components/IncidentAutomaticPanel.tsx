import { useEffect, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import {
  addIncidentMetadata,
  captureIncidentScreenshot,
  deleteIncidentMetadata,
  fetchAdminMonitor,
  fetchIncidentScreenshot,
  requestIncidentPostmortem,
} from '../api/client';
import type { AdminIncidentOutage, AdminMonitor, EventCheckResult } from '../api/types';
import { useI18n } from '../app/I18nContext';
import { Button, cn } from './ui';
import {
  formatDateTime,
  formatDateTimeHeading,
  formatDuration,
  formatRelativeTime,
} from '../utils/datetime';

function buildReplayCurl(monitor: AdminMonitor): string {
  const method = (monitor.http_method ?? 'GET').toUpperCase();
  const timeoutSec = Math.max(1, Math.round(monitor.timeout_ms / 1000));
  const lines = [`curl -L --connect-timeout ${timeoutSec} --max-time ${timeoutSec + 2} \\`];
  if (method !== 'GET') lines.push(`  -X ${method} \\`);
  const headerEntries = Object.entries(monitor.http_headers_json ?? {});
  if (!headerEntries.some(([name]) => name.toLowerCase() === 'user-agent')) {
    headerEntries.unshift(['User-Agent', 'Uptimer/0.1']);
  }
  for (const [name, value] of headerEntries) {
    lines.push(`  -H '${name}: ${String(value).replace(/'/g, `'\\''`)}' \\`);
  }
  lines.push(`  '${monitor.target}'`);
  return lines.join('\n');
}

function checkSignature(check: Pick<EventCheckResult, 'error' | 'http_status'>): string {
  return check.error ?? (check.http_status === null ? '' : `HTTP ${check.http_status}`);
}

type TimelineEntry = {
  key: string;
  text: string;
  at: number;
};

/**
 * The automatic episode an incident came from: what the scheduler observed, the check timeline
 * inside the outage window, the capture workflow's screenshot and any operator metadata.
 * Rendered inside the incident detail when the incident is linked to an outage.
 */
export function IncidentAutomaticPanel({
  incidentId,
  outage,
  timeZone,
}: {
  incidentId: number;
  outage: AdminIncidentOutage;
  timeZone: string;
}) {
  const { locale, t } = useI18n();
  const queryClient = useQueryClient();
  const [copied, setCopied] = useState(false);
  const [screenshotState, setScreenshotState] = useState<'idle' | 'working' | 'failed'>('idle');
  const [screenshotUrl, setScreenshotUrl] = useState<string | null>(null);
  const [metadataDraft, setMetadataDraft] = useState<{ key: string; value: string } | null>(null);
  const [actionFailed, setActionFailed] = useState(false);

  const monitorQuery = useQuery({
    queryKey: ['admin-monitors', 'detail', outage.monitor_id],
    queryFn: () => fetchAdminMonitor(outage.monitor_id),
    enabled: Number.isFinite(outage.monitor_id),
  });

  const hasScreenshot = outage.screenshot?.has_image ?? false;
  useEffect(() => {
    if (!hasScreenshot) {
      setScreenshotUrl(null);
      return;
    }
    let revoked: string | null = null;
    void fetchIncidentScreenshot(incidentId)
      .then((blob) => {
        if (!blob) {
          setScreenshotUrl(null);
          return;
        }
        revoked = URL.createObjectURL(blob);
        setScreenshotUrl(revoked);
      })
      .catch(() => setScreenshotUrl(null));
    return () => {
      if (revoked) URL.revokeObjectURL(revoked);
    };
  }, [incidentId, hasScreenshot, outage.screenshot?.captured_at]);

  // Post-mortems are generated once per outage on first view, like the events page did.
  const postmortemQuery = useQuery({
    queryKey: ['admin-incidents', 'postmortem', incidentId],
    queryFn: () => requestIncidentPostmortem(incidentId),
    enabled: outage.ended_at !== null && !outage.ai_summary,
    staleTime: Infinity,
    retry: false,
  });
  const aiSummary = outage.ai_summary ?? postmortemQuery.data?.ai_summary ?? null;

  const timeline = useMemo<TimelineEntry[]>(() => {
    const entries: TimelineEntry[] = [];
    const unknown = t('monitor_detail.unknown_error');
    entries.push({
      key: 'started',
      text: t('events.timeline_event_started'),
      at: outage.started_at,
    });

    const failures = outage.checks.filter((check) => check.status === 'down');
    let signature: string | null = null;
    for (const check of failures) {
      const next = checkSignature(check);
      if (next === signature) continue;
      signature = next;
      entries.push({
        key: `check-${check.checked_at}`,
        text: t('events.timeline_down', { error: next || unknown }),
        at: check.checked_at,
      });
    }
    if (failures.length > 1) {
      const last = failures[failures.length - 1];
      if (last) {
        entries.push({
          key: 'failures',
          text: t('events.timeline_failures', { count: failures.length }),
          at: last.checked_at,
        });
      }
    }

    if (outage.ended_at !== null) {
      entries.push({ key: 'resolved', text: t('events.timeline_recovered'), at: outage.ended_at });
    } else {
      const last = outage.checks[outage.checks.length - 1];
      entries.push({
        key: 'ongoing',
        text: t('events.timeline_ongoing'),
        at: last?.checked_at ?? outage.started_at,
      });
    }

    return entries.sort((a, b) => b.at - a.at);
  }, [outage, t]);

  const lastCheck = outage.checks[outage.checks.length - 1] ?? null;
  const lastDownCheck =
    [...outage.checks].reverse().find((check) => check.status === 'down') ?? null;
  const reason = outage.last_error ?? outage.initial_error ?? t('monitor_detail.unknown_error');
  const duration = outage.ended_at === null ? null : outage.ended_at - outage.started_at;

  const refresh = async () => {
    await queryClient.invalidateQueries({ queryKey: ['admin-incidents', 'detail', incidentId] });
  };

  const copyReplay = () => {
    const monitor = monitorQuery.data?.monitor;
    if (!monitor) return;
    void navigator.clipboard.writeText(buildReplayCurl(monitor)).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1500);
      },
      () => setCopied(false),
    );
  };

  return (
    <section className="mt-12" aria-labelledby="incident-automatic-title">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2
          id="incident-automatic-title"
          className="flex items-center gap-2 text-[16px] font-semibold leading-6 text-ink"
        >
          {t('incident_detail.automatic_section')}
          <span className="shrink-0 rounded-full border border-line px-2 py-0.5 text-[12px] font-medium leading-none text-ink-2">
            {t('admin_dashboard.incident_source_auto')}
          </span>
        </h2>
        <span className="text-[13px] text-ink-3">{outage.monitor_name}</span>
      </div>

      <dl className="mt-4 grid gap-4 md:grid-cols-3">
        {[
          { label: t('events.target'), value: outage.monitor_target },
          {
            label: t('events.col_duration'),
            value:
              duration !== null ? formatDuration(duration) : t('admin_dashboard.incident_ongoing'),
          },
          { label: t('events.cause'), value: reason },
        ].map((item) => (
          <div key={item.label} className="min-w-0 rounded-lg border border-line bg-surface p-5">
            <dt className="text-[14px] text-ink-2">{item.label}</dt>
            <dd className="mt-2 break-words text-[15px] leading-6 text-ink">{item.value}</dd>
          </div>
        ))}
      </dl>

      <div className="mt-5 overflow-hidden rounded-lg border border-line">
        <div className="flex h-[42px] items-center rounded-t-[7px] border-b border-line bg-surface px-4 text-[13px] font-medium text-ink-2">
          {t('events.timeline')}
        </div>
        <ul className="px-4 py-2">
          {timeline.map((entry, index) => (
            <li key={entry.key} className="flex items-start gap-3 py-1.5">
              <span
                aria-hidden
                className={cn(
                  'mt-[7px] h-2 w-2 shrink-0 rounded-full',
                  index === 0 ? 'bg-status-down' : 'bg-line',
                )}
              />
              <span className="min-w-0 flex-1 text-[14px] leading-6 break-words text-ink">
                {entry.text}
              </span>
              <time
                dateTime={new Date(entry.at * 1000).toISOString()}
                title={formatDateTime(entry.at, timeZone, locale)}
                className="shrink-0 text-[13px] leading-6 text-ink-2"
              >
                {formatRelativeTime(entry.at, locale)}
              </time>
            </li>
          ))}
        </ul>
      </div>

      {lastCheck ? (
        <div className="mt-5 overflow-hidden rounded-lg border border-line">
          <div className="flex h-[42px] items-center justify-between rounded-t-[7px] border-b border-line bg-surface px-4 text-[13px] font-medium text-ink-2">
            {t('events.tab_checks')}
            <button
              type="button"
              onClick={copyReplay}
              disabled={!monitorQuery.data?.monitor}
              className="rounded px-2 py-1 text-[13px] transition-colors hover:bg-surface-2 hover:text-ink disabled:opacity-60"
            >
              {copied ? t('events.replay_copied') : t('events.tab_replay')}
            </button>
          </div>
          <div className="grid gap-x-6 gap-y-3 px-4 py-4 sm:grid-cols-2">
            {[
              {
                label: t('events.timing_status'),
                value: lastDownCheck?.http_status ?? lastCheck.http_status ?? '—',
              },
              {
                label: t('events.cause'),
                value: lastDownCheck?.error ?? t('events.timing_missing'),
              },
              {
                label: t('events.started_at'),
                value: formatDateTimeHeading(lastCheck.checked_at, timeZone, locale),
              },
              {
                label: t('events.timing_redirects'),
                value: lastCheck.redirect_count ?? 0,
              },
              { label: t('events.timing_effective_url'), value: lastCheck.effective_url ?? '—' },
              { label: t('events.timing_total'), value: lastCheck.latency_ms ?? '—' },
            ].map((row) => (
              <div key={row.label} className="min-w-0">
                <dt className="text-[12px] text-ink-3">{row.label}</dt>
                <dd className="mt-0.5 text-[13px] break-words text-ink">{String(row.value)}</dd>
              </div>
            ))}
          </div>
        </div>
      ) : null}

      <div className="mt-5 overflow-hidden rounded-lg border border-line">
        <div className="flex h-[42px] items-center justify-between rounded-t-[7px] border-b border-line bg-surface px-4 text-[13px] font-medium text-ink-2">
          {t('events.screenshot_title')}
          <button
            type="button"
            disabled={screenshotState === 'working'}
            onClick={() => {
              setScreenshotState('working');
              captureIncidentScreenshot(incidentId)
                .then((hasImage) => {
                  if (!hasImage) throw new Error('unavailable');
                  return refresh();
                })
                .then(() => setScreenshotState('idle'))
                .catch(() => setScreenshotState('failed'));
            }}
            className="rounded px-2 py-1 text-[13px] transition-colors hover:bg-surface-2 hover:text-ink disabled:opacity-60"
          >
            {screenshotState === 'working'
              ? t('events.action_working')
              : t('events.screenshot_recapture')}
          </button>
        </div>
        {screenshotUrl ? (
          <div className="p-3">
            <a href={screenshotUrl} download={`incident-${incidentId}.jpg`} className="block">
              <img
                src={screenshotUrl}
                alt={t('events.screenshot_title')}
                className="w-full rounded border border-line"
              />
            </a>
            <div className="mt-2 flex items-center justify-between text-[12px] text-ink-3">
              <span>
                {outage.screenshot
                  ? formatDateTimeHeading(outage.screenshot.captured_at, timeZone, locale)
                  : ''}
              </span>
              <a
                href={screenshotUrl}
                download={`incident-${incidentId}.jpg`}
                className="rounded px-2 py-1 transition-colors hover:bg-surface-2 hover:text-ink"
              >
                {t('events.screenshot_download')}
              </a>
            </div>
          </div>
        ) : (
          <p className="px-4 py-3 text-[13px] text-ink-2">
            {screenshotState === 'failed'
              ? t('events.action_failed')
              : t('events.screenshot_empty')}
          </p>
        )}
      </div>

      <div className="mt-5 overflow-hidden rounded-lg border border-line">
        <div className="flex h-[42px] items-center rounded-t-[7px] border-b border-line bg-surface px-4 text-[13px] font-medium text-ink-2">
          {t('events.ai_postmortem')}
        </div>
        <div className="px-4 py-3">
          {aiSummary ? (
            <p className="text-[14px] leading-6 whitespace-pre-wrap text-ink">{aiSummary}</p>
          ) : postmortemQuery.isFetching ? (
            <p className="text-[13px] text-ink-2">{t('events.ai_generating')}</p>
          ) : (
            <p className="text-[13px] text-ink-2">{t('events.ai_unavailable')}</p>
          )}
        </div>
      </div>

      <div className="mt-5 overflow-hidden rounded-lg border border-line">
        <div className="flex h-[42px] items-center justify-between rounded-t-[7px] border-b border-line bg-surface px-4 text-[13px] font-medium text-ink-2">
          {t('events.metadata')}
          <button
            type="button"
            onClick={() => setMetadataDraft({ key: '', value: '' })}
            className="rounded px-2 py-1 text-[13px] transition-colors hover:bg-surface-2 hover:text-ink"
          >
            + {t('events.metadata_add')}
          </button>
        </div>
        {outage.metadata.length === 0 && !metadataDraft ? (
          <p className="px-4 py-3 text-[13px] text-ink-2">
            {t('admin_dashboard.incident_ongoing')}
          </p>
        ) : null}
        {outage.metadata.map((entry) => (
          <div key={entry.id} className="group flex items-stretch border-b border-line">
            <div className="flex h-[39px] flex-1 items-center border-r border-line bg-surface-2/40 py-2 pr-3 pl-5 text-[13px] text-ink-2">
              {entry.key}
            </div>
            <div className="flex h-[39px] flex-[1.6] items-center overflow-hidden py-2 pr-3 pl-4 text-[13px] break-all text-ink">
              {entry.value || '—'}
            </div>
            <div className="flex h-[39px] w-[26px] shrink-0 items-center justify-center">
              <button
                type="button"
                aria-label={t('events.metadata_remove')}
                title={t('events.metadata_remove')}
                onClick={() => {
                  deleteIncidentMetadata(incidentId, entry.id)
                    .then(() => refresh())
                    .catch(() => setActionFailed(true));
                }}
                className="rounded p-1 text-ink-3 opacity-0 transition-opacity group-hover:opacity-100 hover:text-status-down focus-visible:opacity-100"
              >
                <svg
                  className="h-3.5 w-3.5"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.8}
                >
                  <path
                    strokeLinecap="round"
                    d="M6 7h12M9 7V5.5A1.5 1.5 0 0 1 10.5 4h3A1.5 1.5 0 0 1 15 5.5V7m-7 0 .7 11a1.5 1.5 0 0 0 1.5 1.4h3.6a1.5 1.5 0 0 0 1.5-1.4L16 7"
                  />
                </svg>
              </button>
            </div>
          </div>
        ))}
        {metadataDraft ? (
          <div className="flex items-stretch border-b border-line bg-surface-2/40">
            <div className="flex h-[39px] flex-1 items-center border-r border-line py-1 pr-2 pl-3">
              <input
                autoFocus
                value={metadataDraft.key}
                onChange={(event) =>
                  setMetadataDraft({ ...metadataDraft, key: event.target.value })
                }
                placeholder={t('events.metadata_key')}
                aria-label={t('events.metadata_key')}
                className="ui-input h-7 w-full text-[13px]"
              />
            </div>
            <div className="flex h-[39px] flex-[1.6] items-center border-r border-line py-1 pr-2 pl-2">
              <input
                value={metadataDraft.value}
                onChange={(event) =>
                  setMetadataDraft({ ...metadataDraft, value: event.target.value })
                }
                placeholder={t('events.metadata_value')}
                aria-label={t('events.metadata_value')}
                className="ui-input h-7 w-full text-[13px]"
              />
            </div>
            <div className="flex h-[39px] w-[92px] shrink-0 items-center gap-1 px-2">
              <Button
                size="sm"
                disabled={metadataDraft.key.trim().length === 0}
                onClick={() => {
                  const draft = metadataDraft;
                  addIncidentMetadata(incidentId, draft.key.trim(), draft.value.trim())
                    .then(() => {
                      setMetadataDraft(null);
                      return refresh();
                    })
                    .catch(() => setActionFailed(true));
                }}
              >
                {t('events.metadata_add')}
              </Button>
              <button
                type="button"
                onClick={() => setMetadataDraft(null)}
                className="rounded p-1 text-ink-3 hover:text-ink"
                aria-label={t('common.cancel')}
              >
                <svg
                  className="h-3.5 w-3.5"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path strokeLinecap="round" d="M6 6l12 12M18 6L6 18" />
                </svg>
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {actionFailed || screenshotState === 'failed' ? (
        <p role="alert" className="mt-2 text-[12px] text-status-down">
          {t('events.action_failed')}
        </p>
      ) : null}
    </section>
  );
}
