import {
  notificationChannelIdsJsonSchema,
  parseDbJson,
  webhookChannelConfigSchema,
} from '@uptimer/db/json';
import type { MonitorStatus } from '@uptimer/db/schema';

import type { Env } from '../env';
import { isMaintenanceWindowActive } from '../monitor/maintenance-window';
import type { NextState } from '../monitor/state-machine';
import type { CheckOutcome } from '../monitor/types';
import type { NotificationGroupRegistry } from '../notify/groups';
import type { WebhookChannel } from '../notify/webhook';

const MAINTENANCE_EVENT_LOOKBACK_SECONDS = 10 * 60;
const D1_MAX_SQL_VARIABLES = 100;
const MAINTENANCE_SUPPRESSED_MONITOR_IDS_BATCH_SIZE = D1_MAX_SQL_VARIABLES - 1;
const LIST_ACTIVE_WEBHOOK_CHANNELS_SQL = `
  SELECT id, name, config_json, created_at
  FROM notification_channels
  WHERE is_active = 1 AND type = 'webhook'
  ORDER BY id
`;
const ACTIVE_WEBHOOK_CHANNELS_CACHE_TTL_MS = 2 * 60_000;

type ActiveWebhookChannelRow = {
  id: number;
  name: string;
  config_json: string;
  created_at: number;
};

type MaintenanceWindowRow = {
  id: number;
  title: string;
  message: string | null;
  starts_at: number;
  ends_at: number;
  created_at: number;
};

type MaintenanceWindowMonitorLinkRow = {
  maintenance_window_id: number;
  monitor_id: number;
};

export type WebhookChannelWithMeta = WebhookChannel & { created_at: number };

export type NotifyContext = {
  ctx: ExecutionContext;
  envRecord: Record<string, unknown>;
  channels: WebhookChannelWithMeta[];
  groupsByMonitor: NotificationGroupRegistry;
};

export type CompletedNotificationMonitor = {
  row: {
    id: number;
    name: string;
    type: string;
    target: string;
    display_url: string | null;
    /** JSON array of channel ids; null/absent notifies every enabled channel. */
    notification_channel_ids_json?: string | null;
    heartbeat_escalation_delay_sec?: number | null;
    heartbeat_critical_alert?: number | boolean;
  };
  checkedAt: number;
  prevStatus: MonitorStatus | null;
  outcome: CheckOutcome;
  next: NextState;
  maintenanceSuppressed: boolean;
};

const listActiveWebhookChannelsStatementByDb = new WeakMap<D1Database, D1PreparedStatement>();
const activeWebhookChannelsCacheByDb = new WeakMap<
  D1Database,
  { fetchedAtMs: number; channels: WebhookChannelWithMeta[] }
>();

let webhookModulePromise: Promise<typeof import('../notify/webhook')> | null = null;

async function getWebhookDispatchModule() {
  webhookModulePromise ??= import('../notify/webhook');
  return await webhookModulePromise;
}

async function listActiveWebhookChannels(db: D1Database): Promise<WebhookChannelWithMeta[]> {
  const cachedResult = activeWebhookChannelsCacheByDb.get(db);
  if (
    cachedResult &&
    Date.now() - cachedResult.fetchedAtMs < ACTIVE_WEBHOOK_CHANNELS_CACHE_TTL_MS
  ) {
    return cachedResult.channels;
  }

  const cached = listActiveWebhookChannelsStatementByDb.get(db);
  const statement = cached ?? db.prepare(LIST_ACTIVE_WEBHOOK_CHANNELS_SQL);
  if (!cached) {
    listActiveWebhookChannelsStatementByDb.set(db, statement);
  }

  const { results } = await statement.all<ActiveWebhookChannelRow>();

  const channels = (results ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    config: parseDbJson(webhookChannelConfigSchema, r.config_json, { field: 'config_json' }),
    created_at: r.created_at,
  }));

  activeWebhookChannelsCacheByDb.set(db, { fetchedAtMs: Date.now(), channels });
  return channels;
}

