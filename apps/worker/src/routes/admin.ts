import { Hono } from 'hono';
import { z } from 'zod';

import {
  asc,
  eq,
  expectedStatusJsonSchema,
  forbiddenStatusJsonSchema,
  getDb,
  httpHeadersJsonSchema,
  incidentMonitors,
  maintenanceWindowJsonSchema,
  monitors,
  monitorState,
  notificationChannelIdsJsonSchema,
  parseDbJson,
  parseDbJsonNullable,
  serializeDbJson,
  serializeDbJsonNullable,
  type TelegramChannelConfig,
  type WebhookChannelConfig,
  webhookChannelConfigSchema,
} from '@uptimer/db';

import type { Env } from '../env';
import { requireAdmin } from '../middleware/auth';
import { AppError, handleError, handleNotFound } from '../middleware/errors';
import { requireAdminRateLimit } from '../middleware/rate-limit';
import { computePublicHomepagePayload } from '../public/homepage';
import {
  bumpHomepageIncidentGuardVersion,
  bumpHomepageMaintenanceGuardVersion,
  bumpHomepageMonitorGuardVersions,
  bumpHomepageSettingsGuardVersion,
} from '../public/homepage-guard-state';
import { buildNumberedPlaceholders, chunkPositiveIntegerIds } from '../public/visibility';
import { syncPublicMonitorRuntimeMonitorState } from '../public/monitor-runtime';
import { refreshPublicHomepageSnapshotIfNeeded } from '../snapshots';
import { generatePostmortem } from '../monitor/postmortem';
import { captureOutageScreenshot, loadOutageScreenshot } from '../monitor/screenshot';
import { runHttpCheck } from '../monitor/http';
import {
  validateHttpResponseAssertionConfig,
  type HttpResponseMatchMode,
} from '../monitor/http-assertions';
import { validateHttpTarget, validateTcpTarget } from '../monitor/targets';
import { runTcpCheck } from '../monitor/tcp';
import { heartbeatDeadlineAt } from '../monitor/heartbeat';
import {
  dispatchWebhookToChannel,
  dispatchWebhookToChannelLegacy,
  dispatchWebhookToChannels,
  type WebhookChannel,
} from '../notify/webhook';
import { encryptTelegramBotToken } from '../notify/telegram-token';
import { DEFAULT_MONITOR_PROBE_IDS } from '../probes/assignment';
import { adminAnalyticsRoutes } from './admin-analytics';
import { adminExportsRoutes } from './admin-exports';
import { adminProbeRoutes } from './admin-probes';
import { adminNotificationGroupRoutes } from './admin-notification-groups';
import { adminSettingsRoutes } from './admin-settings';
import { attachmentNamesSchema, updateAttachmentsSchema } from '../schemas/attachments';
import {
  createIncidentInputSchema,
  createIncidentUpdateInputSchema,
  groupSimilarIncidentsInputSchema,
  incidentSelectionInputSchema,
  resolveIncidentInputSchema,
} from '../schemas/incidents';
import {
  createMaintenanceWindowInputSchema,
  patchMaintenanceWindowInputSchema,
} from '../schemas/maintenance-windows';
import {
  assignMonitorsToGroupInputSchema,
  createMonitorInputSchema,
  monitorProbeIdsJsonSchema,
  patchMonitorInputSchema,
  removeMonitorGroupInputSchema,
  renameMonitorGroupInputSchema,
  reorderMonitorGroupsInputSchema,
} from '../schemas/monitors';
import {
  createNotificationChannelInputSchema,
  patchNotificationChannelInputSchema,
  type TelegramChannelCreateInput,
  type TelegramChannelPatchInput,
} from '../schemas/notification-channels';

export const adminRoutes = new Hono<{ Bindings: Env }>();
// The admin router is also invoked as a standalone Hono app (lazily, from hono-app.ts),
// where the parent's onError never sees its errors. Register the shared handler here so
// auth/validation failures keep their JSON error contract and status codes.
adminRoutes.onError(handleError);
adminRoutes.notFound(handleNotFound);

adminRoutes.use('*', requireAdminRateLimit);

// Lightweight token verification endpoint for the web UI.
//
// The admin UI is a static SPA and cannot know whether a token is valid without
// calling the Worker. Exposing a dedicated endpoint lets the UI validate a token
// before entering the admin panel.
adminRoutes.get('/auth/verify', requireAdmin, (c) => {
  return c.json({ ok: true });
});

adminRoutes.use('*', requireAdmin);

// Keep analytics endpoints in a separate router to reduce churn in this already-large file.
adminRoutes.route('/analytics', adminAnalyticsRoutes);
adminRoutes.route('/exports', adminExportsRoutes);
adminRoutes.route('/settings', adminSettingsRoutes);
adminRoutes.route('/probes', adminProbeRoutes);
adminRoutes.route('/notification-groups', adminNotificationGroupRoutes);

function queuePublicHomepageSnapshotRefresh(c: { env: Env; executionCtx: ExecutionContext }) {
  const now = Math.floor(Date.now() / 1000);
  c.executionCtx.waitUntil(
    refreshPublicHomepageSnapshotIfNeeded({
      db: c.env.DB,
      now,
      force: true,
      seedDataSnapshot: true,
      compute: () => computePublicHomepagePayload(c.env.DB, Math.floor(Date.now() / 1000)),
    }).catch((err) => {
      console.warn('homepage snapshot: refresh failed', err);
    }),
  );
}

/** 32 hex chars, URL-safe and unguessable enough for a ping endpoint. */
function createHeartbeatToken(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function normalizeMonitorGroupName(groupName: string | null | undefined): string | null {
  const trimmed = groupName?.trim() ?? '';
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeAssertionModeForStorage(
  value: string | null | undefined,
  mode: HttpResponseMatchMode | null | undefined,
): HttpResponseMatchMode | null {
  return typeof value === 'string' ? (mode ?? null) : null;
}

function throwOnInvalidHttpResponseAssertionConfig(input: {
  responseKeyword: string | null | undefined;
  responseKeywordMode: HttpResponseMatchMode | null | undefined;
  responseForbiddenKeyword: string | null | undefined;
  responseForbiddenKeywordMode: HttpResponseMatchMode | null | undefined;
}) {
  const issues = validateHttpResponseAssertionConfig(input);
  if (issues.length === 0) return;

  throw new AppError(400, 'INVALID_ARGUMENT', issues[0]!.message);
}

async function findGroupSortOrder(
  db: D1Database,
  groupName: string | null,
): Promise<number | null> {
  const sql =
    groupName === null
      ? `
      SELECT group_sort_order
      FROM monitors
      WHERE group_name IS NULL OR trim(group_name) = ''
      ORDER BY group_sort_order ASC, id ASC
      LIMIT 1
    `
      : `
      SELECT group_sort_order
      FROM monitors
      WHERE group_name IS NOT NULL
        AND trim(group_name) <> ''
        AND lower(trim(group_name)) = lower(?1)
      ORDER BY group_sort_order ASC, id ASC
      LIMIT 1
    `;

  const stmt = db.prepare(sql);
  const row =
    groupName === null
      ? await stmt.first<{ group_sort_order: number }>()
      : await stmt.bind(groupName).first<{ group_sort_order: number }>();

  return row?.group_sort_order ?? null;
}

async function syncGroupSortOrder(
  db: D1Database,
  groupName: string | null,
  groupSortOrder: number,
  updatedAt: number,
  skipMonitorId?: number,
): Promise<void> {
  const binds: (string | number)[] = [groupSortOrder, updatedAt];
  const scopeSql =
    groupName === null
      ? `(group_name IS NULL OR trim(group_name) = '')`
      : `(group_name IS NOT NULL AND trim(group_name) <> '' AND lower(trim(group_name)) = lower(?))`;

  if (groupName !== null) {
    binds.push(groupName);
  }

  const skipSql = skipMonitorId !== undefined ? ` AND id <> ?` : '';
  if (skipMonitorId !== undefined) {
    binds.push(skipMonitorId);
  }

  await db
    .prepare(
      `
      UPDATE monitors
      SET group_sort_order = ?,
          updated_at = ?
      WHERE ${scopeSql}${skipSql}
    `,
    )
    .bind(...binds)
    .run();
}

type MonitorGroupReorderEntry = {
  groupName: string | null;
  groupSortOrder: number;
};

function normalizeMonitorGroupReorderEntries(
  input: { group_name: string | null; group_sort_order: number }[],
): MonitorGroupReorderEntry[] {
  return input.map((group) => ({
    groupName: normalizeMonitorGroupName(group.group_name),
    groupSortOrder: group.group_sort_order,
  }));
}

function buildGroupReorderUpdate(
  groups: MonitorGroupReorderEntry[],
  updatedAt: number,
): { sql: string; binds: (string | number)[] } {
  const binds: (string | number)[] = [];
  const sortCaseClauses: string[] = [];
  const whereClauses: string[] = [];
  let idx = 1;

  for (const group of groups) {
    if (group.groupName === null) {
      const sortIdx = idx;
      idx += 1;
      binds.push(group.groupSortOrder);
      sortCaseClauses.push(`WHEN group_name IS NULL OR trim(group_name) = '' THEN ?${sortIdx}`);
      whereClauses.push(`(group_name IS NULL OR trim(group_name) = '')`);
      continue;
    }

    const nameIdx = idx;
    idx += 1;
    const sortIdx = idx;
    idx += 1;

    binds.push(group.groupName, group.groupSortOrder);

    sortCaseClauses.push(`WHEN lower(trim(group_name)) = lower(?${nameIdx}) THEN ?${sortIdx}`);
    whereClauses.push(`lower(trim(group_name)) = lower(?${nameIdx})`);
  }

  const updatedAtIdx = idx;
  binds.push(updatedAt);

  const sql = `
    UPDATE monitors
    SET
      group_sort_order = CASE
        ${sortCaseClauses.join('\n        ')}
        ELSE group_sort_order
      END,
      updated_at = ?${updatedAtIdx}
    WHERE ${whereClauses.join(' OR ')}
  `;

  return { sql, binds };
}

/**
 * Probe ids must reference registered probes; a typo would otherwise pin a monitor to a probe
 * that can never report and silently stop its checks.
 */
async function assertKnownProbeIds(db: D1Database, ids: readonly string[]): Promise<void> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return;
  const placeholders = unique.map((_, index) => `?${index + 1}`).join(', ');
  const { results } = await db
    .prepare(`SELECT id FROM probes WHERE id IN (${placeholders})`)
    .bind(...unique)
    .all<{ id: string }>();
  const known = new Set((results ?? []).map((row) => row.id));
  const unknown = unique.filter((probeId) => !known.has(probeId));
  if (unknown.length > 0) {
    throw new AppError(400, 'INVALID_ARGUMENT', `Unknown probe ids: ${unknown.join(', ')}`);
  }
}

function monitorRowToApi(
  row: typeof monitors.$inferSelect,
  state?: typeof monitorState.$inferSelect | null,
  metadata: MonitorMetadataEntry[] = [],
) {
  const groupName = normalizeMonitorGroupName(row.groupName);

  return {
    id: row.id,
    name: row.name,
    type: row.type,
    target: row.target,
    display_url: row.displayUrl,
    interval_sec: row.intervalSec,
    timeout_ms: row.timeoutMs,
    http_method: row.httpMethod,
    http_headers_json: parseDbJsonNullable(httpHeadersJsonSchema, row.httpHeadersJson, {
      field: 'http_headers_json',
    }),
    http_body: row.httpBody,
    follow_redirects: row.followRedirects,
    expected_status_json: parseDbJsonNullable(expectedStatusJsonSchema, row.expectedStatusJson, {
      field: 'expected_status_json',
    }),
    forbidden_status_json: parseDbJsonNullable(forbiddenStatusJsonSchema, row.forbiddenStatusJson, {
      field: 'forbidden_status_json',
    }),
    response_keyword: row.responseKeyword,
    response_keyword_mode: row.responseKeywordMode,
    response_forbidden_keyword: row.responseForbiddenKeyword,
    response_forbidden_keyword_mode: row.responseForbiddenKeywordMode,
    group_name: groupName,
    group_sort_order: row.groupSortOrder,
    sort_order: row.sortOrder,
    show_on_status_page: row.showOnStatusPage,
    is_active: row.isActive,
    probe_mode: row.probeMode,
    probe_ids: parseDbJsonNullable(monitorProbeIdsJsonSchema, row.probeIdsJson, {
      field: 'probe_ids_json',
    }),
    notification_channel_ids: parseDbJsonNullable(
      notificationChannelIdsJsonSchema,
      row.notificationChannelIdsJson,
      { field: 'notification_channel_ids_json' },
    ),
    maintenance_window: parseDbJsonNullable(
      maintenanceWindowJsonSchema,
      row.maintenanceWindowJson,
      { field: 'maintenance_window_json' },
    ),
    ssl_expiry_enabled: row.sslExpiryEnabled,
    domain_expiry_enabled: row.domainExpiryEnabled,
    ssl_expiry_alert_days: row.sslExpiryAlertDays ?? null,
    domain_expiry_alert_days: row.domainExpiryAlertDays ?? null,
    ssl_expires_at: row.sslExpiresAt ?? null,
    ssl_issuer: row.sslIssuer ?? null,
    domain_expires_at: row.domainExpiresAt ?? null,
    expiry_checked_at: row.expiryCheckedAt ?? null,
    keep_cookies: row.keepCookies,
    metadata,
    heartbeat_token: row.heartbeatToken ?? null,
    last_heartbeat_at: row.lastHeartbeatAt ?? null,
    heartbeat_grace_sec: row.heartbeatGraceSec ?? null,
    server_timezone: row.serverTimezone ?? null,
    heartbeat_escalation_delay_sec:
      row.type === 'heartbeat' ? (row.heartbeatEscalationDelaySec ?? null) : null,
    heartbeat_critical_alert: row.type === 'heartbeat' ? row.heartbeatCriticalAlert : false,
    failures_to_down_from_up: row.type === 'heartbeat' ? null : (row.failuresToDownFromUp ?? null),
    successes_to_up_from_down:
      row.type === 'heartbeat' ? null : (row.successesToUpFromDown ?? null),
    confirmation_period_sec: row.type === 'heartbeat' ? null : (row.confirmationPeriodSec ?? null),
    recovery_period_sec: row.type === 'heartbeat' ? null : (row.recoveryPeriodSec ?? null),
    created_at: row.createdAt,
    updated_at: row.updatedAt,

    // Runtime state (denormalized from monitor_state for admin list).
    status: state?.status ?? 'unknown',
    last_checked_at: state?.lastCheckedAt ?? null,
    last_status_change_at: state?.lastChangedAt ?? null,
    last_latency_ms: state?.lastLatencyMs ?? null,
    last_error: state?.lastError ?? null,
  };
}

export type MonitorMetadataEntry = { key: string; value: string };

async function loadMonitorMetadataByMonitorIds(
  db: D1Database,
  monitorIds: number[],
): Promise<Map<number, MonitorMetadataEntry[]>> {
  const byMonitor = new Map<number, MonitorMetadataEntry[]>();
  const ids = [...new Set(monitorIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length === 0) return byMonitor;

  // D1 allows at most 100 bound variables per statement, so wide monitor pages are chunked.
  for (const chunk of chunkPositiveIntegerIds(ids, 100)) {
    const placeholders = chunk.map((_, index) => `?${index + 1}`).join(', ');
    const { results } = await db
      .prepare(
        `SELECT monitor_id, key, value
         FROM monitor_metadata
         WHERE monitor_id IN (${placeholders})
         ORDER BY monitor_id, key`,
      )
      .bind(...chunk)
      .all<{ monitor_id: number; key: string; value: string }>();

    for (const row of results ?? []) {
      const entries = byMonitor.get(row.monitor_id) ?? [];
      entries.push({ key: row.key, value: row.value });
      byMonitor.set(row.monitor_id, entries);
    }
  }

  return byMonitor;
}

async function replaceMonitorMetadata(
  db: D1Database,
  monitorId: number,
  metadata: MonitorMetadataEntry[],
  now: number,
): Promise<void> {
  const statements = [
    db.prepare('DELETE FROM monitor_metadata WHERE monitor_id = ?1').bind(monitorId),
  ];
  for (const entry of metadata) {
    statements.push(
      db
        .prepare(
          `INSERT INTO monitor_metadata (monitor_id, key, value, created_at, updated_at)
           VALUES (?1, ?2, ?3, ?4, ?4)`,
        )
        .bind(monitorId, entry.key, entry.value, now),
    );
  }
  await db.batch(statements);
}

adminRoutes.get('/monitors', async (c) => {
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .default(50)
    .parse(c.req.query('limit'));
  const offset = z.coerce
    .number()
    .int()
    .min(0)
    .max(1_000_000)
    .optional()
    .default(0)
    .parse(c.req.query('offset'));
  const db = getDb(c.env);

  const rows = await db
    .select({ monitor: monitors, state: monitorState })
    .from(monitors)
    .leftJoin(monitorState, eq(monitorState.monitorId, monitors.id))
    .orderBy(
      asc(monitors.groupSortOrder),
      asc(monitors.groupName),
      asc(monitors.sortOrder),
      asc(monitors.id),
    )
    .limit(limit + 1)
    .offset(offset)
    .all();

  const page = rows.slice(0, limit);
  const metadataByMonitor = await loadMonitorMetadataByMonitorIds(
    c.env.DB,
    page.map((r) => r.monitor.id),
  );

  return c.json({
    monitors: page.map((r) =>
      monitorRowToApi(r.monitor, r.state, metadataByMonitor.get(r.monitor.id) ?? []),
    ),
    next_offset: rows.length > limit ? offset + limit : null,
  });
});

adminRoutes.get('/monitors/:id', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));
  const db = getDb(c.env);
  const row = await db
    .select({ monitor: monitors, state: monitorState })
    .from(monitors)
    .leftJoin(monitorState, eq(monitorState.monitorId, monitors.id))
    .where(eq(monitors.id, id))
    .get();

  if (!row) {
    throw new AppError(404, 'NOT_FOUND', 'Monitor not found');
  }

  const metadataByMonitor = await loadMonitorMetadataByMonitorIds(c.env.DB, [row.monitor.id]);

  return c.json({
    monitor: monitorRowToApi(row.monitor, row.state, metadataByMonitor.get(row.monitor.id) ?? []),
  });
});

