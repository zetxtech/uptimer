import { useState } from 'react';

import type { AdminMonitor, NotificationChannel, PatchMonitorInput } from '../api/types';
import { useI18n } from '../app/I18nContext';
import { listTimezones } from '../utils/timezone';
import { Select } from './Select';
import { Button, SELECT_CLASS, cn } from './ui';

export type BulkConfigProperty =
  | 'frequency'
  | 'confirmation'
  | 'recovery'
  | 'request'
  | 'headers'
  | 'http-auth'
  | 'ssl'
  | 'domain'
  | 'maintenance'
  | 'metadata'
  | 'heartbeat-escalation';

export type BulkPatchFactory = (monitor: AdminMonitor) => PatchMonitorInput;

/** Days-before-expiry choices, matching the monitor form's select. */
const EXPIRY_ALERT_DAY_OPTIONS = [1, 3, 7, 14, 30] as const;

const WEEKDAYS: Array<[number, string]> = [
  [1, 'monitor_form.weekday_mon'],
  [2, 'monitor_form.weekday_tue'],
  [3, 'monitor_form.weekday_wed'],
  [4, 'monitor_form.weekday_thu'],
  [5, 'monitor_form.weekday_fri'],
  [6, 'monitor_form.weekday_sat'],
  [7, 'monitor_form.weekday_sun'],
];