export async function createNotifyContext(
  env: Env,
  ctx: ExecutionContext,
): Promise<NotifyContext | null> {
  const [channels, groupsByMonitor] = await Promise.all([
    listActiveWebhookChannels(env.DB),
    import('../notify/groups').then(({ loadNotificationGroupRegistry }) =>
      loadNotificationGroupRegistry(env.DB),
    ),
  ]);
  if (channels.length === 0 && groupsByMonitor.size === 0) return null;

  return { ctx, envRecord: env as unknown as Record<string, unknown>, channels, groupsByMonitor };
}

export async function listMaintenanceSuppressedMonitorIds(
  db: D1Database,
  at: number,
  monitorIds: number[],
): Promise<Set<number>> {
  const ids = [...new Set(monitorIds)];
  if (ids.length === 0) return new Set();

  try {
    const suppressed = new Set<number>();

    for (
      let index = 0;
      index < ids.length;
      index += MAINTENANCE_SUPPRESSED_MONITOR_IDS_BATCH_SIZE
    ) {
      const chunk = ids.slice(index, index + MAINTENANCE_SUPPRESSED_MONITOR_IDS_BATCH_SIZE);
      const placeholders = chunk.map((_, idx) => `?${idx + 2}`).join(', ');
      const sql = `
        SELECT DISTINCT mwm.monitor_id
        FROM maintenance_window_monitors mwm
        JOIN maintenance_windows mw ON mw.id = mwm.maintenance_window_id
        WHERE mw.starts_at <= ?1 AND mw.ends_at > ?1
          AND mwm.monitor_id IN (${placeholders})
      `;

      const { results } = await db
        .prepare(sql)
        .bind(at, ...chunk)
        .all<{ monitor_id: number }>();
      for (const row of results ?? []) {
        suppressed.add(row.monitor_id);
      }
    }

    // Recurring daily windows live on the monitor itself; evaluate them against each zone.
    const recurring = await listRecurringMaintenanceMonitors(db, ids);
    for (const monitor of recurring) {
      if (isMaintenanceWindowActive(monitor.maintenance_window_json, at)) {
        suppressed.add(monitor.id);
      }
    }

    return suppressed;
  } catch (err) {
    console.warn('notify: failed to list maintenance-suppressed monitor ids', err);
    return new Set();
  }
}

async function listRecurringMaintenanceMonitors(
  db: D1Database,
  monitorIds: number[],
): Promise<Array<{ id: number; maintenance_window_json: string }>> {
  const rows: Array<{ id: number; maintenance_window_json: string }> = [];

  for (
    let index = 0;
    index < monitorIds.length;
    index += MAINTENANCE_SUPPRESSED_MONITOR_IDS_BATCH_SIZE
  ) {
    const chunk = monitorIds.slice(index, index + MAINTENANCE_SUPPRESSED_MONITOR_IDS_BATCH_SIZE);
    const placeholders = chunk.map((_, idx) => `?${idx + 1}`).join(', ');
    const { results } = await db
      .prepare(
        `
        SELECT id, maintenance_window_json
        FROM monitors
        WHERE maintenance_window_json IS NOT NULL
          AND id IN (${placeholders})
      `,
      )
      .bind(...chunk)
      .all<{ id: number; maintenance_window_json: string }>();
    rows.push(...(results ?? []));
  }

  return rows;
}

/** null = notify every enabled channel (no stored selection or unreadable JSON). */
function parseSelectedChannelIds(value: string | null | undefined): Set<number> | null {
  if (!value) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    return null;
  }

  const result = notificationChannelIdsJsonSchema.safeParse(parsed);
  if (!result.success || result.data.length === 0) return null;
  return new Set(result.data);
}