adminRoutes.post('/monitors/groups/reorder', async (c) => {
  const rawBody = await c.req.json().catch(() => {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
  });
  const input = reorderMonitorGroupsInputSchema.parse(rawBody);
  const now = Math.floor(Date.now() / 1000);

  const groups = normalizeMonitorGroupReorderEntries(input.groups);
  const { sql, binds } = buildGroupReorderUpdate(groups, now);
  const result = await c.env.DB.prepare(sql)
    .bind(...binds)
    .run();

  await bumpHomepageMonitorGuardVersions(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  return c.json({
    updated_groups: groups.length,
    affected_monitors: result.meta.changes ?? 0,
  });
});

adminRoutes.post('/monitors/groups/assign', async (c) => {
  const rawBody = await c.req.json().catch(() => {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
  });
  const input = assignMonitorsToGroupInputSchema.parse(rawBody);
  const now = Math.floor(Date.now() / 1000);

  const monitorIds = [...new Set(input.monitor_ids)];
  const targetGroupName = normalizeMonitorGroupName(input.group_name);
  const targetGroupSortOrder =
    input.group_sort_order ?? (await findGroupSortOrder(c.env.DB, targetGroupName)) ?? 0;

  const placeholders = monitorIds.map(() => '?').join(', ');
  const result = await c.env.DB.prepare(
    `
      UPDATE monitors
      SET group_name = ?,
          group_sort_order = ?,
          updated_at = ?
      WHERE id IN (${placeholders})
    `,
  )
    .bind(targetGroupName, targetGroupSortOrder, now, ...monitorIds)
    .run();

  if (input.group_sort_order !== undefined) {
    await syncGroupSortOrder(c.env.DB, targetGroupName, targetGroupSortOrder, now);
  }

  await bumpHomepageMonitorGuardVersions(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  return c.json({
    group_name: targetGroupName,
    group_sort_order: targetGroupSortOrder,
    updated_monitors: result.meta.changes ?? 0,
  });
});

adminRoutes.post('/monitors/groups/rename', async (c) => {
  const rawBody = await c.req.json().catch(() => {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
  });
  const input = renameMonitorGroupInputSchema.parse(rawBody);
  const now = Math.floor(Date.now() / 1000);

  const existing = await findGroupSortOrder(c.env.DB, input.to);
  if (existing !== null && input.to.toLowerCase() !== input.from.toLowerCase()) {
    throw new AppError(409, 'GROUP_EXISTS', `Group "${input.to}" already exists`);
  }

  const result = await c.env.DB.prepare(
    `
      UPDATE monitors
      SET group_name = ?,
          updated_at = ?
      WHERE group_name IS NOT NULL
        AND trim(group_name) <> ''
        AND lower(trim(group_name)) = lower(?)
    `,
  )
    .bind(input.to, now, input.from)
    .run();

  if ((result.meta.changes ?? 0) === 0) {
    throw new AppError(404, 'NOT_FOUND', `Group "${input.from}" was not found`);
  }

  await bumpHomepageMonitorGuardVersions(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  return c.json({ group_name: input.to, updated_monitors: result.meta.changes ?? 0 });
});

adminRoutes.post('/monitors/groups/remove', async (c) => {
  const rawBody = await c.req.json().catch(() => {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
  });
  const input = removeMonitorGroupInputSchema.parse(rawBody);
  const now = Math.floor(Date.now() / 1000);

  // Removing a group keeps its monitors: they fall back to the default (ungrouped) group.
  const ungroupedSortOrder = (await findGroupSortOrder(c.env.DB, null)) ?? 0;
  const result = await c.env.DB.prepare(
    `
      UPDATE monitors
      SET group_name = NULL,
          group_sort_order = ?,
          updated_at = ?
      WHERE group_name IS NOT NULL
        AND trim(group_name) <> ''
        AND lower(trim(group_name)) = lower(?)
    `,
  )
    .bind(ungroupedSortOrder, now, input.name)
    .run();

  if ((result.meta.changes ?? 0) === 0) {
    throw new AppError(404, 'NOT_FOUND', `Group "${input.name}" was not found`);
  }

  await bumpHomepageMonitorGuardVersions(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  return c.json({ removed_group: input.name, moved_monitors: result.meta.changes ?? 0 });
});

adminRoutes.get('/settings/uptime-rating', async (c) => {
  const row = await c.env.DB.prepare('SELECT value FROM settings WHERE key = ?1')
    .bind('uptime_rating_level')
    .first<{ value: string }>();

  const n = Number.parseInt(row?.value ?? '', 10);
  const level = Number.isFinite(n) && n >= 1 && n <= 5 ? (n as 1 | 2 | 3 | 4 | 5) : 3;

  return c.json({ uptime_rating_level: level });
});

adminRoutes.put('/settings/uptime-rating', async (c) => {
  const rawBody = await c.req.json().catch(() => {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
  });

  const input = z.object({ uptime_rating_level: z.number().int().min(1).max(5) }).parse(rawBody);

  await c.env.DB.prepare(
    `
      INSERT INTO settings (key, value)
      VALUES (?1, ?2)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `,
  )
    .bind('uptime_rating_level', String(input.uptime_rating_level))
    .run();

  await bumpHomepageSettingsGuardVersion(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  return c.json({ uptime_rating_level: input.uptime_rating_level });
});

adminRoutes.post('/monitors', async (c) => {
  const rawBody = await c.req.json().catch(() => {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
  });
  const input = createMonitorInputSchema.parse(rawBody);
  if (input.probe_ids !== undefined) {
    await assertKnownProbeIds(c.env.DB, input.probe_ids);
  }

  const db = getDb(c.env);
  const now = Math.floor(Date.now() / 1000);
  const groupName = normalizeMonitorGroupName(input.group_name);
  const groupSortOrder =
    input.group_sort_order ?? (await findGroupSortOrder(c.env.DB, groupName)) ?? 0;

  const inserted = await db
    .insert(monitors)
    .values({
      name: input.name,
      type: input.type,
      target: input.type === 'heartbeat' ? '' : (input.target ?? ''),
      heartbeatToken: input.type === 'heartbeat' ? createHeartbeatToken() : null,
      displayUrl: input.display_url ?? null,
      intervalSec: input.interval_sec ?? 60,
      timeoutMs: input.timeout_ms ?? 10000,

      httpMethod: input.type === 'http' ? (input.http_method ?? null) : null,
      httpHeadersJson:
        input.type === 'http'
          ? serializeDbJsonNullable(httpHeadersJsonSchema, input.http_headers_json ?? null, {
              field: 'http_headers_json',
            })
          : null,
      httpBody: input.type === 'http' ? (input.http_body ?? null) : null,
      followRedirects: input.type === 'http' ? (input.follow_redirects ?? true) : true,
      expectedStatusJson:
        input.type === 'http'
          ? serializeDbJsonNullable(expectedStatusJsonSchema, input.expected_status_json ?? null, {
              field: 'expected_status_json',
            })
          : null,
      forbiddenStatusJson:
        input.type === 'http'
          ? serializeDbJsonNullable(
              forbiddenStatusJsonSchema,
              input.forbidden_status_json ?? null,
              {
                field: 'forbidden_status_json',
              },
            )
          : null,
      responseKeyword: input.type === 'http' ? (input.response_keyword ?? null) : null,
      responseKeywordMode:
        input.type === 'http'
          ? normalizeAssertionModeForStorage(
              input.response_keyword ?? null,
              input.response_keyword_mode,
            )
          : null,
      responseForbiddenKeyword:
        input.type === 'http' ? (input.response_forbidden_keyword ?? null) : null,
      responseForbiddenKeywordMode:
        input.type === 'http'
          ? normalizeAssertionModeForStorage(
              input.response_forbidden_keyword ?? null,
              input.response_forbidden_keyword_mode,
            )
          : null,

      groupName,
      groupSortOrder,
      sortOrder: input.sort_order ?? 0,
      showOnStatusPage: input.show_on_status_page ?? true,
      isActive: input.is_active ?? true,
      probeMode: input.probe_mode ?? (input.type === 'http' ? 'multi_region' : 'worker'),
      probeIdsJson:
        input.type === 'http' && (input.probe_mode ?? 'multi_region') === 'multi_region'
          ? JSON.stringify(input.probe_ids ?? DEFAULT_MONITOR_PROBE_IDS)
          : null,
      notificationChannelIdsJson:
        input.notification_channel_ids !== undefined
          ? serializeDbJsonNullable(
              notificationChannelIdsJsonSchema,
              input.notification_channel_ids,
            )
          : null,
      maintenanceWindowJson:
        input.maintenance_window !== undefined
          ? serializeDbJsonNullable(maintenanceWindowJsonSchema, input.maintenance_window)
          : null,
      sslExpiryEnabled: input.ssl_expiry_enabled ?? false,
      domainExpiryEnabled: input.domain_expiry_enabled ?? false,
      sslExpiryAlertDays: input.ssl_expiry_alert_days ?? null,
      domainExpiryAlertDays: input.domain_expiry_alert_days ?? null,
      keepCookies: input.type === 'http' ? (input.keep_cookies ?? false) : false,
      heartbeatGraceSec: input.type === 'heartbeat' ? (input.heartbeat_grace_sec ?? null) : null,
      serverTimezone: input.type === 'heartbeat' ? (input.server_timezone ?? null) : null,
      heartbeatDeadlineAt: null,
      heartbeatEscalationDelaySec:
        input.type === 'heartbeat' ? (input.heartbeat_escalation_delay_sec ?? 180) : null,
      heartbeatCriticalAlert:
        input.type === 'heartbeat' ? (input.heartbeat_critical_alert ?? false) : false,
      failuresToDownFromUp:
        input.type === 'heartbeat' ? null : (input.failures_to_down_from_up ?? null),
      successesToUpFromDown:
        input.type === 'heartbeat' ? null : (input.successes_to_up_from_down ?? null),
      confirmationPeriodSec:
        input.type === 'heartbeat' ? null : (input.confirmation_period_sec ?? null),
      recoveryPeriodSec: input.type === 'heartbeat' ? null : (input.recovery_period_sec ?? null),
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();

  if (input.group_sort_order !== undefined) {
    await syncGroupSortOrder(c.env.DB, groupName, groupSortOrder, now, inserted.id);
  }

  if (input.metadata !== undefined) {
    await replaceMonitorMetadata(c.env.DB, inserted.id, input.metadata, now);
  }

  await bumpHomepageMonitorGuardVersions(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  return c.json({ monitor: monitorRowToApi(inserted, null, input.metadata ?? []) }, 201);
});

adminRoutes.patch('/monitors/:id', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const rawBody = await c.req.json().catch(() => {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
  });
  const input = patchMonitorInputSchema.parse(rawBody);
  if (input.probe_ids !== undefined) {
    await assertKnownProbeIds(c.env.DB, input.probe_ids);
  }

  const db = getDb(c.env);
  const existing = await db.select().from(monitors).where(eq(monitors.id, id)).get();

  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Monitor not found');
  }
  if (existing.type !== 'heartbeat' && input.server_timezone != null) {
    throw new AppError(
      400,
      'INVALID_ARGUMENT',
      'server_timezone is only supported for heartbeat monitors',
    );
  }
  if (
    existing.type !== 'heartbeat' &&
    (input.heartbeat_escalation_delay_sec != null || input.heartbeat_critical_alert === true)
  ) {
    throw new AppError(
      400,
      'INVALID_ARGUMENT',
      'heartbeat escalation settings are only supported for heartbeat monitors',
    );
  }
  if (existing.type === 'heartbeat') {
    const stateFields = [
      'successes_to_up_from_down',
      'confirmation_period_sec',
      'recovery_period_sec',
    ] as const;
    if (stateFields.some((field) => input[field] != null)) {
      throw new AppError(
        400,
        'INVALID_ARGUMENT',
        'heartbeat monitors do not support failure or recovery thresholds',
      );
    }
  }

  // Validate target if being updated
  if (input.target !== undefined) {
    const targetErr =
      existing.type === 'heartbeat'
        ? 'heartbeat monitors do not take a target'
        : existing.type === 'http'
          ? validateHttpTarget(input.target)
          : validateTcpTarget(input.target);
    if (targetErr) {
      throw new AppError(400, 'INVALID_ARGUMENT', targetErr);
    }
  }

  // Prevent http_* fields on tcp monitors
  if (existing.type === 'tcp') {
    const httpFields = [
      'http_method',
      'http_headers_json',
      'http_body',
      'follow_redirects',
      'expected_status_json',
      'forbidden_status_json',
      'response_keyword',
      'response_keyword_mode',
      'response_forbidden_keyword',
      'response_forbidden_keyword_mode',
    ] as const;
    for (const field of httpFields) {
      if (input[field] !== undefined) {
        throw new AppError(
          400,
          'INVALID_ARGUMENT',
          'http_* fields are not allowed for tcp monitors',
        );
      }
    }
  }

  const now = Math.floor(Date.now() / 1000);
  const nextGroupName =
    input.group_name !== undefined
      ? normalizeMonitorGroupName(input.group_name)
      : normalizeMonitorGroupName(existing.groupName);
  const nextGroupSortOrder =
    input.group_sort_order !== undefined
      ? input.group_sort_order
      : ((await findGroupSortOrder(c.env.DB, nextGroupName)) ?? existing.groupSortOrder);
  const nextResponseKeyword =
    input.response_keyword !== undefined ? input.response_keyword : existing.responseKeyword;
  const nextResponseKeywordMode = normalizeAssertionModeForStorage(
    nextResponseKeyword,
    input.response_keyword_mode !== undefined
      ? input.response_keyword_mode
      : existing.responseKeywordMode,
  );
  const nextResponseForbiddenKeyword =
    input.response_forbidden_keyword !== undefined
      ? input.response_forbidden_keyword
      : existing.responseForbiddenKeyword;
  const nextResponseForbiddenKeywordMode = normalizeAssertionModeForStorage(
    nextResponseForbiddenKeyword,
    input.response_forbidden_keyword_mode !== undefined
      ? input.response_forbidden_keyword_mode
      : existing.responseForbiddenKeywordMode,
  );
  const nextServerTimezone =
    existing.type === 'heartbeat'
      ? input.server_timezone !== undefined
        ? input.server_timezone
        : existing.serverTimezone
      : null;
  const nextIntervalSec = input.interval_sec ?? existing.intervalSec;
  const nextHeartbeatGraceSec =
    input.heartbeat_grace_sec !== undefined
      ? input.heartbeat_grace_sec
      : existing.heartbeatGraceSec;

  throwOnInvalidHttpResponseAssertionConfig({
    responseKeyword: nextResponseKeyword,
    responseKeywordMode: nextResponseKeywordMode,
    responseForbiddenKeyword: nextResponseForbiddenKeyword,
    responseForbiddenKeywordMode: nextResponseForbiddenKeywordMode,
  });

  const nextProbeMode = input.probe_mode ?? existing.probeMode;
  const nextProbeIdsJson =
    existing.type !== 'http'
      ? null
      : input.probe_ids !== undefined
        ? JSON.stringify(input.probe_ids)
        : nextProbeMode === 'worker'
          ? null
          : (existing.probeIdsJson ??
            (existing.probeMode !== 'multi_region'
              ? JSON.stringify(DEFAULT_MONITOR_PROBE_IDS)
              : null));

  const updated = await db
    .update(monitors)
    .set({
      name: input.name ?? existing.name,
      target: input.target ?? existing.target,
      displayUrl: input.display_url !== undefined ? input.display_url : existing.displayUrl,
      intervalSec: input.interval_sec ?? existing.intervalSec,
      timeoutMs: input.timeout_ms ?? existing.timeoutMs,
      httpMethod: input.http_method !== undefined ? input.http_method : existing.httpMethod,
      httpHeadersJson:
        input.http_headers_json !== undefined
          ? serializeDbJsonNullable(httpHeadersJsonSchema, input.http_headers_json, {
              field: 'http_headers_json',
            })
          : existing.httpHeadersJson,
      httpBody: input.http_body !== undefined ? input.http_body : existing.httpBody,
      followRedirects:
        input.follow_redirects !== undefined ? input.follow_redirects : existing.followRedirects,
      expectedStatusJson:
        input.expected_status_json !== undefined
          ? serializeDbJsonNullable(expectedStatusJsonSchema, input.expected_status_json, {
              field: 'expected_status_json',
            })
          : existing.expectedStatusJson,
      forbiddenStatusJson:
        input.forbidden_status_json !== undefined
          ? serializeDbJsonNullable(forbiddenStatusJsonSchema, input.forbidden_status_json, {
              field: 'forbidden_status_json',
            })
          : existing.forbiddenStatusJson,
      responseKeyword: nextResponseKeyword,
      responseKeywordMode: nextResponseKeywordMode,
      responseForbiddenKeyword: nextResponseForbiddenKeyword,
      responseForbiddenKeywordMode: nextResponseForbiddenKeywordMode,
      groupName: nextGroupName,
      groupSortOrder: nextGroupSortOrder,
      sortOrder: input.sort_order ?? existing.sortOrder,
      showOnStatusPage: input.show_on_status_page ?? existing.showOnStatusPage,
      isActive: input.is_active ?? existing.isActive,
      probeMode: nextProbeMode,
      probeIdsJson: nextProbeIdsJson,
      notificationChannelIdsJson:
        input.notification_channel_ids !== undefined
          ? serializeDbJsonNullable(
              notificationChannelIdsJsonSchema,
              input.notification_channel_ids,
            )
          : existing.notificationChannelIdsJson,
      maintenanceWindowJson:
        input.maintenance_window !== undefined
          ? serializeDbJsonNullable(maintenanceWindowJsonSchema, input.maintenance_window)
          : existing.maintenanceWindowJson,
      sslExpiryEnabled: input.ssl_expiry_enabled ?? existing.sslExpiryEnabled,
      domainExpiryEnabled: input.domain_expiry_enabled ?? existing.domainExpiryEnabled,
      sslExpiryAlertDays:
        input.ssl_expiry_alert_days !== undefined
          ? input.ssl_expiry_alert_days
          : existing.sslExpiryAlertDays,
      domainExpiryAlertDays:
        input.domain_expiry_alert_days !== undefined
          ? input.domain_expiry_alert_days
          : existing.domainExpiryAlertDays,
      keepCookies: input.keep_cookies ?? existing.keepCookies,
      // Results describe the old target, so a target change invalidates them. Turning either
      // check on also clears the stamp so the next scheduled tick picks the monitor up.
      ...(input.target !== undefined && input.target !== existing.target
        ? {
            sslExpiresAt: null,
            sslIssuer: null,
            domainExpiresAt: null,
            expiryCheckedAt: null,
          }
        : (input.ssl_expiry_enabled === true && !existing.sslExpiryEnabled) ||
            (input.domain_expiry_enabled === true && !existing.domainExpiryEnabled)
          ? { expiryCheckedAt: null }
          : {}),
      heartbeatGraceSec: nextHeartbeatGraceSec,
      serverTimezone: nextServerTimezone,
      heartbeatDeadlineAt:
        existing.type === 'heartbeat' && existing.lastHeartbeatAt !== null
          ? heartbeatDeadlineAt(
              existing.lastHeartbeatAt,
              nextIntervalSec,
              nextHeartbeatGraceSec,
              nextServerTimezone,
            )
          : null,
      heartbeatEscalationDelaySec:
        existing.type === 'heartbeat'
          ? input.heartbeat_escalation_delay_sec !== undefined
            ? input.heartbeat_escalation_delay_sec
            : existing.heartbeatEscalationDelaySec
          : null,
      heartbeatCriticalAlert:
        existing.type === 'heartbeat'
          ? (input.heartbeat_critical_alert ?? existing.heartbeatCriticalAlert)
          : false,
      failuresToDownFromUp:
        existing.type === 'heartbeat'
          ? null
          : input.failures_to_down_from_up !== undefined
            ? input.failures_to_down_from_up
            : existing.failuresToDownFromUp,
      successesToUpFromDown:
        existing.type === 'heartbeat'
          ? null
          : input.successes_to_up_from_down !== undefined
            ? input.successes_to_up_from_down
            : existing.successesToUpFromDown,
      confirmationPeriodSec:
        existing.type === 'heartbeat'
          ? null
          : input.confirmation_period_sec !== undefined
            ? input.confirmation_period_sec
            : existing.confirmationPeriodSec,
      recoveryPeriodSec:
        existing.type === 'heartbeat'
          ? null
          : input.recovery_period_sec !== undefined
            ? input.recovery_period_sec
            : existing.recoveryPeriodSec,
      updatedAt: now,
    })
    .where(eq(monitors.id, id))
    .returning()
    .get();

  if (!updated) {
    throw new AppError(500, 'INTERNAL', 'Failed to update monitor');
  }

  if (input.group_sort_order !== undefined) {
    await syncGroupSortOrder(c.env.DB, nextGroupName, nextGroupSortOrder, now, updated.id);
  }

  if (input.metadata !== undefined) {
    await replaceMonitorMetadata(c.env.DB, updated.id, input.metadata, now);
  }

  await bumpHomepageMonitorGuardVersions(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  const metadataByMonitor = await loadMonitorMetadataByMonitorIds(c.env.DB, [updated.id]);

  return c.json({
    monitor: monitorRowToApi(updated, null, metadataByMonitor.get(updated.id) ?? []),
  });
});

/** Copies a monitor: same configuration and metadata, fresh name, no history. */
adminRoutes.post('/monitors/:id/duplicate', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const db = getDb(c.env);
  const existing = await db.select().from(monitors).where(eq(monitors.id, id)).get();

  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Monitor not found');
  }

  const now = Math.floor(Date.now() / 1000);
  const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...config } = existing;

  const inserted = await db
    .insert(monitors)
    .values({
      ...config,
      name: `${existing.name} (copy)`,
      // A copied heartbeat needs its own ping token or both monitors would share one.
      heartbeatToken: existing.type === 'heartbeat' ? createHeartbeatToken() : null,
      lastHeartbeatAt: null,
      heartbeatDeadlineAt: null,
      heartbeatEscalationDelaySec:
        existing.type === 'heartbeat' ? config.heartbeatEscalationDelaySec : null,
      heartbeatCriticalAlert: existing.type === 'heartbeat' ? config.heartbeatCriticalAlert : false,
      failuresToDownFromUp: existing.type === 'heartbeat' ? null : config.failuresToDownFromUp,
      successesToUpFromDown: existing.type === 'heartbeat' ? null : config.successesToUpFromDown,
      confirmationPeriodSec: existing.type === 'heartbeat' ? null : config.confirmationPeriodSec,
      recoveryPeriodSec: existing.type === 'heartbeat' ? null : config.recoveryPeriodSec,
      // Expiry values are per certificate/domain runs; the next sweep refills the copy's own.
      sslExpiresAt: null,
      sslIssuer: null,
      domainExpiresAt: null,
      expiryCheckedAt: null,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();

  const { results: metadataRows } = await c.env.DB.prepare(
    'SELECT key, value FROM monitor_metadata WHERE monitor_id = ?1 ORDER BY key',
  )
    .bind(id)
    .all<{ key: string; value: string }>();
  const metadata = (metadataRows ?? []).map((row) => ({ key: row.key, value: row.value }));
  if (metadata.length > 0) {
    await replaceMonitorMetadata(c.env.DB, inserted.id, metadata, now);
  }

  await bumpHomepageMonitorGuardVersions(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  return c.json({ monitor: monitorRowToApi(inserted, null, metadata) }, 201);
});

adminRoutes.delete('/monitors/:id', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const db = getDb(c.env);
  const existing = await db.select().from(monitors).where(eq(monitors.id, id)).get();

  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Monitor not found');
  }

  // Deleting a monitor must also stop future scheduled checks and keep analytics
  // consistent. We hard-delete and cascade-delete all monitor-scoped records.
  // (No FK constraints are enforced by D1 here.)
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM check_results WHERE monitor_id = ?1').bind(id),
    c.env.DB.prepare('DELETE FROM probe_check_results WHERE monitor_id = ?1').bind(id),
    c.env.DB.prepare('DELETE FROM monitor_probe_state WHERE monitor_id = ?1').bind(id),
    c.env.DB.prepare('DELETE FROM notification_group_pending_events WHERE monitor_id = ?1').bind(
      id,
    ),
    c.env.DB.prepare('DELETE FROM notification_group_monitors WHERE monitor_id = ?1').bind(id),
    c.env.DB.prepare('DELETE FROM outages WHERE monitor_id = ?1').bind(id),
    c.env.DB.prepare('DELETE FROM monitor_state WHERE monitor_id = ?1').bind(id),
    c.env.DB.prepare('DELETE FROM monitor_daily_rollups WHERE monitor_id = ?1').bind(id),
    c.env.DB.prepare('DELETE FROM maintenance_window_monitors WHERE monitor_id = ?1').bind(id),
    c.env.DB.prepare('DELETE FROM incident_monitors WHERE monitor_id = ?1').bind(id),
    c.env.DB.prepare('DELETE FROM monitor_metadata WHERE monitor_id = ?1').bind(id),
    c.env.DB.prepare('DELETE FROM monitors WHERE id = ?1').bind(id),
  ]);

  await bumpHomepageMonitorGuardVersions(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  return c.json({ deleted: true });
});

/** Runs the certificate / domain expiry lookups right now instead of waiting for the sweep. */
adminRoutes.post('/monitors/:id/expiry-check', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const monitor = await c.env.DB.prepare(
    `
      SELECT
        id, name, type, target, display_url,
        ssl_expiry_enabled, domain_expiry_enabled,
        ssl_expires_at, domain_expires_at, notification_channel_ids_json
      FROM monitors
      WHERE id = ?1
    `,
  )
    .bind(id)
    .first<{
      id: number;
      name: string;
      type: string;
      target: string;
      display_url: string | null;
      ssl_expiry_enabled: number;
      domain_expiry_enabled: number;
      ssl_expires_at: number | null;
      domain_expires_at: number | null;
      ssl_expiry_alert_days: number | null;
      domain_expiry_alert_days: number | null;
      notification_channel_ids_json: string | null;
    }>();

  if (!monitor) {
    throw new AppError(404, 'NOT_FOUND', 'Monitor not found');
  }

  if (!monitor.ssl_expiry_enabled && !monitor.domain_expiry_enabled) {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Expiry checks are disabled for this monitor');
  }

  const now = Math.floor(Date.now() / 1000);
  const { checkAndStoreMonitorExpiry, crossedExpiryThreshold, expiryThresholdsFor } =
    await import('../monitor/expiry');
  const { createNotifyContext, queueExpiryNotification } =
    await import('../scheduler/notifications');

  const outcome = await checkAndStoreMonitorExpiry(c.env, monitor, now);
  const notify = await createNotifyContext(c.env, c.executionCtx);

  if (outcome.sslExpiresAt !== null) {
    const threshold = crossedExpiryThreshold(
      monitor.ssl_expires_at,
      outcome.sslExpiresAt,
      now,
      expiryThresholdsFor(monitor.ssl_expiry_alert_days),
    );
    if (threshold !== null) {
      queueExpiryNotification(c.env, notify, {
        monitor,
        kind: 'ssl',
        expiresAt: outcome.sslExpiresAt,
        thresholdDays: threshold,
        checkedAt: now,
      });
    }
  }
  if (outcome.domainExpiresAt !== null) {
    const threshold = crossedExpiryThreshold(
      monitor.domain_expires_at,
      outcome.domainExpiresAt,
      now,
      expiryThresholdsFor(monitor.domain_expiry_alert_days),
    );
    if (threshold !== null) {
      queueExpiryNotification(c.env, notify, {
        monitor,
        kind: 'domain',
        expiresAt: outcome.domainExpiresAt,
        thresholdDays: threshold,
        checkedAt: now,
      });
    }
  }

  const refreshed = await getDb(c.env).select().from(monitors).where(eq(monitors.id, id)).get();
  const metadataByMonitor = await loadMonitorMetadataByMonitorIds(c.env.DB, [id]);

  return c.json({
    monitor: refreshed ? monitorRowToApi(refreshed, null, metadataByMonitor.get(id) ?? []) : null,
    errors: outcome.errors,
  });
});

adminRoutes.post('/monitors/:id/test', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const db = getDb(c.env);
  const monitor = await db.select().from(monitors).where(eq(monitors.id, id)).get();

  if (!monitor) {
    throw new AppError(404, 'NOT_FOUND', 'Monitor not found');
  }

  let outcome;
  if (monitor.type === 'http') {
    outcome = await runHttpCheck({
      url: monitor.target,
      timeoutMs: monitor.timeoutMs,
      method: (monitor.httpMethod as 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD') ?? 'GET',
      headers: parseDbJsonNullable(httpHeadersJsonSchema, monitor.httpHeadersJson, {
        field: 'http_headers_json',
      }),
      body: monitor.httpBody,
      followRedirects: monitor.followRedirects,
      expectedStatus: parseDbJsonNullable(expectedStatusJsonSchema, monitor.expectedStatusJson, {
        field: 'expected_status_json',
      }),
      forbiddenStatus: parseDbJsonNullable(forbiddenStatusJsonSchema, monitor.forbiddenStatusJson, {
        field: 'forbidden_status_json',
      }),
      responseKeyword: monitor.responseKeyword,
      responseKeywordMode: monitor.responseKeywordMode,
      responseForbiddenKeyword: monitor.responseForbiddenKeyword,
      responseForbiddenKeywordMode: monitor.responseForbiddenKeywordMode,
    });
  } else {
    outcome = await runTcpCheck({
      target: monitor.target,
      timeoutMs: monitor.timeoutMs,
    });
  }

  return c.json({
    monitor: { id: monitor.id, name: monitor.name, type: monitor.type },
    result: {
      status: outcome.status,
      latency_ms: outcome.latencyMs,
      http_status: outcome.httpStatus,
      error: outcome.error,
      attempts: outcome.attempts,
    },
  });
});

adminRoutes.post('/monitors/:id/test-alert', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const db = getDb(c.env);
  const monitor = await db.select().from(monitors).where(eq(monitors.id, id)).get();

  if (!monitor) {
    throw new AppError(404, 'NOT_FOUND', 'Monitor not found');
  }

  const { results: channelRows } = await c.env.DB.prepare(
    `
      SELECT id, name, config_json
      FROM notification_channels
      WHERE is_active = 1 AND type = 'webhook'
      ORDER BY id
    `,
  ).all<{ id: number; name: string; config_json: string }>();

  // Only channels that would receive this monitor's own down alert take part in the test, so a
  // channel restricted to incidents or maintenance is not pinged with a monitor event.
  const channels = (channelRows ?? [])
    .map((row) => ({
      id: row.id,
      name: row.name,
      config: parseDbJson(webhookChannelConfigSchema, row.config_json, {
        field: 'config_json',
      }),
    }))
    .filter((channel) => {
      const enabled = channel.config.enabled_events;
      return !enabled || enabled.length === 0 || enabled.includes('monitor.down');
    });

  const now = Math.floor(Date.now() / 1000);
  const eventKey = `test:monitor:${id}:${now}`;
  const payload = {
    event: 'test.ping',
    event_id: eventKey,
    timestamp: now,
    monitor: {
      id: monitor.id,
      name: monitor.name,
      type: monitor.type,
      target: monitor.target,
      display_url: monitor.displayUrl ?? null,
    },
    state: {
      status: 'down',
      latency_ms: null,
      http_status: null,
      error: 'Test alert from Uptimer',
      location: null,
    },
  };

  await Promise.allSettled(
    channels.map((channel) =>
      dispatchWebhookToChannel({
        db: c.env.DB,
        env: c.env as unknown as Record<string, unknown>,
        channel,
        eventType: 'test.ping',
        eventKey,
        payload,
      }),
    ),
  );

  const { results: deliveries } = await c.env.DB.prepare(
    `
      SELECT channel_id, status, http_status, error
      FROM notification_deliveries
      WHERE event_key = ?1
    `,
  )
    .bind(eventKey)
    .all<{
      channel_id: number;
      status: 'success' | 'failed';
      http_status: number | null;
      error: string | null;
    }>();

  const byChannel = new Map((deliveries ?? []).map((row) => [row.channel_id, row]));

  return c.json({
    event_key: eventKey,
    channels: channels.length,
    results: channels.map((channel) => {
      const delivery = byChannel.get(channel.id);
      return {
        channel_id: channel.id,
        name: channel.name,
        status: delivery?.status ?? 'failed',
        http_status: delivery?.http_status ?? null,
        error: delivery?.error ?? null,
      };
    }),
  });
});

adminRoutes.post('/monitors/:id/pause', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const db = getDb(c.env);
  const monitor = await db.select().from(monitors).where(eq(monitors.id, id)).get();

  if (!monitor) {
    throw new AppError(404, 'NOT_FOUND', 'Monitor not found');
  }

  const now = Math.floor(Date.now() / 1000);

  // Keep the state row present so public/admin payloads can reliably surface `paused`.
  // Reset streaks to avoid flapping thresholds being affected when the monitor resumes.
  await c.env.DB.batch([
    c.env.DB.prepare(
      `
        INSERT INTO monitor_state (
          monitor_id,
          status,
          last_checked_at,
          last_changed_at,
          last_latency_ms,
          last_error,
          consecutive_failures,
          consecutive_successes
        ) VALUES (?1, 'paused', NULL, ?2, NULL, NULL, 0, 0)
        ON CONFLICT(monitor_id) DO UPDATE SET
          status = 'paused',
          last_changed_at = ?2,
          consecutive_failures = 0,
          consecutive_successes = 0,
          failure_started_at = NULL,
          recovery_started_at = NULL
      `,
    ).bind(id, now),

    // If the monitor was DOWN when it got paused, the scheduler will no longer run to close the outage.
    // Close any open outage interval so analytics/exports don't keep accumulating downtime indefinitely.
    c.env.DB.prepare(
      `
        UPDATE outages
        SET ended_at = ?1
        WHERE monitor_id = ?2 AND ended_at IS NULL
      `,
    ).bind(now, id),
  ]);

  const state = await db.select().from(monitorState).where(eq(monitorState.monitorId, id)).get();
  await syncPublicMonitorRuntimeMonitorState(c.env.DB, {
    monitorId: id,
    status: state?.status ?? null,
    lastCheckedAt: state?.lastCheckedAt ?? null,
    now,
  });

  await bumpHomepageMonitorGuardVersions(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  const metadataByMonitor = await loadMonitorMetadataByMonitorIds(c.env.DB, [id]);

  return c.json({
    monitor: monitorRowToApi(monitor, state ?? null, metadataByMonitor.get(id) ?? []),
  });
});

adminRoutes.post('/monitors/:id/resume', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const db = getDb(c.env);
  const monitor = await db.select().from(monitors).where(eq(monitors.id, id)).get();

  if (!monitor) {
    throw new AppError(404, 'NOT_FOUND', 'Monitor not found');
  }

  const now = Math.floor(Date.now() / 1000);

  // Resume by returning to UNKNOWN so the scheduler will pick it up on the next tick.
  await c.env.DB.prepare(
    `
      INSERT INTO monitor_state (
        monitor_id,
        status,
        last_checked_at,
        last_changed_at,
        last_latency_ms,
        last_error,
        consecutive_failures,
        consecutive_successes
      ) VALUES (?1, 'unknown', NULL, ?2, NULL, NULL, 0, 0)
      ON CONFLICT(monitor_id) DO UPDATE SET
        status = 'unknown',
        last_changed_at = ?2,
        consecutive_failures = 0,
        consecutive_successes = 0,
        failure_started_at = NULL,
        recovery_started_at = NULL
    `,
  )
    .bind(id, now)
    .run();

  const state = await db.select().from(monitorState).where(eq(monitorState.monitorId, id)).get();

  await bumpHomepageMonitorGuardVersions(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  const metadataByMonitor = await loadMonitorMetadataByMonitorIds(c.env.DB, [id]);

  return c.json({
    monitor: monitorRowToApi(monitor, state ?? null, metadataByMonitor.get(id) ?? []),
  });
});

type NotificationChannelRow = {
  id: number;
  name: string;
  type: string;
  config_json: string;
  is_active: number;
  created_at: number;
};

type NotificationChannelInputConfig =
  | Exclude<WebhookChannelConfig, TelegramChannelConfig>
  | TelegramChannelCreateInput
  | TelegramChannelPatchInput;

type TelegramApiChannelConfig = Omit<TelegramChannelConfig, 'bot_token_encrypted'> & {
  bot_token_configured: boolean;
  bot_token_source: 'stored' | 'secret_ref';
};

type NotificationChannelApiConfig =
  | Exclude<WebhookChannelConfig, TelegramChannelConfig>
  | TelegramApiChannelConfig;

function isTelegramInputConfig(
  config: NotificationChannelInputConfig,
): config is TelegramChannelCreateInput | TelegramChannelPatchInput {
  return config.preset === 'telegram';
}

function isTelegramStoredConfig(
  config: WebhookChannelConfig | undefined,
): config is TelegramChannelConfig {
  return config?.preset === 'telegram';
}

async function normalizeNotificationConfigForStorage(
  env: Env,
  inputConfig: NotificationChannelInputConfig,
  existingConfig?: WebhookChannelConfig,
): Promise<WebhookChannelConfig> {
  if (!isTelegramInputConfig(inputConfig)) {
    return inputConfig;
  }

  const {
    bot_token: botToken,
    bot_token_secret_ref: botTokenSecretRef,
    ...telegramConfig
  } = inputConfig;
  const baseTelegramConfig = isTelegramStoredConfig(existingConfig) ? existingConfig : undefined;

  if (botToken) {
    const adminToken = env.ADMIN_TOKEN?.trim();
    if (!adminToken) {
      throw new AppError(500, 'INTERNAL', 'Admin token not configured');
    }

    return {
      ...telegramConfig,
      bot_token_encrypted: await encryptTelegramBotToken(adminToken, botToken),
    };
  }

  if (botTokenSecretRef) {
    return {
      ...telegramConfig,
      bot_token_secret_ref: botTokenSecretRef,
    };
  }

  if (baseTelegramConfig?.bot_token_encrypted) {
    return {
      ...telegramConfig,
      bot_token_encrypted: baseTelegramConfig.bot_token_encrypted,
    };
  }

  if (baseTelegramConfig?.bot_token_secret_ref) {
    return {
      ...telegramConfig,
      bot_token_secret_ref: baseTelegramConfig.bot_token_secret_ref,
    };
  }

  throw new AppError(400, 'INVALID_ARGUMENT', 'Telegram bot token is required');
}

function sanitizeNotificationConfigForApi(
  config: WebhookChannelConfig,
): NotificationChannelApiConfig {
  if (!isTelegramStoredConfig(config)) {
    return config;
  }

  const { bot_token_encrypted: encryptedToken, ...telegramConfig } = config;

  return {
    ...telegramConfig,
    bot_token_configured: Boolean(encryptedToken || telegramConfig.bot_token_secret_ref),
    bot_token_source: telegramConfig.bot_token_secret_ref ? 'secret_ref' : 'stored',
  };
}

function notificationChannelRowToApi(row: NotificationChannelRow) {
  const config = parseDbJson(webhookChannelConfigSchema, row.config_json, { field: 'config_json' });

  return {
    id: row.id,
    name: row.name,
    type: row.type,
    config_json: sanitizeNotificationConfigForApi(config),
    is_active: row.is_active === 1,
    created_at: row.created_at,
  };
}

adminRoutes.get('/notification-channels', async (c) => {
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .default(50)
    .parse(c.req.query('limit'));

  const { results } = await c.env.DB.prepare(
    `
      SELECT id, name, type, config_json, is_active, created_at
      FROM notification_channels
      ORDER BY id
      LIMIT ?1
    `,
  )
    .bind(limit)
    .all<NotificationChannelRow>();

  return c.json({ notification_channels: (results ?? []).map(notificationChannelRowToApi) });
});

adminRoutes.post('/notification-channels', async (c) => {
  const rawBody = await c.req.json().catch(() => {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
  });
  const input = createNotificationChannelInputSchema.parse(rawBody);

  const now = Math.floor(Date.now() / 1000);
  const isActive = input.is_active ?? true;
  const storageConfig = await normalizeNotificationConfigForStorage(c.env, input.config_json);
  const configJson = serializeDbJson(webhookChannelConfigSchema, storageConfig, {
    field: 'config_json',
  });

  const row = await c.env.DB.prepare(
    `
      INSERT INTO notification_channels (name, type, config_json, is_active, created_at)
      VALUES (?1, ?2, ?3, ?4, ?5)
      RETURNING id, name, type, config_json, is_active, created_at
    `,
  )
    .bind(input.name, input.type, configJson, isActive ? 1 : 0, now)
    .first<NotificationChannelRow>();

  if (!row) {
    throw new AppError(500, 'INTERNAL', 'Failed to create notification channel');
  }

  return c.json({ notification_channel: notificationChannelRowToApi(row) }, 201);
});

adminRoutes.patch('/notification-channels/:id', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const rawBody = await c.req.json().catch(() => {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
  });
  const input = patchNotificationChannelInputSchema.parse(rawBody);

  const existing = await c.env.DB.prepare(
    `
      SELECT id, name, type, config_json, is_active, created_at
      FROM notification_channels
      WHERE id = ?1
    `,
  )
    .bind(id)
    .first<NotificationChannelRow>();

  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Notification channel not found');
  }

  const nextName = input.name ?? existing.name;
  const nextIsActive =
    input.is_active !== undefined ? (input.is_active ? 1 : 0) : existing.is_active;
  const existingConfig = parseDbJson(webhookChannelConfigSchema, existing.config_json, {
    field: 'config_json',
  });
  const nextConfigJson =
    input.config_json !== undefined
      ? serializeDbJson(
          webhookChannelConfigSchema,
          await normalizeNotificationConfigForStorage(c.env, input.config_json, existingConfig),
          { field: 'config_json' },
        )
      : existing.config_json;

  const updated = await c.env.DB.prepare(
    `
      UPDATE notification_channels
      SET name = ?1, config_json = ?2, is_active = ?3
      WHERE id = ?4
      RETURNING id, name, type, config_json, is_active, created_at
    `,
  )
    .bind(nextName, nextConfigJson, nextIsActive, id)
    .first<NotificationChannelRow>();

  if (!updated) {
    throw new AppError(500, 'INTERNAL', 'Failed to update notification channel');
  }

  return c.json({ notification_channel: notificationChannelRowToApi(updated) });
});