function minutesFromTime(value: string): number | null {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * One dialog per bulk property, mirroring the reference's selection-mode menu: every entry opens
 * its own small form whose first option is "leave unchanged" and which patches only the fields the
 * operator fills in. Metadata merges into each monitor's existing keys, so it builds a per-monitor
 * patch instead of a single shared one.
 */
export function BulkConfigureDialog({
  property,
  selected,
  channels,
  busy,
  onCancel,
  onSave,
}: {
  property: BulkConfigProperty;
  selected: AdminMonitor[];
  channels: NotificationChannel[];
  busy: boolean;
  onCancel: () => void;
  onSave: (patch: PatchMonitorInput | BulkPatchFactory) => void;
}) {
  const { t } = useI18n();
  const [interval, setInterval] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [recovery, setRecovery] = useState('');
  const [method, setMethod] = useState('');
  const [timeout, setTimeoutValue] = useState('');
  const [body, setBody] = useState('');
  const [followRedirects, setFollowRedirects] = useState(false);
  const [keepCookies, setKeepCookies] = useState(false);
  const [headerName, setHeaderName] = useState('');
  const [headerValue, setHeaderValue] = useState('');
  const [authUser, setAuthUser] = useState('');
  const [authPassword, setAuthPassword] = useState('');
  const [ssl, setSsl] = useState('');
  const [sslDays, setSslDays] = useState('');
  const [domain, setDomain] = useState('');
  const [domainDays, setDomainDays] = useState('');
  const [start, setStart] = useState('');
  const [end, setEnd] = useState('');
  const [days, setDays] = useState<number[]>([]);
  const [timezone, setTimezone] = useState(
    () => selected[0]?.maintenance_window?.timezone ?? 'UTC',
  );
  const [metaKey, setMetaKey] = useState('');
  const [metaValue, setMetaValue] = useState('');
  const [heartbeatNotificationMode, setHeartbeatNotificationMode] = useState('');
  const [heartbeatChannelIds, setHeartbeatChannelIds] = useState<number[]>([]);
  const [heartbeatEscalationDelay, setHeartbeatEscalationDelay] = useState('');
  const [heartbeatCriticalAlert, setHeartbeatCriticalAlert] = useState('');

  const patchFor = (monitor: AdminMonitor): PatchMonitorInput => {
    switch (property) {
      case 'frequency':
        return interval ? { interval_sec: Number(interval) } : {};
      case 'confirmation':
        return confirmation.trim() ? { confirmation_period_sec: Number(confirmation) } : {};
      case 'recovery':
        return recovery.trim() ? { recovery_period_sec: Number(recovery) } : {};
      case 'request': {
        const patch: PatchMonitorInput = {};
        if (method) patch.http_method = method;
        if (timeout) patch.timeout_ms = Number(timeout);
        if (body.trim()) patch.http_body = body;
        if (followRedirects) patch.follow_redirects = true;
        if (keepCookies) patch.keep_cookies = true;
        return patch;
      }
      case 'headers':
        return headerName.trim() ? { http_headers_json: { [headerName.trim()]: headerValue } } : {};
      case 'http-auth': {
        if (!authUser.trim()) return {};
        const token = btoa(`${authUser.trim()}:${authPassword}`);
        return { http_headers_json: { Authorization: `Basic ${token}` } };
      }
      case 'ssl': {
        const patch: PatchMonitorInput = {};
        if (ssl) patch.ssl_expiry_enabled = ssl === 'on';
        if (sslDays) patch.ssl_expiry_alert_days = Number(sslDays);
        return patch;
      }
      case 'domain': {
        const patch: PatchMonitorInput = {};
        if (domain) patch.domain_expiry_enabled = domain === 'on';
        if (domainDays) patch.domain_expiry_alert_days = Number(domainDays);
        return patch;
      }
      case 'maintenance': {
        const startMinute = minutesFromTime(start);
        const endMinute = minutesFromTime(end);
        if (startMinute === null || endMinute === null || days.length === 0) return {};
        return {
          maintenance_window: { start_minute: startMinute, end_minute: endMinute, days, timezone },
        };
      }
      case 'metadata': {
        if (!metaKey.trim()) return {};
        const next = monitor.metadata.filter((entry) => entry.key !== metaKey.trim());
        next.push({ key: metaKey.trim(), value: metaValue });
        return { metadata: next };
      }
      case 'heartbeat-escalation': {
        const patch: PatchMonitorInput = {};
        if (heartbeatNotificationMode === 'all') patch.notification_channel_ids = null;
        if (heartbeatNotificationMode === 'selected' && heartbeatChannelIds.length > 0) {
          patch.notification_channel_ids = heartbeatChannelIds;
        }
        if (heartbeatEscalationDelay) {
          patch.heartbeat_escalation_delay_sec =
            heartbeatEscalationDelay === 'never' ? null : Number(heartbeatEscalationDelay);
        }
        if (heartbeatCriticalAlert) {
          patch.heartbeat_critical_alert = heartbeatCriticalAlert === 'on';
        }
        return patch;
      }
      default:
        return {};
    }
  };

  const title = {
    frequency: t('admin_dashboard.bulk_frequency'),
    confirmation: t('admin_dashboard.bulk_confirmation'),
    recovery: t('admin_dashboard.bulk_recovery'),
    request: t('admin_dashboard.bulk_request'),
    headers: t('admin_dashboard.bulk_headers'),
    'http-auth': t('admin_dashboard.bulk_http_auth'),
    ssl: t('admin_dashboard.bulk_ssl'),
    domain: t('admin_dashboard.bulk_domain'),
    maintenance: t('admin_dashboard.bulk_maintenance'),
    metadata: t('admin_dashboard.bulk_metadata'),
    'heartbeat-escalation': t('admin_dashboard.bulk_heartbeat_escalation'),
  }[property];

  const select = (
    value: string,
    onChange: (next: string) => void,
    options: Array<[string, string]>,
    label: string,
  ) => (
    <div>
      <div className="text-[12px] font-medium text-ink-2">{label}</div>
      <Select
        value={value}
        onChange={onChange}
        aria-label={label}
        className={cn(SELECT_CLASS, 'mt-1.5')}
      >
        <option value="">{t('admin_dashboard.bulk_keep')}</option>
        {options.map(([key, text]) => (
          <option key={key} value={key}>
            {text}
          </option>
        ))}
      </Select>
    </div>
  );

  const expiryDayOptions = EXPIRY_ALERT_DAY_OPTIONS.map(
    (days) => [String(days), String(days)] as [string, string],
  );
  const toggleOption: Array<[string, string]> = [
    ['on', t('admin_dashboard.bulk_on')],
    ['off', t('admin_dashboard.bulk_off')],
  ];

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        const first = selected[0];
        const shared = first ? patchFor(first) : {};
        // Metadata merges per monitor; everything else is one shared patch.
        if (property === 'metadata') {
          if (Object.keys(shared).length === 0) return;
          onSave((monitor) => patchFor(monitor));
          return;
        }
        onSave(shared);
      }}
    >
      <h2 id="admin-modal-title" className="ui-dialog-title">
        {title}
      </h2>
      <p className="mb-4 text-[13px] text-ink-2">
        {t('admin_dashboard.bulk_applies_to', { count: selected.length })}
      </p>

      <div className="space-y-4">
        {property === 'frequency'
          ? select(
              interval,
              setInterval,
              [
                ['60', t('admin_dashboard.bulk_1_minute')],
                ['300', t('admin_dashboard.bulk_5_minutes')],
                ['600', t('admin_dashboard.bulk_10_minutes')],
                ['900', t('admin_dashboard.bulk_15_minutes')],
                ['1800', t('admin_dashboard.bulk_30_minutes')],
              ],
              t('admin_dashboard.bulk_frequency'),
            )
          : null}
        {property === 'heartbeat-escalation' ? (
          <>
            <div>
              <div className="text-[12px] font-medium text-ink-2">
                {t('monitor_form.heartbeat_notify_primary')}
              </div>
              <Select
                value={heartbeatNotificationMode}
                onChange={(next) => {
                  setHeartbeatNotificationMode(next);
                  setHeartbeatChannelIds([]);
                }}
                aria-label={t('monitor_form.heartbeat_notify_primary')}
                className={cn(SELECT_CLASS, 'mt-1.5')}
              >
                <option value="">{t('admin_dashboard.bulk_keep')}</option>
                <option value="all">{t('monitor_form.escalation_all_channels')}</option>
                <option value="selected">{t('monitor_form.escalation_selected_channels')}</option>
              </Select>
            </div>
            {heartbeatNotificationMode === 'selected' ? (
              channels.length > 0 ? (
                <div className="max-h-48 space-y-2 overflow-y-auto rounded-lg border border-line p-3">
                  {channels.map((channel) => (
                    <label
                      key={channel.id}
                      className="flex cursor-pointer items-center gap-2 text-[13px]"
                    >
                      <input
                        type="checkbox"
                        className="ui-checkbox"
                        checked={heartbeatChannelIds.includes(channel.id)}
                        onChange={(event) =>
                          setHeartbeatChannelIds((previous) =>
                            event.target.checked
                              ? [...previous, channel.id]
                              : previous.filter((id) => id !== channel.id),
                          )
                        }
                      />
                      <span className="min-w-0 truncate">{channel.name}</span>
                    </label>
                  ))}
                </div>
              ) : (
                <p className="text-[12px] text-ink-3">{t('monitor_form.heartbeat_no_channels')}</p>
              )
            ) : null}
            <div className="grid gap-4 sm:grid-cols-2">
              {select(
                heartbeatEscalationDelay,
                setHeartbeatEscalationDelay,
                [
                  ['never', t('monitor_form.heartbeat_escalation_never')],
                  ['60', t('monitor_form.heartbeat_escalation_1m')],
                  ['180', t('monitor_form.heartbeat_escalation_3m')],
                  ['300', t('monitor_form.heartbeat_escalation_5m')],
                  ['600', t('monitor_form.heartbeat_escalation_10m')],
                  ['900', t('monitor_form.heartbeat_escalation_15m')],
                  ['1800', t('monitor_form.heartbeat_escalation_30m')],
                  ['3600', t('monitor_form.heartbeat_escalation_1h')],
                ],
                t('monitor_form.heartbeat_escalation_after'),
              )}
              {select(
                heartbeatCriticalAlert,
                setHeartbeatCriticalAlert,
                toggleOption,
                t('monitor_form.heartbeat_critical_alert'),
              )}
            </div>
          </>
        ) : null}
        {property === 'confirmation' || property === 'recovery' ? (
          <label className="block text-[12px] font-medium text-ink-2">
            {title}
            <input
              type="number"
              min={0}
              max={86400}
              step={1}
              value={property === 'confirmation' ? confirmation : recovery}
              onChange={(event) =>
                (property === 'confirmation' ? setConfirmation : setRecovery)(event.target.value)
              }
              placeholder={t('admin_dashboard.bulk_keep')}
              className="ui-input mt-1.5"
            />
            <span className="mt-1 block text-[12px] text-ink-3">
              {t('monitor_form.unit_seconds')}
            </span>
          </label>
        ) : null}
        {property === 'ssl' ? (
          <>
            {select(ssl, setSsl, toggleOption, t('admin_dashboard.bulk_ssl'))}
            {select(sslDays, setSslDays, expiryDayOptions, t('monitor_form.expiry_alert_days'))}
          </>
        ) : null}
        {property === 'domain' ? (
          <>
            {select(domain, setDomain, toggleOption, t('admin_dashboard.bulk_domain'))}
            {select(
              domainDays,
              setDomainDays,
              expiryDayOptions,
              t('monitor_form.expiry_alert_days'),
            )}
          </>
        ) : null}
        {property === 'request' ? (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              {select(
                method,
                setMethod,
                [
                  ['GET', 'GET'],
                  ['HEAD', 'HEAD'],
                  ['POST', 'POST'],
                  ['PATCH', 'PATCH'],
                  ['PUT', 'PUT'],
                  ['OPTIONS', 'OPTIONS'],
                ],
                t('monitor_form.method'),
              )}
              {select(
                timeout,
                setTimeoutValue,
                [
                  ['1000', '1s'],
                  ['2000', '2s'],
                  ['3000', '3s'],
                  ['5000', '5s'],
                  ['10000', '10s'],
                  ['15000', '15s'],
                  ['30000', '30s'],
                  ['60000', '1m'],
                ],
                t('monitor_form.timeout_ms'),
              )}
            </div>
            <label className="block text-[12px] font-medium text-ink-2">
              {t('monitor_form.body_optional')}
              <textarea
                className="ui-textarea mt-1.5 min-h-20"
                value={body}
                onChange={(e) => setBody(e.target.value)}
              />
            </label>
            <label className="flex items-center gap-2 text-[13px] text-ink-2">
              <input
                type="checkbox"
                className="ui-checkbox"
                checked={followRedirects}
                onChange={(e) => setFollowRedirects(e.target.checked)}
              />
              {t('monitor_form.follow_redirects')}
            </label>
            <label className="flex items-center gap-2 text-[13px] text-ink-2">
              <input
                type="checkbox"
                className="ui-checkbox"
                checked={keepCookies}
                onChange={(e) => setKeepCookies(e.target.checked)}
              />
              {t('monitor_form.keep_cookies')}
            </label>
          </>
        ) : null}
        {property === 'headers' ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-[12px] font-medium text-ink-2">
              {t('monitor_form.header_name')}
              <input
                className="ui-input mt-1.5"
                value={headerName}
                onChange={(e) => setHeaderName(e.target.value)}
              />
            </label>
            <label className="block text-[12px] font-medium text-ink-2">
              {t('monitor_form.header_value')}
              <input
                className="ui-input mt-1.5"
                value={headerValue}
                onChange={(e) => setHeaderValue(e.target.value)}
              />
            </label>
          </div>
        ) : null}
        {property === 'http-auth' ? (
          <>
            <label className="block text-[12px] font-medium text-ink-2">
              {t('monitor_form.basic_auth_username')}
              <input
                className="ui-input mt-1.5"
                value={authUser}
                onChange={(e) => setAuthUser(e.target.value)}
              />
            </label>
            <label className="block text-[12px] font-medium text-ink-2">
              {t('monitor_form.basic_auth_password')}
              <input
                type="password"
                className="ui-input mt-1.5"
                value={authPassword}
                onChange={(e) => setAuthPassword(e.target.value)}
              />
            </label>
          </>
        ) : null}
        {property === 'maintenance' ? (
          <>
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block text-[12px] font-medium text-ink-2">
                {t('admin_dashboard.bulk_maintenance_start')}
                <input
                  type="time"
                  className="ui-input mt-1.5"
                  value={start}
                  onChange={(e) => setStart(e.target.value)}
                />
              </label>
              <label className="block text-[12px] font-medium text-ink-2">
                {t('admin_dashboard.bulk_maintenance_end')}
                <input
                  type="time"
                  className="ui-input mt-1.5"
                  value={end}
                  onChange={(e) => setEnd(e.target.value)}
                />
              </label>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {WEEKDAYS.map(([value, key]) => {
                const active = days.includes(value);
                return (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={active}
                    data-active={active}
                    onClick={() =>
                      setDays((previous) =>
                        previous.includes(value)
                          ? previous.filter((day) => day !== value)
                          : [...previous, value].sort((a, b) => a - b),
                      )
                    }
                    className="ui-day-chip"
                  >
                    {t(key as Parameters<typeof t>[0])}
                  </button>
                );
              })}
            </div>
            {select(
              timezone,
              setTimezone,
              listTimezones().map((zone) => [zone, zone] as [string, string]),
              t('monitor_form.maintenance_timezone'),
            )}
          </>
        ) : null}
        {property === 'metadata' ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-[12px] font-medium text-ink-2">
              {t('monitor_form.metadata_name')}
              <input
                className="ui-input mt-1.5"
                value={metaKey}
                onChange={(e) => setMetaKey(e.target.value)}
              />
            </label>
            <label className="block text-[12px] font-medium text-ink-2">
              {t('monitor_form.metadata_value')}
              <input
                className="ui-input mt-1.5"
                value={metaValue}
                onChange={(e) => setMetaValue(e.target.value)}
              />
            </label>
          </div>
        ) : null}
      </div>

      <div className="mt-6 flex justify-end gap-2">
        <Button type="button" variant="secondary" onClick={onCancel} disabled={busy}>
          {t('common.cancel')}
        </Button>
        <Button
          type="submit"
          disabled={
            busy ||
            (property === 'heartbeat-escalation' &&
              heartbeatNotificationMode === 'selected' &&
              heartbeatChannelIds.length === 0)
          }
        >
          {t('common.save')}
        </Button>
      </div>
    </form>
  );
}