async function listMaintenanceWindowMonitorIdsByWindowId(
  db: D1Database,
  windowIds: number[],
): Promise<Map<number, number[]>> {
  const byWindow = new Map<number, number[]>();
  if (windowIds.length === 0) return byWindow;

  const placeholders = windowIds.map((_, idx) => `?${idx + 1}`).join(', ');
  const sql = `
    SELECT maintenance_window_id, monitor_id
    FROM maintenance_window_monitors
    WHERE maintenance_window_id IN (${placeholders})
    ORDER BY maintenance_window_id, monitor_id
  `;

  const { results } = await db
    .prepare(sql)
    .bind(...windowIds)
    .all<MaintenanceWindowMonitorLinkRow>();
  for (const r of results ?? []) {
    const existing = byWindow.get(r.maintenance_window_id) ?? [];
    existing.push(r.monitor_id);
    byWindow.set(r.maintenance_window_id, existing);
  }

  return byWindow;
}

async function listMaintenanceWindowsStartedBetween(
  db: D1Database,
  startInclusive: number,
  endInclusive: number,
): Promise<MaintenanceWindowRow[]> {
  if (endInclusive < startInclusive) return [];

  const { results } = await db
    .prepare(
      `
      SELECT id, title, message, starts_at, ends_at, created_at
      FROM maintenance_windows
      WHERE starts_at >= ?1 AND starts_at <= ?2
      ORDER BY starts_at ASC, id ASC
    `,
    )
    .bind(startInclusive, endInclusive)
    .all<MaintenanceWindowRow>();

  return results ?? [];
}

async function listMaintenanceWindowsEndedBetween(
  db: D1Database,
  startInclusive: number,
  endInclusive: number,
) {
  if (endInclusive < startInclusive) return [];

  const { results } = await db
    .prepare(
      `
      SELECT id, title, message, starts_at, ends_at, created_at
      FROM maintenance_windows
      WHERE ends_at >= ?1 AND ends_at <= ?2
      ORDER BY ends_at ASC, id ASC
    `,
    )
    .bind(startInclusive, endInclusive)
    .all<MaintenanceWindowRow>();

  return results ?? [];
}

function maintenanceWindowRowToPayload(row: MaintenanceWindowRow, monitorIds: number[]) {
  return {
    id: row.id,
    title: row.title,
    message: row.message,
    starts_at: row.starts_at,
    ends_at: row.ends_at,
    created_at: row.created_at,
    monitor_ids: monitorIds,
  };
}

export async function emitMaintenanceWindowNotifications(
  env: Env,
  notify: NotifyContext,
  now: number,
): Promise<void> {
  const lookbackStart = Math.max(0, now - MAINTENANCE_EVENT_LOOKBACK_SECONDS);

  const [started, ended] = await Promise.all([
    listMaintenanceWindowsStartedBetween(env.DB, lookbackStart, now),
    listMaintenanceWindowsEndedBetween(env.DB, lookbackStart, now),
  ]);

  const windowIds = [...new Set([...started.map((w) => w.id), ...ended.map((w) => w.id)])];
  const monitorIdsByWindowId = await listMaintenanceWindowMonitorIdsByWindowId(env.DB, windowIds);

  for (const w of started) {
    const channelsForEvent = notify.channels.filter((c) => c.created_at <= w.starts_at);
    if (channelsForEvent.length === 0) continue;

    const eventType = 'maintenance.started';
    const eventKey = `maintenance:${w.id}:started:${w.starts_at}`;
    const payload = {
      event: eventType,
      event_id: eventKey,
      timestamp: w.starts_at,
      maintenance: maintenanceWindowRowToPayload(w, monitorIdsByWindowId.get(w.id) ?? []),
    };

    notify.ctx.waitUntil(
      getWebhookDispatchModule()
        .then(({ dispatchWebhookToChannels }) =>
          dispatchWebhookToChannels({
            db: env.DB,
            env: notify.envRecord,
            channels: channelsForEvent,
            eventType,
            eventKey,
            payload,
          }),
        )
        .catch((err) => {
          console.error('notify: failed to dispatch maintenance.started', err);
        }),
    );
  }

  for (const w of ended) {
    const channelsForEvent = notify.channels.filter((c) => c.created_at <= w.ends_at);
    if (channelsForEvent.length === 0) continue;

    const eventType = 'maintenance.ended';
    const eventKey = `maintenance:${w.id}:ended:${w.ends_at}`;
    const payload = {
      event: eventType,
      event_id: eventKey,
      timestamp: w.ends_at,
      maintenance: maintenanceWindowRowToPayload(w, monitorIdsByWindowId.get(w.id) ?? []),
    };

    notify.ctx.waitUntil(
      getWebhookDispatchModule()
        .then(({ dispatchWebhookToChannels }) =>
          dispatchWebhookToChannels({
            db: env.DB,
            env: notify.envRecord,
            channels: channelsForEvent,
            eventType,
            eventKey,
            payload,
          }),
        )
        .catch((err) => {
          console.error('notify: failed to dispatch maintenance.ended', err);
        }),
    );
  }
}