adminRoutes.delete('/notification-channels/:id', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const existing = await c.env.DB.prepare(
    `
      SELECT id
      FROM notification_channels
      WHERE id = ?1
    `,
  )
    .bind(id)
    .first<{ id: number }>();

  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Notification channel not found');
  }

  // Keep notification_deliveries tidy; these rows become orphaned once the channel is removed.
  await c.env.DB.batch([
    c.env.DB.prepare(
      `
        DELETE FROM notification_deliveries
        WHERE channel_id = ?1
      `,
    ).bind(id),
    c.env.DB.prepare('DELETE FROM notification_group_channels WHERE channel_id = ?1').bind(id),
    c.env.DB.prepare(
      `
        DELETE FROM notification_channels
        WHERE id = ?1
      `,
    ).bind(id),
  ]);

  return c.json({ deleted: true });
});

type NotificationDeliveryRow = {
  status: string;
  http_status: number | null;
  error: string | null;
  created_at: number;
};

type ActiveWebhookChannelRow = {
  id: number;
  name: string;
  config_json: string;
};

async function listActiveWebhookChannels(db: D1Database): Promise<WebhookChannel[]> {
  const { results } = await db
    .prepare(
      `
      SELECT id, name, config_json
      FROM notification_channels
      WHERE is_active = 1 AND type = 'webhook'
      ORDER BY id
    `,
    )
    .all<ActiveWebhookChannelRow>();

  return (results ?? []).map((r) => ({
    id: r.id,
    name: r.name,
    config: parseDbJson(webhookChannelConfigSchema, r.config_json, { field: 'config_json' }),
  }));
}

function normalizeIdList(ids: number[]): number[] {
  const out: number[] = [];
  const seen = new Set<number>();
  for (const id of ids) {
    if (!Number.isFinite(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

async function ensureMonitorsExist(db: D1Database, monitorIds: number[]): Promise<void> {
  const ids = normalizeIdList(monitorIds);
  if (ids.length === 0) {
    throw new AppError(
      400,
      'INVALID_ARGUMENT',
      '`monitor_ids` must contain at least one monitor id',
    );
  }

  const placeholders = ids.map((_, idx) => `?${idx + 1}`).join(', ');
  const { results } = await db
    .prepare(
      `
        SELECT id
        FROM monitors
        WHERE id IN (${placeholders})
      `,
    )
    .bind(...ids)
    .all<{ id: number }>();

  const found = new Set((results ?? []).map((r) => r.id));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new AppError(400, 'INVALID_ARGUMENT', `Monitor(s) not found: ${missing.join(', ')}`);
  }
}

type IncidentRow = {
  id: number;
  title: string;
  status: string;
  impact: string;
  message: string | null;
  started_at: number;
  resolved_at: number | null;
  acknowledged_at: number | null;
  similar_group_id: number | null;
};

type IncidentUpdateRow = {
  id: number;
  incident_id: number;
  status: string | null;
  message: string;
  created_at: number;
  attachments: string;
};

type IncidentMonitorLinkRow = {
  incident_id: number;
  monitor_id: number;
};

function toIncidentStatus(
  value: string | null,
): 'investigating' | 'identified' | 'monitoring' | 'resolved' {
  switch (value) {
    case 'investigating':
    case 'identified':
    case 'monitoring':
    case 'resolved':
      return value;
    default:
      return 'investigating';
  }
}

function toIncidentImpact(value: string | null): 'none' | 'minor' | 'major' | 'critical' {
  switch (value) {
    case 'none':
    case 'minor':
    case 'major':
    case 'critical':
      return value;
    default:
      return 'minor';
  }
}

function incidentUpdateRowToApi(row: IncidentUpdateRow) {
  return {
    id: row.id,
    incident_id: row.incident_id,
    status: row.status === null ? null : toIncidentStatus(row.status),
    message: row.message,
    created_at: row.created_at,
    attachments: attachmentNamesSchema.parse(parseJsonColumn(row.attachments)),
  };
}

function incidentRowToApi(
  row: IncidentRow,
  updates: IncidentUpdateRow[] = [],
  monitorIds: number[] = [],
) {
  return {
    id: row.id,
    title: row.title,
    status: toIncidentStatus(row.status),
    impact: toIncidentImpact(row.impact),
    message: row.message,
    started_at: row.started_at,
    resolved_at: row.resolved_at,
    acknowledged_at: row.acknowledged_at,
    similar_group_id: row.similar_group_id,
    monitor_ids: monitorIds,
    updates: updates.map(incidentUpdateRowToApi),
  };
}

async function listIncidentUpdatesByIncidentId(
  db: D1Database,
  incidentIds: number[],
): Promise<Map<number, IncidentUpdateRow[]>> {
  const byIncident = new Map<number, IncidentUpdateRow[]>();

  for (const ids of chunkPositiveIntegerIds(incidentIds, 100)) {
    const placeholders = buildNumberedPlaceholders(ids.length);
    const sql = `
      SELECT id, incident_id, status, message, created_at, attachments
      FROM incident_updates
      WHERE incident_id IN (${placeholders})
      ORDER BY incident_id, created_at, id
    `;

    const { results } = await db
      .prepare(sql)
      .bind(...ids)
      .all<IncidentUpdateRow>();
    for (const r of results ?? []) {
      const existing = byIncident.get(r.incident_id) ?? [];
      existing.push(r);
      byIncident.set(r.incident_id, existing);
    }
  }
  return byIncident;
}

async function listIncidentMonitorIdsByIncidentId(
  db: D1Database,
  incidentIds: number[],
): Promise<Map<number, number[]>> {
  const byIncident = new Map<number, number[]>();

  for (const ids of chunkPositiveIntegerIds(incidentIds, 100)) {
    const placeholders = buildNumberedPlaceholders(ids.length);
    const sql = `
      SELECT incident_id, monitor_id
      FROM incident_monitors
      WHERE incident_id IN (${placeholders})
      ORDER BY incident_id, monitor_id
    `;

    const { results } = await db
      .prepare(sql)
      .bind(...ids)
      .all<IncidentMonitorLinkRow>();
    for (const r of results ?? []) {
      const existing = byIncident.get(r.incident_id) ?? [];
      existing.push(r.monitor_id);
      byIncident.set(r.incident_id, existing);
    }
  }

  return byIncident;
}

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

function maintenanceWindowRowToApi(row: MaintenanceWindowRow, monitorIds: number[] = []) {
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

adminRoutes.post('/notification-channels/:id/test', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const channelRow = await c.env.DB.prepare(
    `
      SELECT id, name, type, config_json, is_active, created_at
      FROM notification_channels
      WHERE id = ?1
    `,
  )
    .bind(id)
    .first<NotificationChannelRow>();

  if (!channelRow) {
    throw new AppError(404, 'NOT_FOUND', 'Notification channel not found');
  }

  const config = parseDbJson(webhookChannelConfigSchema, channelRow.config_json, {
    field: 'config_json',
  });
  const channel = { id: channelRow.id, name: channelRow.name, config };

  const now = Math.floor(Date.now() / 1000);
  const eventKey = `test:webhook:${id}:${now}`;
  const payload = {
    event: 'test.ping',
    event_id: eventKey,
    timestamp: now,
    // Provide representative fields so templates can be validated via the test button.
    monitor: { id: 0, name: 'Example monitor', type: 'http', target: 'https://example.com/health' },
    state: { status: 'up', latency_ms: 123, http_status: 200, error: null, location: null },
  };

  await dispatchWebhookToChannelLegacy({
    db: c.env.DB,
    env: c.env as unknown as Record<string, unknown>,
    channel,
    eventKey,
    payload,
  });

  const delivery = await c.env.DB.prepare(
    `
      SELECT status, http_status, error, created_at
      FROM notification_deliveries
      WHERE event_key = ?1 AND channel_id = ?2
    `,
  )
    .bind(eventKey, id)
    .first<NotificationDeliveryRow>();

  return c.json({
    event_key: eventKey,
    delivery: delivery
      ? {
          status: delivery.status,
          http_status: delivery.http_status,
          error: delivery.error,
          created_at: delivery.created_at,
        }
      : null,
  });
});

adminRoutes.get('/notification-deliveries', async (c) => {
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .default(50)
    .parse(c.req.query('limit'));
  const status = z
    .enum(['all', 'success', 'failed'])
    .optional()
    .default('all')
    .parse(c.req.query('status'));

  const filters = ['1 = 1'];
  const bindings: unknown[] = [];
  if (status !== 'all') {
    bindings.push(status);
    filters.push(`d.status = ?${bindings.length}`);
  }
  bindings.push(limit);

  const { results } = await c.env.DB.prepare(
    `
      SELECT d.id, d.event_key, d.event_type, d.channel_id, c.name AS channel_name,
             d.status, d.http_status, d.error, d.attempts, d.next_attempt_at, d.created_at,
             CASE WHEN d.payload_json IS NULL THEN 0 ELSE 1 END AS can_retry
      FROM notification_deliveries d
      LEFT JOIN notification_channels c ON c.id = d.channel_id
      WHERE ${filters.join(' AND ')}
      ORDER BY d.id DESC
      LIMIT ?${bindings.length}
    `,
  )
    .bind(...bindings)
    .all<{
      id: number;
      event_key: string;
      event_type: string | null;
      channel_id: number;
      channel_name: string | null;
      status: 'success' | 'failed';
      http_status: number | null;
      error: string | null;
      attempts: number;
      next_attempt_at: number | null;
      created_at: number;
      can_retry: number;
    }>();

  return c.json({
    deliveries: (results ?? []).map((row) => ({
      id: row.id,
      event_key: row.event_key,
      event_type: row.event_type,
      channel_id: row.channel_id,
      channel_name: row.channel_name,
      status: row.status,
      http_status: row.http_status,
      error: row.error,
      attempts: row.attempts,
      next_attempt_at: row.next_attempt_at,
      created_at: row.created_at,
      can_retry: row.status === 'failed' && row.can_retry === 1,
    })),
  });
});

adminRoutes.post('/notification-deliveries/:id/retry', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const row = await c.env.DB.prepare(
    `
      SELECT d.id, d.event_key, d.event_type, d.payload_json, d.status, d.channel_id,
             ch.name AS channel_name, ch.config_json, ch.is_active, ch.type
      FROM notification_deliveries d
      LEFT JOIN notification_channels ch ON ch.id = d.channel_id
      WHERE d.id = ?1
    `,
  )
    .bind(id)
    .first<{
      id: number;
      event_key: string;
      event_type: string | null;
      payload_json: string | null;
      status: string;
      channel_id: number;
      channel_name: string | null;
      config_json: string | null;
      is_active: number | null;
      type: string | null;
    }>();

  if (!row) {
    throw new AppError(404, 'NOT_FOUND', 'Delivery not found');
  }
  if (row.status === 'success') {
    throw new AppError(409, 'CONFLICT', 'Delivery already succeeded');
  }
  if (!row.payload_json || !row.event_type) {
    throw new AppError(409, 'CONFLICT', 'Delivery payload is not available for retry');
  }
  if (!row.config_json || row.is_active !== 1 || row.type !== 'webhook') {
    throw new AppError(409, 'CONFLICT', 'Notification channel is not active');
  }

  const channel = {
    id: row.channel_id,
    name: row.channel_name ?? `#${row.channel_id}`,
    config: parseDbJson(webhookChannelConfigSchema, row.config_json, { field: 'config_json' }),
  };

  let payload: unknown;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    throw new AppError(409, 'CONFLICT', 'Delivery payload is not valid JSON');
  }

  await dispatchWebhookToChannel({
    db: c.env.DB,
    env: c.env as unknown as Record<string, unknown>,
    channel,
    eventType: row.event_type,
    eventKey: row.event_key,
    payload,
    retryFailed: true,
    forceRetry: true,
  });

  const delivery = await c.env.DB.prepare(
    `
      SELECT id, status, http_status, error, attempts, next_attempt_at, created_at
      FROM notification_deliveries
      WHERE id = ?1
    `,
  )
    .bind(id)
    .first<{
      id: number;
      status: string;
      http_status: number | null;
      error: string | null;
      attempts: number;
      next_attempt_at: number | null;
      created_at: number;
    }>();

  return c.json({ delivery });
});

adminRoutes.get('/events', async (c) => {
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .default(50)
    .parse(c.req.query('limit'));
  const cursor = z.coerce.number().int().positive().optional().parse(c.req.query('cursor'));
  const monitorId = z.coerce.number().int().positive().optional().parse(c.req.query('monitor_id'));
  const status = z
    .enum(['all', 'open', 'resolved'])
    .optional()
    .default('all')
    .parse(c.req.query('status'));
  const q = z
    .string()
    .trim()
    .max(120)
    .optional()
    .parse(c.req.query('q') || undefined);

  const filters: string[] = [];
  const bindings: unknown[] = [];
  if (monitorId !== undefined) {
    bindings.push(monitorId);
    filters.push(`o.monitor_id = ?${bindings.length}`);
  }
  if (status === 'open') filters.push('o.ended_at IS NULL');
  if (status === 'resolved') filters.push('o.ended_at IS NOT NULL');
  if (q) {
    bindings.push(`%${q}%`);
    const p = `?${bindings.length}`;
    filters.push(
      `(m.name LIKE ${p} OR m.target LIKE ${p} OR o.initial_error LIKE ${p} OR o.last_error LIKE ${p})`,
    );
  }
  if (cursor !== undefined) {
    bindings.push(cursor);
    filters.push(`o.id < ?${bindings.length}`);
  }
  const where = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
  bindings.push(limit + 1);

  const { results } = await c.env.DB.prepare(
    `
      SELECT
        o.id, o.monitor_id, o.started_at, o.ended_at, o.initial_error, o.last_error,
        m.name AS monitor_name, m.type AS monitor_type, m.target AS monitor_target
      FROM outages o
      INNER JOIN monitors m ON m.id = o.monitor_id
      ${where}
      ORDER BY o.id DESC
      LIMIT ?${bindings.length}
    `,
  )
    .bind(...bindings)
    .all<{
      id: number;
      monitor_id: number;
      started_at: number;
      ended_at: number | null;
      initial_error: string | null;
      last_error: string | null;
      monitor_name: string;
      monitor_type: string;
      monitor_target: string;
    }>();

  const rows = results ?? [];
  const page = rows.slice(0, limit);

  return c.json({
    events: page.map((row) => ({
      id: row.id,
      monitor_id: row.monitor_id,
      monitor_name: row.monitor_name,
      monitor_type: row.monitor_type,
      monitor_target: row.monitor_target,
      started_at: row.started_at,
      ended_at: row.ended_at,
      initial_error: row.initial_error,
      last_error: row.last_error,
    })),
    next_cursor: rows.length > limit ? (page[page.length - 1]?.id ?? null) : null,
  });
});

/** Reads a JSON column written by the scheduler; malformed values degrade to null. */
function parseJsonColumn<T>(value: string | null): T | null {
  if (!value) return null;
  try {
    return JSON.parse(value) as T;
  } catch {
    return null;
  }
}

adminRoutes.get('/events/:id', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const event = await c.env.DB.prepare(
    `
      SELECT
        o.id, o.monitor_id, o.started_at, o.ended_at, o.acknowledged_at,
        o.initial_error, o.last_error, o.ai_summary,
        o.title,
        m.name AS monitor_name, m.type AS monitor_type, m.target AS monitor_target
      FROM outages o
      INNER JOIN monitors m ON m.id = o.monitor_id
      WHERE o.id = ?1
    `,
  )
    .bind(id)
    .first<{
      id: number;
      monitor_id: number;
      started_at: number;
      ended_at: number | null;
      acknowledged_at: number | null;
      initial_error: string | null;
      last_error: string | null;
      monitor_name: string;
      monitor_type: string;
      monitor_target: string;
      ai_summary: string | null;
      title: string | null;
    }>();

  if (!event) {
    throw new AppError(404, 'NOT_FOUND', 'Event not found');
  }

  const windowEnd = event.ended_at ?? Math.floor(Date.now() / 1000);
  const screenshot = await c.env.DB.prepare(
    `
      SELECT content_type, width, height, captured_at, bytes IS NOT NULL AS has_image
      FROM outage_screenshots
      WHERE outage_id = ?1
    `,
  )
    .bind(id)
    .first<{
      content_type: string;
      width: number | null;
      height: number | null;
      captured_at: number;
      has_image: number;
    }>();

  const metadata = await c.env.DB.prepare(
    `
      SELECT id, key, value, created_at
      FROM outage_metadata
      WHERE outage_id = ?1
      ORDER BY id ASC
      LIMIT 100
    `,
  )
    .bind(id)
    .all<{ id: number; key: string; value: string; created_at: number }>();

  const updates = await c.env.DB.prepare(
    `
      SELECT id, body, created_at,
        (SELECT json_group_array(json_object('name', json_extract(value, '$.name')))
         FROM json_each(outage_updates.attachments)) AS attachments
      FROM outage_updates
      WHERE outage_id = ?1
      ORDER BY created_at ASC, id ASC
      LIMIT 200
    `,
  )
    .bind(id)
    .all<{ id: number; body: string; created_at: number; attachments: string }>();

  const { results } = await c.env.DB.prepare(
    `
      SELECT
        checked_at, status, latency_ms, http_status, error, location,
        effective_url, redirect_count, response_headers, timings, resolved_ips
      FROM check_results
      WHERE monitor_id = ?1 AND checked_at >= ?2 AND checked_at <= ?3
      ORDER BY checked_at ASC
      LIMIT 200
    `,
  )
    .bind(event.monitor_id, event.started_at, windowEnd)
    .all<{
      checked_at: number;
      status: string;
      latency_ms: number | null;
      http_status: number | null;
      error: string | null;
      location: string | null;
      effective_url: string | null;
      redirect_count: number | null;
      response_headers: string | null;
      timings: string | null;
      resolved_ips: string | null;
    }>();

  return c.json({
    event: {
      id: event.id,
      monitor_id: event.monitor_id,
      monitor_name: event.monitor_name,
      monitor_type: event.monitor_type,
      monitor_target: event.monitor_target,
      started_at: event.started_at,
      ended_at: event.ended_at,
      acknowledged_at: event.acknowledged_at,
      initial_error: event.initial_error,
      last_error: event.last_error,
      ai_summary: event.ai_summary,
      title: event.title,
    },
    screenshot: screenshot
      ? {
          content_type: screenshot.content_type,
          width: screenshot.width,
          height: screenshot.height,
          captured_at: screenshot.captured_at,
          has_image: screenshot.has_image === 1,
        }
      : null,
    metadata: (metadata.results ?? []).map((row) => ({
      id: row.id,
      key: row.key,
      value: row.value,
      created_at: row.created_at,
    })),
    updates: (updates.results ?? []).map((row) => ({
      id: row.id,
      body: row.body,
      created_at: row.created_at,
      attachments: attachmentNamesSchema.parse(parseJsonColumn(row.attachments)),
    })),
    checks: (results ?? []).map((row) => ({
      checked_at: row.checked_at,
      status: row.status,
      latency_ms: row.latency_ms,
      http_status: row.http_status,
      error: row.error,
      location: row.location,
      effective_url: row.effective_url,
      redirect_count: row.redirect_count,
      response_headers: parseJsonColumn(row.response_headers),
      timings: parseJsonColumn(row.timings),
      resolved_ips: parseJsonColumn(row.resolved_ips),
    })),
  });
});