export function queueMonitorNotification(
  env: Env,
  notify: NotifyContext | null,
  completed: CompletedNotificationMonitor,
): void {
  if (!notify || completed.maintenanceSuppressed || !completed.next.changed) {
    return;
  }

  const { row, checkedAt, prevStatus, outcome, next } = completed;
  const prevForEvent: MonitorStatus = prevStatus ?? 'unknown';
  let eventType: 'monitor.down' | 'monitor.up' | null = null;

  if ((prevForEvent === 'up' || prevForEvent === 'unknown') && next.status === 'down') {
    eventType = 'monitor.down';
  } else if (prevForEvent === 'down' && next.status === 'up') {
    eventType = 'monitor.up';
  }

  if (!eventType) {
    return;
  }

  const groupEventType = eventType;
  const eventSuffix = eventType === 'monitor.down' ? 'down' : 'up';
  const eventKey = `monitor:${row.id}:${eventSuffix}:${checkedAt}`;

  const payload = {
    event: eventType,
    event_id: eventKey,
    timestamp: checkedAt,
    monitor: {
      id: row.id,
      name: row.name,
      type: row.type,
      target: row.target,
      display_url: row.display_url ?? null,
    },
    state: {
      status: next.status,
      latency_ms: outcome.latencyMs,
      http_status: outcome.httpStatus,
      error: outcome.error,
      location: null,
      critical_alert:
        row.type === 'heartbeat' &&
        (row.heartbeat_critical_alert === true || row.heartbeat_critical_alert === 1),
    },
  };

  // A monitor may narrow the fan-out to an explicit channel set. Falls open to every enabled
  // channel when the stored selection is missing or unreadable, so corrupt data never silences
  // a monitor.
  const selectedChannelIds = parseSelectedChannelIds(row.notification_channel_ids_json);
  const dispatchChannels =
    selectedChannelIds === null
      ? notify.channels
      : notify.channels.filter((channel) => selectedChannelIds.has(channel.id));

  if (dispatchChannels.length > 0) {
    notify.ctx.waitUntil(
      getWebhookDispatchModule()
        .then(({ dispatchWebhookToChannels }) =>
          dispatchWebhookToChannels({
            db: env.DB,
            env: notify.envRecord,
            channels: dispatchChannels,
            eventType,
            eventKey,
            payload,
          }),
        )
        .catch((err) => {
          console.error('notify: failed to dispatch webhooks', err);
        }),
    );
  }

  if (row.type === 'heartbeat' && eventType === 'monitor.down') {
    const delaySec = row.heartbeat_escalation_delay_sec ?? null;
    if (delaySec !== null) {
      notify.ctx.waitUntil(
        env.DB.prepare(
          `INSERT OR IGNORE INTO heartbeat_escalations (
             incident_id, monitor_id, due_at, primary_channel_ids_json,
             critical_alert, status, created_at
           )
           SELECT i.id, ?1, ?2, ?3, ?4, 'pending', ?5
           FROM incidents i
           JOIN outages o ON o.id = i.outage_id
           WHERE o.monitor_id = ?1 AND o.ended_at IS NULL
           ORDER BY o.started_at DESC
           LIMIT 1`,
        )
          .bind(
            row.id,
            checkedAt + delaySec,
            row.notification_channel_ids_json ?? null,
            row.heartbeat_critical_alert === true || row.heartbeat_critical_alert === 1 ? 1 : 0,
            checkedAt,
          )
          .run()
          .catch((err) => {
            console.error('notify: failed to schedule heartbeat escalation', err);
          }),
      );
    }
  } else if (row.type === 'heartbeat' && eventType === 'monitor.up') {
    notify.ctx.waitUntil(
      env.DB.prepare(
        `UPDATE heartbeat_escalations
         SET status = 'cancelled'
         WHERE monitor_id = ?1 AND status = 'pending'`,
      )
        .bind(row.id)
        .run()
        .catch((err) => {
          console.error('notify: failed to cancel heartbeat escalation', err);
        }),
    );
  }

  // Notification groups are independent of the legacy channel fan-out above, so a monitor can
  // feed an immediate group, a debounced group and a digest schedule at the same time.
  // The registry comes from the shared context, so monitors outside every group do not queue
  // any extra background work.
  const groups = notify.groupsByMonitor.get(row.id);
  if (groups && groups.length > 0) {
    notify.ctx.waitUntil(
      import('../notify/groups')
        .then(({ recordGroupEventsForMonitor }) =>
          recordGroupEventsForMonitor(
            env,
            [{ monitorId: row.id, eventKey, eventType: groupEventType, payload, at: checkedAt }],
            { groupsByMonitor: new Map([[row.id, groups]]) },
          ),
        )
        .catch((err) => {
          console.error('notify: failed to record notification group events', err);
        }),
    );
  }
}