const eventUpdateSchema = z.object({
  body: z.string().trim().min(1).max(4000),
  attachments: updateAttachmentsSchema.default([]),
});

adminRoutes.post('/events/:id/updates', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));
  const payload = eventUpdateSchema.parse(await c.req.json());

  const event = await c.env.DB.prepare('SELECT id FROM outages WHERE id = ?1').bind(id).first();
  if (!event) {
    throw new AppError(404, 'NOT_FOUND', 'Event not found');
  }

  const createdAt = Math.floor(Date.now() / 1000);
  const inserted = await c.env.DB.prepare(
    'INSERT INTO outage_updates (outage_id, body, created_at, attachments) VALUES (?1, ?2, ?3, ?4) RETURNING id',
  )
    .bind(id, payload.body, createdAt, JSON.stringify(payload.attachments))
    .first<{ id: number }>();

  return c.json({
    update: {
      id: inserted?.id ?? 0,
      body: payload.body,
      created_at: createdAt,
      attachments: payload.attachments.map(({ name }) => ({ name })),
    },
  });
});

/**
 * Acknowledges an automatic event: the operator has seen the outage. While the event is open
 * this also cancels its pending heartbeat escalation.
 */
adminRoutes.post('/events/:id/acknowledge', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));
  const acknowledgedAt = Math.floor(Date.now() / 1000);

  const row = await c.env.DB.prepare(
    `UPDATE outages
     SET acknowledged_at = COALESCE(acknowledged_at, ?2)
     WHERE id = ?1 AND ended_at IS NULL
     RETURNING id, acknowledged_at`,
  )
    .bind(id, acknowledgedAt)
    .first<{ id: number; acknowledged_at: number | null }>();

  if (!row) {
    const event = await c.env.DB.prepare('SELECT id FROM outages WHERE id = ?1')
      .bind(id)
      .first<{ id: number }>();
    if (!event) {
      throw new AppError(404, 'NOT_FOUND', 'Event not found');
    }
    throw new AppError(409, 'CONFLICT', 'Resolved events cannot be acknowledged');
  }

  return c.json({ event: { id: row.id, acknowledged_at: row.acknowledged_at } });
});

adminRoutes.get('/events/:id/updates/:updateId/attachments/:index', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));
  const updateId = z.coerce.number().int().positive().parse(c.req.param('updateId'));
  const index = z.coerce.number().int().min(0).max(2).parse(c.req.param('index'));
  const row = await c.env.DB.prepare(
    'SELECT attachments FROM outage_updates WHERE id = ?1 AND outage_id = ?2',
  )
    .bind(updateId, id)
    .first<{ attachments: string }>();
  const attachment = row && updateAttachmentsSchema.parse(parseJsonColumn(row.attachments))[index];
  if (!attachment) throw new AppError(404, 'NOT_FOUND', 'Attachment not found');
  const binary = atob(attachment.data);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return new Response(bytes, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
});

const eventRenameSchema = z.object({
  title: z.string().trim().max(200).nullable(),
});

const eventMetadataSchema = z.object({
  key: z.string().trim().min(1).max(100),
  value: z.string().trim().max(1000),
});

async function requireEvent(c: { env: Env }, id: number): Promise<void> {
  const row = await c.env.DB.prepare('SELECT id FROM outages WHERE id = ?1').bind(id).first();
  if (!row) {
    throw new AppError(404, 'NOT_FOUND', 'Event not found');
  }
}

adminRoutes.patch('/events/:id', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));
  const payload = eventRenameSchema.parse(await c.req.json());
  await requireEvent(c, id);

  const title = payload.title && payload.title.length > 0 ? payload.title : null;
  await c.env.DB.prepare('UPDATE outages SET title = ?1 WHERE id = ?2').bind(title, id).run();

  return c.json({ event: { id, title } });
});

adminRoutes.post('/events/:id/reopen', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));
  await requireEvent(c, id);

  await c.env.DB.prepare('UPDATE outages SET ended_at = NULL WHERE id = ?1').bind(id).run();

  return c.json({ event: { id, ended_at: null } });
});

adminRoutes.delete('/events/:id', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));
  await requireEvent(c, id);

  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM outage_updates WHERE outage_id = ?1').bind(id),
    c.env.DB.prepare('DELETE FROM outage_metadata WHERE outage_id = ?1').bind(id),
    c.env.DB.prepare('DELETE FROM outages WHERE id = ?1').bind(id),
  ]);

  return c.json({ deleted: true });
});

adminRoutes.delete('/events/:id/updates/:updateId', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));
  const updateId = z.coerce.number().int().positive().parse(c.req.param('updateId'));
  await requireEvent(c, id);

  await c.env.DB.prepare('DELETE FROM outage_updates WHERE id = ?1 AND outage_id = ?2')
    .bind(updateId, id)
    .run();

  return c.json({ deleted: true });
});

adminRoutes.post('/events/:id/metadata', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));
  const payload = eventMetadataSchema.parse(await c.req.json());
  await requireEvent(c, id);

  const createdAt = Math.floor(Date.now() / 1000);
  const inserted = await c.env.DB.prepare(
    'INSERT INTO outage_metadata (outage_id, key, value, created_at) VALUES (?1, ?2, ?3, ?4) RETURNING id',
  )
    .bind(id, payload.key, payload.value, createdAt)
    .first<{ id: number }>();

  return c.json({
    metadata: {
      id: inserted?.id ?? 0,
      key: payload.key,
      value: payload.value,
      created_at: createdAt,
    },
  });
});

adminRoutes.delete('/events/:id/metadata/:metadataId', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));
  const metadataId = z.coerce.number().int().positive().parse(c.req.param('metadataId'));
  await requireEvent(c, id);

  await c.env.DB.prepare('DELETE FROM outage_metadata WHERE id = ?1 AND outage_id = ?2')
    .bind(metadataId, id)
    .run();

  return c.json({ deleted: true });
});

adminRoutes.get('/events/:id/screenshot', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));
  await requireEvent(c, id);

  const shot = await loadOutageScreenshot(c.env, id);
  if (!shot?.bytes) {
    return c.json({ screenshot: null, captured_at: shot?.capturedAt ?? null });
  }

  return new Response(shot.bytes as BodyInit, {
    headers: {
      'Content-Type': shot.contentType,
      'Cache-Control': 'private, max-age=60',
      'Content-Length': String(shot.bytes.byteLength),
    },
  });
});

adminRoutes.post('/events/:id/screenshot', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const event = await c.env.DB.prepare(
    `
      SELECT o.id, o.monitor_id, m.target AS monitor_target, m.type AS monitor_type
      FROM outages o
      INNER JOIN monitors m ON m.id = o.monitor_id
      WHERE o.id = ?1
    `,
  )
    .bind(id)
    .first<{ id: number; monitor_id: number; monitor_target: string; monitor_type: string }>();

  if (!event) {
    throw new AppError(404, 'NOT_FOUND', 'Event not found');
  }

  const shot = await captureOutageScreenshot(c.env, {
    outageId: id,
    target: event.monitor_target,
  });

  return c.json({
    screenshot: shot
      ? {
          content_type: shot.contentType,
          width: shot.width,
          height: shot.height,
          captured_at: shot.capturedAt,
        }
      : null,
  });
});

adminRoutes.post('/events/:id/postmortem', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const event = await c.env.DB.prepare(
    `
      SELECT
        o.id, o.monitor_id, o.started_at, o.ended_at, o.initial_error, o.last_error, o.ai_summary,
        o.title,
        m.name AS monitor_name, m.type AS monitor_type, m.target AS monitor_target
      FROM outages o
      INNER JOIN monitors m ON m.id = o.monitor_id
      WHERE o.id = ?1
    `,
  )
    .bind(id)
    .first<{
      id: number;
      monitor_id: number;
      started_at: number;
      ended_at: number | null;
      initial_error: string | null;
      last_error: string | null;
      ai_summary: string | null;
      monitor_name: string;
      monitor_type: string;
      monitor_target: string;
    }>();

  if (!event) {
    throw new AppError(404, 'NOT_FOUND', 'Event not found');
  }

  if (event.ai_summary) {
    return c.json({ ai_summary: event.ai_summary });
  }

  const windowEnd = event.ended_at ?? Math.floor(Date.now() / 1000);
  const { results } = await c.env.DB.prepare(
    `
      SELECT checked_at, status, latency_ms, http_status, error, location
      FROM check_results
      WHERE monitor_id = ?1 AND checked_at >= ?2 AND checked_at <= ?3
      ORDER BY checked_at ASC
      LIMIT 200
    `,
  )
    .bind(event.monitor_id, event.started_at, windowEnd)
    .all<{
      checked_at: number;
      status: string;
      latency_ms: number | null;
      http_status: number | null;
      error: string | null;
      location: string | null;
    }>();

  const summary = await generatePostmortem(
    c.env,
    {
      monitorName: event.monitor_name,
      monitorType: event.monitor_type,
      monitorTarget: event.monitor_target,
      startedAt: event.started_at,
      endedAt: event.ended_at,
      initialError: event.initial_error,
      lastError: event.last_error,
    },
    results ?? [],
  );

  if (!summary) {
    return c.json({ ai_summary: null });
  }

  await c.env.DB.prepare('UPDATE outages SET ai_summary = ?1 WHERE id = ?2')
    .bind(summary, id)
    .run();

  return c.json({ ai_summary: summary });
});