/** Dispatches overdue heartbeat escalations to active channels outside the primary responder set. */
export async function processHeartbeatEscalations(
  env: Env,
  notify: NotifyContext,
  now: number,
): Promise<void> {
  await env.DB.prepare(
    `UPDATE heartbeat_escalations
     SET status = 'cancelled'
     WHERE status = 'pending'
       AND incident_id IN (
         SELECT i.id
         FROM incidents i
         LEFT JOIN outages o ON o.id = i.outage_id
         WHERE i.acknowledged_at IS NOT NULL
            OR i.resolved_at IS NOT NULL
            OR o.ended_at IS NOT NULL
       )`,
  ).run();

  if (notify.channels.length === 0) return;

  const { results } = await env.DB.prepare(
    `SELECT e.incident_id, e.monitor_id, e.due_at, e.primary_channel_ids_json,
            e.critical_alert, i.title AS incident_title, i.message AS incident_message,
            i.started_at, m.name AS monitor_name
     FROM heartbeat_escalations e
     JOIN incidents i ON i.id = e.incident_id
     JOIN outages o ON o.id = i.outage_id
     JOIN monitors m ON m.id = e.monitor_id
     WHERE e.status = 'pending'
       AND e.due_at <= ?1
       AND i.acknowledged_at IS NULL
       AND i.resolved_at IS NULL
       AND o.ended_at IS NULL
     ORDER BY e.due_at, e.incident_id
     LIMIT 100`,
  )
    .bind(now)
    .all<{
      incident_id: number;
      monitor_id: number;
      due_at: number;
      primary_channel_ids_json: string | null;
      critical_alert: number | boolean;
      incident_title: string;
      incident_message: string | null;
      started_at: number;
      monitor_name: string;
    }>();

  for (const escalation of results ?? []) {
    const primaryChannelIds = parseSelectedChannelIds(escalation.primary_channel_ids_json);
    if (primaryChannelIds === null) {
      await env.DB.prepare(
        `UPDATE heartbeat_escalations SET status = 'cancelled'
         WHERE incident_id = ?1 AND status = 'pending'`,
      )
        .bind(escalation.incident_id)
        .run();
      continue;
    }

    const escalationChannels = notify.channels.filter(
      (channel) => !primaryChannelIds.has(channel.id),
    );
    if (escalationChannels.length === 0) {
      await env.DB.prepare(
        `UPDATE heartbeat_escalations SET status = 'cancelled'
         WHERE incident_id = ?1 AND status = 'pending'`,
      )
        .bind(escalation.incident_id)
        .run();
      continue;
    }

    const eventKey = `heartbeat-escalation:${escalation.incident_id}:${escalation.due_at}`;
    const criticalAlert = escalation.critical_alert === true || escalation.critical_alert === 1;
    const payload = {
      event: 'monitor.down',
      event_id: eventKey,
      timestamp: now,
      monitor: {
        id: escalation.monitor_id,
        name: escalation.monitor_name,
        type: 'heartbeat',
        target: null,
        display_url: null,
      },
      state: {
        status: 'down',
        latency_ms: null,
        http_status: null,
        error: escalation.incident_message ?? 'Heartbeat is overdue',
        location: null,
        critical_alert: criticalAlert,
        escalated: true,
      },
      incident: {
        id: escalation.incident_id,
        title: escalation.incident_title,
        message: escalation.incident_message,
        started_at: escalation.started_at,
      },
      escalation: { reason: 'primary_responder_unacknowledged', due_at: escalation.due_at },
    };

    try {
      const { dispatchWebhookToChannels } = await getWebhookDispatchModule();
      await dispatchWebhookToChannels({
        db: env.DB,
        env: notify.envRecord,
        channels: escalationChannels,
        eventType: 'monitor.down',
        eventKey,
        payload,
      });
      await env.DB.prepare(
        `UPDATE heartbeat_escalations
         SET status = 'escalated', escalated_at = ?2
         WHERE incident_id = ?1 AND status = 'pending'`,
      )
        .bind(escalation.incident_id, now)
        .run();
    } catch (error) {
      console.error('notify: heartbeat escalation delivery failed', escalation.incident_id, error);
    }
  }
}