adminRoutes.get('/incidents', async (c) => {
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .default(50)
    .parse(c.req.query('limit'));
  const offset = z.coerce
    .number()
    .int()
    .min(0)
    .max(1_000_000)
    .optional()
    .default(0)
    .parse(c.req.query('offset'));
  const monitorId = z.coerce.number().int().positive().optional().parse(c.req.query('monitor_id'));
  const status = z
    .enum(['investigating', 'identified', 'monitoring', 'resolved'])
    .optional()
    .parse(c.req.query('status'));
  const similarGroupId = z.coerce
    .number()
    .int()
    .positive()
    .optional()
    .parse(c.req.query('similar_group_id'));
  const q = z
    .string()
    .trim()
    .max(120)
    .optional()
    .parse(c.req.query('q') || undefined);
  // Reference column headers sort the list; the default keeps ongoing incidents on top.
  const sort = z
    .enum(['default', 'title', 'started_at', 'length'])
    .optional()
    .default('default')
    .parse(c.req.query('sort'));
  const dir = z.enum(['asc', 'desc']).optional().default('desc').parse(c.req.query('dir'));

  const filters: string[] = [];
  const bindings: unknown[] = [];
  if (monitorId !== undefined) {
    bindings.push(monitorId);
    filters.push(
      `id IN (SELECT incident_id FROM incident_monitors WHERE monitor_id = ?${bindings.length})`,
    );
  }
  if (status !== undefined) {
    bindings.push(status);
    filters.push(`status = ?${bindings.length}`);
  }
  if (similarGroupId !== undefined) {
    bindings.push(similarGroupId);
    filters.push(`similar_group_id = ?${bindings.length}`);
  }
  if (q) {
    bindings.push(`%${q}%`);
    const p = `?${bindings.length}`;
    filters.push(
      `(title LIKE ${p} OR message LIKE ${p} OR id IN (
        SELECT im.incident_id FROM incident_monitors im
        INNER JOIN monitors m ON m.id = im.monitor_id
        WHERE m.name LIKE ${p}
      ))`,
    );
  }
  const where = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
  const groupSimilar =
    z.enum(['0', '1']).optional().default('0').parse(c.req.query('group_similar')) === '1';
  const totalCountSql = groupSimilar
    ? `SELECT COUNT(DISTINCT COALESCE(similar_group_id, id)) AS total_count FROM incidents ${where}`
    : `SELECT COUNT(*) AS total_count FROM incidents ${where}`;
  const countRow = await c.env.DB.prepare(totalCountSql)
    .bind(...bindings)
    .first<{ total_count: number }>();

  const direction = dir === 'asc' ? 'ASC' : 'DESC';
  const orderBy =
    sort === 'title'
      ? `title COLLATE NOCASE ${direction}, id DESC`
      : sort === 'started_at'
        ? `started_at ${direction}, id DESC`
        : sort === 'length'
          ? `(COALESCE(resolved_at, CAST(strftime('%s','now') AS INTEGER)) - started_at) ${direction}, id DESC`
          : `CASE WHEN status != 'resolved' THEN 0 ELSE 1 END, started_at DESC, id DESC`;

  let incidentsList: IncidentRow[];
  if (groupSimilar) {
    const groupOrderBy =
      sort === 'title'
        ? `MIN(title COLLATE NOCASE) ${direction}, MAX(id) DESC`
        : sort === 'started_at'
          ? `MAX(started_at) ${direction}, MAX(id) DESC`
          : sort === 'length'
            ? `MAX(COALESCE(resolved_at, CAST(strftime('%s','now') AS INTEGER)) - started_at) ${direction}, MAX(id) DESC`
            : `MIN(CASE WHEN status != 'resolved' THEN 0 ELSE 1 END), MAX(started_at) DESC, MAX(id) DESC`;
    const { results: groupRows } = await c.env.DB.prepare(
      `SELECT COALESCE(similar_group_id, id) AS group_id
       FROM incidents ${where}
       GROUP BY COALESCE(similar_group_id, id)
       ORDER BY ${groupOrderBy}
       LIMIT ?${bindings.length + 1} OFFSET ?${bindings.length + 2}`,
    )
      .bind(...bindings, limit, offset)
      .all<{ group_id: number }>();
    const groupIds = (groupRows ?? []).map((row) => row.group_id);
    if (groupIds.length === 0) {
      incidentsList = [];
    } else {
      const placeholders = buildNumberedPlaceholders(groupIds.length);
      const { results: allMembers } = await c.env.DB.prepare(
        `SELECT id, title, status, impact, message, started_at, resolved_at,
                acknowledged_at, similar_group_id
         FROM incidents
         WHERE COALESCE(similar_group_id, id) IN (${placeholders})
         ORDER BY started_at DESC, id DESC`,
      )
        .bind(...groupIds)
        .all<IncidentRow>();
      const byGroup = new Map<number, IncidentRow[]>();
      for (const incident of allMembers ?? []) {
        const key = incident.similar_group_id ?? incident.id;
        const rows = byGroup.get(key);
        if (rows) rows.push(incident);
        else byGroup.set(key, [incident]);
      }
      incidentsList = groupIds.flatMap((id) => byGroup.get(id) ?? []);
    }
  } else {
    const { results: incidentRows } = await c.env.DB.prepare(
      `SELECT id, title, status, impact, message, started_at, resolved_at,
              acknowledged_at, similar_group_id
       FROM incidents ${where}
       ORDER BY ${orderBy}
       LIMIT ?${bindings.length + 1} OFFSET ?${bindings.length + 2}`,
    )
      .bind(...bindings, limit + 1, offset)
      .all<IncidentRow>();
    incidentsList = (incidentRows ?? []).slice(0, limit);
  }
  const monitorIdsByIncidentId = await listIncidentMonitorIdsByIncidentId(
    c.env.DB,
    incidentsList.map((r) => r.id),
  );
  const updatesByIncidentId = await listIncidentUpdatesByIncidentId(
    c.env.DB,
    incidentsList.map((r) => r.id),
  );

  return c.json({
    incidents: incidentsList.map((r) =>
      incidentRowToApi(
        r,
        updatesByIncidentId.get(r.id) ?? [],
        monitorIdsByIncidentId.get(r.id) ?? [],
      ),
    ),
    next_offset: offset + limit < Number(countRow?.total_count ?? 0) ? offset + limit : null,
    total_count: Number(countRow?.total_count ?? 0),
  });
});

adminRoutes.get('/incidents/:id', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));
  const row = await c.env.DB.prepare(
    `
      SELECT id, title, status, impact, message, started_at, resolved_at,
             acknowledged_at, similar_group_id
      FROM incidents
      WHERE id = ?1
    `,
  )
    .bind(id)
    .first<IncidentRow>();

  if (!row) {
    throw new AppError(404, 'NOT_FOUND', 'Incident not found');
  }

  const monitorIdsByIncidentId = await listIncidentMonitorIdsByIncidentId(c.env.DB, [id]);
  const updatesByIncidentId = await listIncidentUpdatesByIncidentId(c.env.DB, [id]);
  const relatedMonitors = await getDb(c.env)
    .select({ id: monitors.id, name: monitors.name })
    .from(incidentMonitors)
    .innerJoin(monitors, eq(monitors.id, incidentMonitors.monitorId))
    .where(eq(incidentMonitors.incidentId, id))
    .orderBy(asc(incidentMonitors.monitorId))
    .all();

  return c.json({
    incident: incidentRowToApi(
      row,
      updatesByIncidentId.get(id) ?? [],
      monitorIdsByIncidentId.get(id) ?? [],
    ),
    monitors: relatedMonitors,
  });
});

async function ensureIncidentIdsExist(db: D1Database, incidentIds: number[]): Promise<void> {
  const found = new Set<number>();
  for (const ids of chunkPositiveIntegerIds(incidentIds, 90)) {
    const placeholders = buildNumberedPlaceholders(ids.length);
    const { results } = await db
      .prepare(`SELECT id FROM incidents WHERE id IN (${placeholders})`)
      .bind(...ids)
      .all<{ id: number }>();
    for (const row of results ?? []) found.add(row.id);
  }
  if (found.size !== incidentIds.length) {
    throw new AppError(404, 'NOT_FOUND', 'One or more incidents were not found');
  }
}

adminRoutes.post('/incidents/acknowledge', async (c) => {
  const rawBody = await c.req.json().catch(() => {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
  });
  const input = incidentSelectionInputSchema.parse(rawBody);
  const incidentIds = normalizeIdList(input.incident_ids);
  await ensureIncidentIdsExist(c.env.DB, incidentIds);

  const acknowledgedAt = Math.floor(Date.now() / 1000);
  await c.env.DB.batch(
    chunkPositiveIntegerIds(incidentIds, 90).map((ids) => {
      const placeholders = buildNumberedPlaceholders(ids.length, 2);
      return c.env.DB.prepare(
        `UPDATE incidents
           SET acknowledged_at = COALESCE(acknowledged_at, ?1)
           WHERE id IN (${placeholders}) AND resolved_at IS NULL`,
      ).bind(acknowledgedAt, ...ids);
    }),
  );

  return c.json({ acknowledged_at: acknowledgedAt, incident_ids: incidentIds });
});

adminRoutes.post('/incidents/group-similar', async (c) => {
  const rawBody = await c.req.json().catch(() => {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
  });
  const input = groupSimilarIncidentsInputSchema.parse(rawBody);
  const incidentIds = normalizeIdList(input.incident_ids);
  if (incidentIds.length < 2) {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Select at least two distinct incidents');
  }
  await ensureIncidentIdsExist(c.env.DB, incidentIds);

  const roots = new Set<number>();
  for (const ids of chunkPositiveIntegerIds(incidentIds, 90)) {
    const placeholders = buildNumberedPlaceholders(ids.length);
    const { results } = await c.env.DB.prepare(
      `SELECT id, similar_group_id FROM incidents WHERE id IN (${placeholders})`,
    )
      .bind(...ids)
      .all<{ id: number; similar_group_id: number | null }>();
    for (const row of results ?? []) roots.add(row.similar_group_id ?? row.id);
  }

  const similarGroupId = Math.min(...roots);
  const groupedIds = new Set(incidentIds);
  for (const ids of chunkPositiveIntegerIds([...roots], 40)) {
    const selectedPlaceholders = buildNumberedPlaceholders(ids.length);
    const groupPlaceholders = buildNumberedPlaceholders(ids.length, ids.length + 1);
    const { results } = await c.env.DB.prepare(
      `SELECT id FROM incidents
         WHERE id IN (${selectedPlaceholders}) OR similar_group_id IN (${groupPlaceholders})`,
    )
      .bind(...ids, ...ids)
      .all<{ id: number }>();
    for (const row of results ?? []) groupedIds.add(row.id);
  }

  const orderedIncidentIds = [...groupedIds].sort((a, b) => a - b);
  await c.env.DB.batch(
    chunkPositiveIntegerIds(orderedIncidentIds, 90).map((ids) => {
      const placeholders = buildNumberedPlaceholders(ids.length, 2);
      return c.env.DB.prepare(
        `UPDATE incidents SET similar_group_id = ?1 WHERE id IN (${placeholders})`,
      ).bind(similarGroupId, ...ids);
    }),
  );

  return c.json({ similar_group_id: similarGroupId, incident_ids: orderedIncidentIds });
});

adminRoutes.post('/incidents/:id/ungroup', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));
  const incident = await c.env.DB.prepare(
    'SELECT id, similar_group_id FROM incidents WHERE id = ?1',
  )
    .bind(id)
    .first<{ id: number; similar_group_id: number | null }>();
  if (!incident) throw new AppError(404, 'NOT_FOUND', 'Incident not found');

  const groupId = incident.similar_group_id ?? incident.id;
  const { results } = await c.env.DB.prepare(
    'SELECT id FROM incidents WHERE id = ?1 OR similar_group_id = ?1 ORDER BY id',
  )
    .bind(groupId)
    .all<{ id: number }>();
  const incidentIds = (results ?? []).map((row) => row.id);

  await c.env.DB.prepare(
    'UPDATE incidents SET similar_group_id = NULL WHERE id = ?1 OR similar_group_id = ?1',
  )
    .bind(groupId)
    .run();

  return c.json({ incident_ids: incidentIds });
});

adminRoutes.delete('/incidents/similar-groups/:id', async (c) => {
  const groupId = z.coerce.number().int().positive().parse(c.req.param('id'));
  const { results } = await c.env.DB.prepare(
    'SELECT id FROM incidents WHERE id = ?1 OR similar_group_id = ?1 ORDER BY id',
  )
    .bind(groupId)
    .all<{ id: number }>();
  const incidentIds = (results ?? []).map((row) => row.id);
  if (incidentIds.length < 2) {
    throw new AppError(404, 'NOT_FOUND', 'Similar incident group not found');
  }

  for (const ids of chunkPositiveIntegerIds(incidentIds, 80)) {
    const placeholders = buildNumberedPlaceholders(ids.length);
    await c.env.DB.batch([
      c.env.DB.prepare(`DELETE FROM incident_updates WHERE incident_id IN (${placeholders})`).bind(
        ...ids,
      ),
      c.env.DB.prepare(`DELETE FROM incident_monitors WHERE incident_id IN (${placeholders})`).bind(
        ...ids,
      ),
      c.env.DB.prepare(`DELETE FROM incidents WHERE id IN (${placeholders})`).bind(...ids),
    ]);
  }

  await bumpHomepageIncidentGuardVersion(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);
  return c.json({ deleted: true, incident_ids: incidentIds });
});

adminRoutes.post('/incidents', async (c) => {
  const rawBody = await c.req.json().catch(() => {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
  });
  const input = createIncidentInputSchema.parse(rawBody);

  const now = Math.floor(Date.now() / 1000);
  const startedAt = input.started_at ?? now;
  if (startedAt > now) {
    throw new AppError(400, 'INVALID_ARGUMENT', '`started_at` cannot be in the future');
  }

  const monitorIds = normalizeIdList(input.monitor_ids);
  await ensureMonitorsExist(c.env.DB, monitorIds);

  const row = await c.env.DB.prepare(
    `
      INSERT INTO incidents (title, status, impact, message, started_at, resolved_at)
      VALUES (?1, ?2, ?3, ?4, ?5, NULL)
      RETURNING id, title, status, impact, message, started_at, resolved_at,
                acknowledged_at, similar_group_id
    `,
  )
    .bind(input.title, input.status, input.impact, input.message ?? null, startedAt)
    .first<IncidentRow>();

  if (!row) {
    throw new AppError(500, 'INTERNAL', 'Failed to create incident');
  }

  const linkStatements = monitorIds.map((monitorId) =>
    c.env.DB.prepare(
      `
        INSERT INTO incident_monitors (incident_id, monitor_id, created_at)
        VALUES (?1, ?2, ?3)
      `,
    ).bind(row.id, monitorId, now),
  );
  if (linkStatements.length > 0) {
    await c.env.DB.batch(linkStatements);
  }

  c.executionCtx.waitUntil(
    (async () => {
      const channels = await listActiveWebhookChannels(c.env.DB);
      if (channels.length === 0) return;

      const eventKey = `incident:${row.id}:created:${startedAt}`;
      const payload = {
        event: 'incident.created',
        event_id: eventKey,
        timestamp: now,
        incident: incidentRowToApi(row, [], monitorIds),
      };

      await dispatchWebhookToChannels({
        db: c.env.DB,
        env: c.env as unknown as Record<string, unknown>,
        channels,
        eventType: payload.event,
        eventKey,
        payload,
      });
    })().catch((err) => {
      console.error('notify: failed to dispatch incident.created', err);
    }),
  );

  await bumpHomepageIncidentGuardVersion(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  return c.json({ incident: incidentRowToApi(row, [], monitorIds) }, 201);
});

adminRoutes.post('/incidents/:id/updates', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const rawBody = await c.req.json().catch(() => {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
  });
  const input = createIncidentUpdateInputSchema.parse(rawBody);

  const existing = await c.env.DB.prepare(
    `
      SELECT id, title, status, impact, message, started_at, resolved_at,
             acknowledged_at, similar_group_id
      FROM incidents
      WHERE id = ?1
    `,
  )
    .bind(id)
    .first<IncidentRow>();

  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Incident not found');
  }
  if (existing.status === 'resolved') {
    throw new AppError(409, 'CONFLICT', 'Incident already resolved');
  }

  const now = Math.floor(Date.now() / 1000);
  const monitorIdsByIncidentId = await listIncidentMonitorIdsByIncidentId(c.env.DB, [id]);
  const monitorIds = monitorIdsByIncidentId.get(id) ?? [];

  const updateRow = await c.env.DB.prepare(
    `
      INSERT INTO incident_updates (incident_id, status, message, created_at, attachments)
      VALUES (?1, ?2, ?3, ?4, ?5)
      RETURNING id, incident_id, status, message, created_at, attachments
    `,
  )
    .bind(id, input.status ?? null, input.message, now, JSON.stringify(input.attachments))
    .first<IncidentUpdateRow>();

  if (!updateRow) {
    throw new AppError(500, 'INTERNAL', 'Failed to create incident update');
  }

  if (input.status) {
    await c.env.DB.prepare(
      `
        UPDATE incidents
        SET status = ?1
        WHERE id = ?2
      `,
    )
      .bind(input.status, id)
      .run();
  }

  const incidentRow = await c.env.DB.prepare(
    `
      SELECT id, title, status, impact, message, started_at, resolved_at,
             acknowledged_at, similar_group_id
      FROM incidents
      WHERE id = ?1
    `,
  )
    .bind(id)
    .first<IncidentRow>();

  if (!incidentRow) {
    throw new AppError(500, 'INTERNAL', 'Incident missing after update');
  }

  c.executionCtx.waitUntil(
    (async () => {
      const channels = await listActiveWebhookChannels(c.env.DB);
      if (channels.length === 0) return;

      const eventKey = `incident:${id}:update:${updateRow.id}`;
      const payload = {
        event: 'incident.updated',
        event_id: eventKey,
        timestamp: now,
        incident: incidentRowToApi(incidentRow, [], monitorIds),
        update: incidentUpdateRowToApi(updateRow),
      };

      await dispatchWebhookToChannels({
        db: c.env.DB,
        env: c.env as unknown as Record<string, unknown>,
        channels,
        eventType: payload.event,
        eventKey,
        payload,
      });
    })().catch((err) => {
      console.error('notify: failed to dispatch incident.updated', err);
    }),
  );

  await bumpHomepageIncidentGuardVersion(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  return c.json({
    incident: incidentRowToApi(incidentRow, [], monitorIds),
    update: incidentUpdateRowToApi(updateRow),
  });
});

adminRoutes.get('/incidents/:id/updates/:updateId/attachments/:index', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));
  const updateId = z.coerce.number().int().positive().parse(c.req.param('updateId'));
  const index = z.coerce.number().int().min(0).max(2).parse(c.req.param('index'));
  const row = await c.env.DB.prepare(
    'SELECT attachments FROM incident_updates WHERE id = ?1 AND incident_id = ?2',
  )
    .bind(updateId, id)
    .first<{ attachments: string }>();
  const attachment = row && updateAttachmentsSchema.parse(parseJsonColumn(row.attachments))[index];
  if (!attachment) throw new AppError(404, 'NOT_FOUND', 'Attachment not found');
  const binary = atob(attachment.data);
  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  return new Response(bytes, {
    headers: {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
});

adminRoutes.patch('/incidents/:id/resolve', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const rawBody = await c.req.json().catch(() => {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
  });
  const input = resolveIncidentInputSchema.parse(rawBody);

  const existing = await c.env.DB.prepare(
    `
      SELECT id, title, status, impact, message, started_at, resolved_at,
             acknowledged_at, similar_group_id
      FROM incidents
      WHERE id = ?1
    `,
  )
    .bind(id)
    .first<IncidentRow>();

  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Incident not found');
  }
  if (existing.status === 'resolved') {
    const monitorIdsByIncidentId = await listIncidentMonitorIdsByIncidentId(c.env.DB, [id]);
    const monitorIds = monitorIdsByIncidentId.get(id) ?? [];

    return c.json({ incident: incidentRowToApi(existing, [], monitorIds) });
  }

  const now = Math.floor(Date.now() / 1000);
  const monitorIdsByIncidentId = await listIncidentMonitorIdsByIncidentId(c.env.DB, [id]);
  const monitorIds = monitorIdsByIncidentId.get(id) ?? [];

  await c.env.DB.prepare(
    `
      UPDATE incidents
      SET status = 'resolved', resolved_at = ?1
      WHERE id = ?2
    `,
  )
    .bind(now, id)
    .run();

  const message = input.message ?? 'Resolved';
  const updateRow = await c.env.DB.prepare(
    `
      INSERT INTO incident_updates (incident_id, status, message, created_at)
      VALUES (?1, 'resolved', ?2, ?3)
      RETURNING id, incident_id, status, message, created_at, attachments
    `,
  )
    .bind(id, message, now)
    .first<IncidentUpdateRow>();

  if (!updateRow) {
    throw new AppError(500, 'INTERNAL', 'Failed to create incident resolution update');
  }

  const incidentRow = await c.env.DB.prepare(
    `
      SELECT id, title, status, impact, message, started_at, resolved_at,
             acknowledged_at, similar_group_id
      FROM incidents
      WHERE id = ?1
    `,
  )
    .bind(id)
    .first<IncidentRow>();

  if (!incidentRow) {
    throw new AppError(500, 'INTERNAL', 'Incident missing after resolve');
  }

  c.executionCtx.waitUntil(
    (async () => {
      const channels = await listActiveWebhookChannels(c.env.DB);
      if (channels.length === 0) return;

      const eventKey = `incident:${id}:resolved:${updateRow.id}`;
      const payload = {
        event: 'incident.resolved',
        event_id: eventKey,
        timestamp: now,
        incident: incidentRowToApi(incidentRow, [], monitorIds),
        update: incidentUpdateRowToApi(updateRow),
      };

      await dispatchWebhookToChannels({
        db: c.env.DB,
        env: c.env as unknown as Record<string, unknown>,
        channels,
        eventType: payload.event,
        eventKey,
        payload,
      });
    })().catch((err) => {
      console.error('notify: failed to dispatch incident.resolved', err);
    }),
  );

  await bumpHomepageIncidentGuardVersion(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  return c.json({
    incident: incidentRowToApi(incidentRow, [], monitorIds),
    update: incidentUpdateRowToApi(updateRow),
  });
});

adminRoutes.delete('/incidents/:id', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const existing = await c.env.DB.prepare(
    `
      SELECT id, title, status, impact, message, started_at, resolved_at,
             acknowledged_at, similar_group_id
      FROM incidents
      WHERE id = ?1
    `,
  )
    .bind(id)
    .first<IncidentRow>();

  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Incident not found');
  }

  await c.env.DB.batch([
    c.env.DB.prepare(
      `
        DELETE FROM incident_updates
        WHERE incident_id = ?1
      `,
    ).bind(id),
    c.env.DB.prepare(
      `
        DELETE FROM incident_monitors
        WHERE incident_id = ?1
      `,
    ).bind(id),
    c.env.DB.prepare(
      `
        DELETE FROM incidents
        WHERE id = ?1
      `,
    ).bind(id),
  ]);

  if (existing.similar_group_id !== null) {
    const { results: remainingMembers } = await c.env.DB.prepare(
      'SELECT id FROM incidents WHERE similar_group_id = ?1',
    )
      .bind(existing.similar_group_id)
      .all<{ id: number }>();
    if ((remainingMembers ?? []).length === 1) {
      await c.env.DB.prepare(
        'UPDATE incidents SET similar_group_id = NULL WHERE similar_group_id = ?1',
      )
        .bind(existing.similar_group_id)
        .run();
    }
  }

  await bumpHomepageIncidentGuardVersion(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  return c.json({ deleted: true });
});

adminRoutes.get('/maintenance-windows', async (c) => {
  const limit = z.coerce
    .number()
    .int()
    .min(1)
    .max(200)
    .optional()
    .default(50)
    .parse(c.req.query('limit'));

  const { results } = await c.env.DB.prepare(
    `
      SELECT id, title, message, starts_at, ends_at, created_at
      FROM maintenance_windows
      ORDER BY starts_at DESC, id DESC
      LIMIT ?1
    `,
  )
    .bind(limit)
    .all<MaintenanceWindowRow>();

  const windows = results ?? [];
  const monitorIdsByWindowId = await listMaintenanceWindowMonitorIdsByWindowId(
    c.env.DB,
    windows.map((w) => w.id),
  );

  return c.json({
    maintenance_windows: windows.map((w) =>
      maintenanceWindowRowToApi(w, monitorIdsByWindowId.get(w.id) ?? []),
    ),
  });
});

adminRoutes.post('/maintenance-windows', async (c) => {
  const rawBody = await c.req.json().catch(() => {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
  });
  const input = createMaintenanceWindowInputSchema.parse(rawBody);

  const now = Math.floor(Date.now() / 1000);
  const monitorIds = normalizeIdList(input.monitor_ids);
  await ensureMonitorsExist(c.env.DB, monitorIds);

  const row = await c.env.DB.prepare(
    `
      INSERT INTO maintenance_windows (title, message, starts_at, ends_at, created_at)
      VALUES (?1, ?2, ?3, ?4, ?5)
      RETURNING id, title, message, starts_at, ends_at, created_at
    `,
  )
    .bind(input.title, input.message ?? null, input.starts_at, input.ends_at, now)
    .first<MaintenanceWindowRow>();

  if (!row) {
    throw new AppError(500, 'INTERNAL', 'Failed to create maintenance window');
  }

  const linkStatements = monitorIds.map((monitorId) =>
    c.env.DB.prepare(
      `
        INSERT INTO maintenance_window_monitors (maintenance_window_id, monitor_id, created_at)
        VALUES (?1, ?2, ?3)
      `,
    ).bind(row.id, monitorId, now),
  );
  if (linkStatements.length > 0) {
    await c.env.DB.batch(linkStatements);
  }

  await bumpHomepageMaintenanceGuardVersion(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  return c.json({ maintenance_window: maintenanceWindowRowToApi(row, monitorIds) }, 201);
});

adminRoutes.patch('/maintenance-windows/:id', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const rawBody = await c.req.json().catch(() => {
    throw new AppError(400, 'INVALID_ARGUMENT', 'Invalid JSON body');
  });
  const input = patchMaintenanceWindowInputSchema.parse(rawBody);

  const existing = await c.env.DB.prepare(
    `
      SELECT id, title, message, starts_at, ends_at, created_at
      FROM maintenance_windows
      WHERE id = ?1
    `,
  )
    .bind(id)
    .first<MaintenanceWindowRow>();

  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Maintenance window not found');
  }

  const nextStartsAt = input.starts_at ?? existing.starts_at;
  const nextEndsAt = input.ends_at ?? existing.ends_at;
  if (nextStartsAt >= nextEndsAt) {
    throw new AppError(400, 'INVALID_ARGUMENT', '`starts_at` must be less than `ends_at`');
  }

  const updated = await c.env.DB.prepare(
    `
      UPDATE maintenance_windows
      SET title = ?1, message = ?2, starts_at = ?3, ends_at = ?4
      WHERE id = ?5
      RETURNING id, title, message, starts_at, ends_at, created_at
    `,
  )
    .bind(
      input.title ?? existing.title,
      input.message !== undefined ? input.message : existing.message,
      nextStartsAt,
      nextEndsAt,
      id,
    )
    .first<MaintenanceWindowRow>();

  if (!updated) {
    throw new AppError(500, 'INTERNAL', 'Failed to update maintenance window');
  }

  if (input.monitor_ids !== undefined) {
    const monitorIds = normalizeIdList(input.monitor_ids);
    await ensureMonitorsExist(c.env.DB, monitorIds);

    const statements: D1PreparedStatement[] = [];
    statements.push(
      c.env.DB.prepare(
        `
          DELETE FROM maintenance_window_monitors
          WHERE maintenance_window_id = ?1
        `,
      ).bind(id),
    );
    for (const monitorId of monitorIds) {
      statements.push(
        c.env.DB.prepare(
          `
            INSERT INTO maintenance_window_monitors (maintenance_window_id, monitor_id, created_at)
            VALUES (?1, ?2, ?3)
          `,
        ).bind(id, monitorId, Math.floor(Date.now() / 1000)),
      );
    }

    await c.env.DB.batch(statements);
  }

  const monitorIdsByWindowId = await listMaintenanceWindowMonitorIdsByWindowId(c.env.DB, [id]);
  const monitorIds = monitorIdsByWindowId.get(id) ?? [];
  await bumpHomepageMaintenanceGuardVersion(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  return c.json({ maintenance_window: maintenanceWindowRowToApi(updated, monitorIds) });
});

adminRoutes.delete('/maintenance-windows/:id', async (c) => {
  const id = z.coerce.number().int().positive().parse(c.req.param('id'));

  const existing = await c.env.DB.prepare(
    `
      SELECT id
      FROM maintenance_windows
      WHERE id = ?1
    `,
  )
    .bind(id)
    .first<{ id: number }>();

  if (!existing) {
    throw new AppError(404, 'NOT_FOUND', 'Maintenance window not found');
  }

  await c.env.DB.batch([
    c.env.DB.prepare(
      `
        DELETE FROM maintenance_window_monitors
        WHERE maintenance_window_id = ?1
      `,
    ).bind(id),
    c.env.DB.prepare(
      `
        DELETE FROM maintenance_windows
        WHERE id = ?1
      `,
    ).bind(id),
  ]);

  await bumpHomepageMaintenanceGuardVersion(c.env.DB);
  queuePublicHomepageSnapshotRefresh(c);

  return c.json({ deleted: true });
});