/**
 * Sends one expiry warning (certificate or domain registration) through the monitor's channel
 * selection. Threshold crossings are decided by the caller so each warning fires once.
 */
export function queueExpiryNotification(
  env: Env,
  notify: NotifyContext | null,
  args: {
    monitor: {
      id: number;
      name: string;
      type: string;
      target: string;
      display_url: string | null;
      notification_channel_ids_json?: string | null;
    };
    kind: 'ssl' | 'domain';
    expiresAt: number;
    thresholdDays: number;
    checkedAt: number;
  },
): void {
  if (!notify) return;
  const { monitor, kind, expiresAt, thresholdDays, checkedAt } = args;

  const selectedChannelIds = parseSelectedChannelIds(monitor.notification_channel_ids_json);
  const dispatchChannels =
    selectedChannelIds === null
      ? notify.channels
      : notify.channels.filter((channel) => selectedChannelIds.has(channel.id));
  if (dispatchChannels.length === 0) return;

  const eventType = kind === 'ssl' ? 'monitor.ssl_expiring' : 'monitor.domain_expiring';
  const eventKey = `monitor:${monitor.id}:expiry:${kind}:${thresholdDays}:${expiresAt}`;
  const payload = {
    event: eventType,
    event_id: eventKey,
    timestamp: checkedAt,
    monitor: {
      id: monitor.id,
      name: monitor.name,
      type: monitor.type,
      target: monitor.target,
      display_url: monitor.display_url ?? null,
    },
    expiry: {
      kind,
      expires_at: expiresAt,
      days_left: Math.floor((expiresAt - checkedAt) / 86400),
      threshold_days: thresholdDays,
    },
  };

  notify.ctx.waitUntil(
    getWebhookDispatchModule()
      .then(({ dispatchWebhookToChannels }) =>
        dispatchWebhookToChannels({
          db: env.DB,
          env: notify.envRecord,
          channels: dispatchChannels,
          eventType,
          eventKey,
          payload,
        }),
      )
      .catch((err) => {
        console.error('notify: failed to dispatch expiry webhooks', err);
      }),
  );
}
