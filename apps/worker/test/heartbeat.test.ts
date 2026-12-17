import { readdirSync, readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/monitor/http', () => ({ runHttpCheck: vi.fn() }));
vi.mock('../src/monitor/tcp', () => ({ runTcpCheck: vi.fn() }));
vi.mock('../src/monitor/dns-guard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/monitor/dns-guard')>()),
  assertPublicDnsHostname: vi.fn(async () => undefined),
}));
vi.mock('../src/snapshots', () => ({
  refreshPublicHomepageSnapshotIfNeeded: vi.fn().mockResolvedValue(false),
}));

import { runHttpCheck } from '../src/monitor/http';
import { runTcpCheck } from '../src/monitor/tcp';
import { heartbeatDeadlineAt, heartbeatGraceSeconds } from '../src/monitor/heartbeat';
import { runExclusivePersistedMonitorBatch } from '../src/scheduler/scheduled';
import {
  processHeartbeatEscalations,
  queueMonitorNotification,
  type NotifyContext,
  type WebhookChannelWithMeta,
} from '../src/scheduler/notifications';
import type { CompletedNotificationMonitor } from '../src/scheduler/notifications';
import type { Env } from '../src/env';
import { handleError, handleNotFound } from '../src/middleware/errors';
import { adminRoutes } from '../src/routes/admin';
import { publicRoutes } from '../src/routes/public';
import { DatabaseSync, sqliteD1 } from './helpers/sqlite-d1';

const migrationsDir = new URL('../migrations/', import.meta.url);

function createApp() {
  const database = new DatabaseSync(':memory:');
  for (const file of readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort()) {
    database.exec(readFileSync(new URL(file, migrationsDir), 'utf8'));
  }

  const env = { DB: sqliteD1(database), ADMIN_TOKEN: 'test-admin' } as unknown as Env;
  const pending: Promise<unknown>[] = [];
  const waitUntil = (promise: Promise<unknown>) => {
    pending.push(promise);
  };
  const ctx = { waitUntil } as unknown as ExecutionContext;
  const flushSideEffects = async () => {
    for (let count = 0; count < 10 && pending.length; count++) {
      await Promise.allSettled(pending.splice(0));
    }
  };
  const app = new Hono<{ Bindings: Env }>();
  app.onError(handleError);
  app.notFound(handleNotFound);
  app.route('/api/v1/admin', adminRoutes);
  app.route('/api/v1', publicRoutes);

  const adminRequest = (path: string, method: string, body?: unknown) =>
    app.fetch(
      new Request(`https://status.example.com${path}`, {
        method,
        headers: { Authorization: 'Bearer test-admin', 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
      ctx,
    );

  const publicRequest = (path: string, method = 'GET') =>
    app.fetch(new Request(`https://status.example.com${path}`, { method }), env, ctx);

  return { database, env, ctx, adminRequest, publicRequest, flushSideEffects };
}

type HeartbeatPayload = {
  monitor: {
    id: number;
    type: string;
    heartbeat_token: string | null;
    heartbeat_escalation_delay_sec: number | null;
    heartbeat_critical_alert: boolean;
  };
};

function readState(database: InstanceType<typeof DatabaseSync>, monitorId: number) {
  return database
    .prepare(
      'SELECT status, last_checked_at, consecutive_successes, consecutive_failures FROM monitor_state WHERE monitor_id = ?',
    )
    .get(monitorId) as
    | {
        status: string;
        last_checked_at: number | null;
        consecutive_successes: number;
        consecutive_failures: number;
      }
    | undefined;
}

describe('heartbeat monitors', () => {
  it('creates a monitor with a token and no target', async () => {
    const { adminRequest } = createApp();

    const created = await adminRequest('/api/v1/admin/monitors', 'POST', {
      name: 'Nightly job',
      type: 'heartbeat',
      interval_sec: 3600,
    });
    expect(created.status).toBe(201);

    const body = (await created.json()) as HeartbeatPayload;
    expect(body.monitor.type).toBe('heartbeat');
    expect(body.monitor.heartbeat_token).toMatch(/^[a-f0-9]{32}$/);
    expect(body.monitor).toMatchObject({
      failures_to_down_from_up: null,
      successes_to_up_from_down: null,
      confirmation_period_sec: null,
      recovery_period_sec: null,
      heartbeat_escalation_delay_sec: 180,
      heartbeat_critical_alert: false,
    });
  });

  it('stores the escalation delay and critical-alert preference per heartbeat', async () => {
    const { adminRequest } = createApp();
    const created = await adminRequest('/api/v1/admin/monitors', 'POST', {
      name: 'Critical worker',
      type: 'heartbeat',
      heartbeat_escalation_delay_sec: 300,
      heartbeat_critical_alert: true,
    });
    expect(created.status).toBe(201);
    const { monitor } = (await created.json()) as HeartbeatPayload;
    expect(monitor).toMatchObject({
      heartbeat_escalation_delay_sec: 300,
      heartbeat_critical_alert: true,
    });

    const updated = await adminRequest('/api/v1/admin/monitors/' + monitor.id, 'PATCH', {
      heartbeat_escalation_delay_sec: null,
      heartbeat_critical_alert: false,
    });
    expect(updated.status).toBe(200);
    expect((await updated.json()).monitor).toMatchObject({
      heartbeat_escalation_delay_sec: null,
      heartbeat_critical_alert: false,
    });
  });

  it('rejects heartbeat escalation settings on non-heartbeat monitors', async () => {
    const { adminRequest } = createApp();
    const created = await adminRequest('/api/v1/admin/monitors', 'POST', {
      name: 'HTTP check',
      type: 'http',
      target: 'https://example.com',
      heartbeat_escalation_delay_sec: 180,
    });
    expect(created.status).toBe(400);
  });

  it('notifies the primary heartbeat channel first and escalates to the remaining channels', async () => {
    const { database, env, ctx, adminRequest, flushSideEffects } = createApp();
    const created = await adminRequest('/api/v1/admin/monitors', 'POST', {
      name: 'Escalating worker',
      type: 'heartbeat',
      heartbeat_escalation_delay_sec: 180,
      heartbeat_critical_alert: true,
      notification_channel_ids: [1],
    });
    expect(created.status).toBe(201);
    const { monitor } = (await created.json()) as HeartbeatPayload;
    const now = Math.floor(Date.now() / 1000);
    const barkConfig = {
      preset: 'bark',
      server_url: 'https://api.day.app',
      device_key_secret_ref: 'BARK_KEY',
    };
    const insertChannel = database.prepare(
      "INSERT INTO notification_channels (name, type, config_json, is_active) VALUES (?, 'webhook', ?, 1)",
    );
    const primaryId = Number(
      insertChannel.run('Primary', JSON.stringify(barkConfig)).lastInsertRowid,
    );
    const secondaryId = Number(
      insertChannel.run('Secondary', JSON.stringify(barkConfig)).lastInsertRowid,
    );
    const outageId = Number(
      database
        .prepare(
          "INSERT INTO outages (monitor_id, started_at, initial_error) VALUES (?, ?, 'No heartbeat')",
        )
        .run(monitor.id, now - 60).lastInsertRowid,
    );
    const incidentId = Number(
      database
        .prepare(
          "INSERT INTO incidents (title, status, impact, started_at, outage_id) VALUES ('Escalating worker', 'investigating', 'major', ?, ?)",
        )
        .run(now - 60, outageId).lastInsertRowid,
    );

    const notify = {
      ctx,
      envRecord: { BARK_KEY: 'test-device-key' },
      channels: [
        { id: primaryId, name: 'Primary', config: barkConfig, created_at: now },
        { id: secondaryId, name: 'Secondary', config: barkConfig, created_at: now },
      ] as WebhookChannelWithMeta[],
      groupsByMonitor: new Map(),
    } as NotifyContext;
    const completed = {
      row: {
        id: monitor.id,
        name: 'Escalating worker',
        type: 'heartbeat',
        target: '',
        display_url: null,
        notification_channel_ids_json: JSON.stringify([primaryId]),
        heartbeat_escalation_delay_sec: 180,
        heartbeat_critical_alert: true,
      },
      checkedAt: now,
      prevStatus: 'up',
      outcome: {
        status: 'down',
        latencyMs: null,
        httpStatus: null,
        error: 'Heartbeat overdue',
        attempts: 1,
      },
      next: { status: 'down', changed: true },
      maintenanceSuppressed: false,
    } as unknown as CompletedNotificationMonitor;
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response('ok', { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      queueMonitorNotification(env, notify, completed);
      await flushSideEffects();

      const scheduled = database
        .prepare(
          'SELECT incident_id, due_at, primary_channel_ids_json, critical_alert FROM heartbeat_escalations WHERE monitor_id = ?',
        )
        .get(monitor.id) as {
        incident_id: number;
        due_at: number;
        primary_channel_ids_json: string | null;
        critical_alert: number;
      };
      expect(scheduled).toMatchObject({
        incident_id: incidentId,
        due_at: now + 180,
        primary_channel_ids_json: JSON.stringify([primaryId]),
        critical_alert: 1,
      });
      expect(
        database
          .prepare('SELECT channel_id FROM notification_deliveries WHERE event_key = ?')
          .get(`monitor:${monitor.id}:down:${now}`),
      ).toMatchObject({ channel_id: primaryId });

      fetchMock.mockClear();
      await processHeartbeatEscalations(env, notify, now + 180);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(String(url)).toContain('level=critical');
      expect(JSON.parse(String(init?.body))).toMatchObject({
        device_key: 'test-device-key',
        title: 'CRITICAL · Uptimer',
      });
      expect(
        database
          .prepare('SELECT channel_id FROM notification_deliveries WHERE event_key = ?')
          .get(`heartbeat-escalation:${scheduled.incident_id}:${scheduled.due_at}`),
      ).toMatchObject({ channel_id: secondaryId });
      expect(
        database
          .prepare('SELECT status FROM heartbeat_escalations WHERE incident_id = ?')
          .get(scheduled.incident_id),
      ).toMatchObject({ status: 'escalated' });
    } finally {
      globalThis.fetch = originalFetch;
      database.close();
    }
  });

  it('rejects failure and recovery thresholds for heartbeat monitors and clears legacy values', async () => {
    const { database, adminRequest } = createApp();
    const invalid = await adminRequest('/api/v1/admin/monitors', 'POST', {
      name: 'Invalid heartbeat',
      type: 'heartbeat',
      confirmation_period_sec: 60,
      recovery_period_sec: 60,
      failures_to_down_from_up: 2,
      successes_to_up_from_down: 2,
    });
    expect(invalid.status).toBe(400);

    const created = await adminRequest('/api/v1/admin/monitors', 'POST', {
      name: 'Legacy heartbeat',
      type: 'heartbeat',
      interval_sec: 300,
    });
    const { monitor } = (await created.json()) as HeartbeatPayload;
    database
      .prepare(
        'UPDATE monitors SET failures_to_down_from_up = 3, successes_to_up_from_down = 4, confirmation_period_sec = 120, recovery_period_sec = 180 WHERE id = ?',
      )
      .run(monitor.id);

    const rejected = await adminRequest('/api/v1/admin/monitors/' + monitor.id, 'PATCH', {
      confirmation_period_sec: 60,
    });
    expect(rejected.status).toBe(400);

    const updated = await adminRequest('/api/v1/admin/monitors/' + monitor.id, 'PATCH', {
      name: 'Legacy heartbeat updated',
    });
    expect(updated.status).toBe(200);
    expect((await updated.json()).monitor).toMatchObject({
      failures_to_down_from_up: null,
      successes_to_up_from_down: null,
      confirmation_period_sec: null,
      recovery_period_sec: null,
    });
    expect(
      database
        .prepare(
          'SELECT failures_to_down_from_up, successes_to_up_from_down, confirmation_period_sec, recovery_period_sec FROM monitors WHERE id = ?',
        )
        .get(monitor.id),
    ).toMatchObject({
      failures_to_down_from_up: null,
      successes_to_up_from_down: null,
      confirmation_period_sec: null,
      recovery_period_sec: null,
    });
  });

  it('stores a server timezone per heartbeat and recalculates its local daily deadline', async () => {
    const { database, adminRequest, publicRequest } = createApp();
    const created = await adminRequest('/api/v1/admin/monitors', 'POST', {
      name: 'Berlin nightly job',
      type: 'heartbeat',
      interval_sec: 86_400,
      heartbeat_grace_sec: 0,
      server_timezone: 'Europe/Berlin',
    });
    expect(created.status).toBe(201);
    const { monitor } = (await created.json()) as {
      monitor: { id: number; heartbeat_token: string; server_timezone: string | null };
    };
    expect(monitor.server_timezone).toBe('Europe/Berlin');

    const lastHeartbeatAt = Date.UTC(2026, 2, 28, 8) / 1000;
    database
      .prepare(
        "UPDATE monitor_state SET status = 'up', last_checked_at = ?, last_changed_at = ? WHERE monitor_id = ?",
      )
      .run(lastHeartbeatAt, lastHeartbeatAt, monitor.id);
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(lastHeartbeatAt * 1000);
    try {
      const ping = await publicRequest('/api/v1/heartbeat/' + monitor.heartbeat_token, 'POST');
      expect(ping.status).toBe(202);
    } finally {
      nowSpy.mockRestore();
    }

    expect(
      database.prepare('SELECT heartbeat_deadline_at FROM monitors WHERE id = ?').get(monitor.id),
    ).toMatchObject({ heartbeat_deadline_at: Date.UTC(2026, 2, 29, 7) / 1000 });

    const cleared = await adminRequest('/api/v1/admin/monitors/' + monitor.id, 'PATCH', {
      server_timezone: null,
    });
    expect(cleared.status).toBe(200);
    expect(
      database.prepare('SELECT heartbeat_deadline_at FROM monitors WHERE id = ?').get(monitor.id),
    ).toMatchObject({ heartbeat_deadline_at: lastHeartbeatAt + 86_400 });

    const restored = await adminRequest('/api/v1/admin/monitors/' + monitor.id, 'PATCH', {
      server_timezone: 'Europe/Berlin',
    });
    expect(restored.status).toBe(200);
    expect((await restored.json()).monitor.server_timezone).toBe('Europe/Berlin');
    expect(
      database.prepare('SELECT heartbeat_deadline_at FROM monitors WHERE id = ?').get(monitor.id),
    ).toMatchObject({ heartbeat_deadline_at: Date.UTC(2026, 2, 29, 7) / 1000 });
  });
  it('rejects invalid and non-heartbeat server timezones', async () => {
    const { adminRequest } = createApp();
    const invalid = await adminRequest('/api/v1/admin/monitors', 'POST', {
      name: 'Invalid zone',
      type: 'heartbeat',
      server_timezone: 'Mars/Olympus',
    });
    expect(invalid.status).toBe(400);

    const unsupported = await adminRequest('/api/v1/admin/monitors', 'POST', {
      name: 'HTTP check',
      type: 'http',
      target: 'https://example.com',
      server_timezone: 'Europe/Berlin',
    });
    expect(unsupported.status).toBe(400);
  });

  it('rejects http-only fields on a heartbeat monitor', async () => {
    const { adminRequest } = createApp();

    const created = await adminRequest('/api/v1/admin/monitors', 'POST', {
      name: 'Bad heartbeat',
      type: 'heartbeat',
      response_keyword: 'ok',
    });
    expect(created.status).toBe(400);
  });

  it('marks the monitor up on a ping and rejects unknown tokens', async () => {
    const { database, adminRequest, publicRequest } = createApp();

    const created = await adminRequest('/api/v1/admin/monitors', 'POST', {
      name: 'Backup job',
      type: 'heartbeat',
      interval_sec: 300,
    });
    const { monitor } = (await created.json()) as HeartbeatPayload;
    const token = monitor.heartbeat_token as string;

    // An open outage must be closed by the recovery ping.
    database
      .prepare(
        "INSERT INTO outages (monitor_id, started_at, ended_at, initial_error, last_error) VALUES (?, ?, NULL, 'no heartbeat', 'no heartbeat')",
      )
      .run(monitor.id, Math.floor(Date.now() / 1000) - 600);

    const ping = await publicRequest(`/api/v1/heartbeat/${token}`, 'POST');
    expect(ping.status).toBe(202);

    const state = readState(database, monitor.id);
    expect(state?.status).toBe('up');
    expect(state?.last_checked_at).not.toBeNull();
    expect(state?.consecutive_failures).toBe(0);
    expect(state?.consecutive_successes).toBe(0);

    const checks = database
      .prepare("SELECT COUNT(*) AS n FROM check_results WHERE monitor_id = ? AND status = 'up'")
      .get(monitor.id) as { n: number };
    expect(checks.n).toBe(1);

    const openOutages = database
      .prepare('SELECT COUNT(*) AS n FROM outages WHERE monitor_id = ? AND ended_at IS NULL')
      .get(monitor.id) as { n: number };
    expect(openOutages.n).toBe(0);

    const unknown = await publicRequest('/api/v1/heartbeat/deadbeef', 'POST');
    expect(unknown.status).toBe(404);
  });

  it('sends a monitor.up notification after a failed heartbeat recovers', async () => {
    const { database, adminRequest, publicRequest, flushSideEffects } = createApp();
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async () => new Response('accepted', { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    try {
      const created = await adminRequest('/api/v1/admin/monitors', 'POST', {
        name: 'Backup recovery',
        type: 'heartbeat',
        interval_sec: 300,
      });
      const { monitor } = (await created.json()) as HeartbeatPayload;
      const now = Math.floor(Date.now() / 1000);
      database
        .prepare(
          "INSERT INTO monitor_state (monitor_id, status, last_checked_at, last_changed_at) VALUES (?, 'down', ?, ?)",
        )
        .run(monitor.id, now - 360, now - 360);
      database
        .prepare(
          "INSERT INTO notification_channels (name, type, config_json) VALUES (?, 'webhook', ?)",
        )
        .run(
          'Ops',
          JSON.stringify({
            preset: 'custom',
            url: 'https://hooks.example.org/ops',
            method: 'POST',
            payload_type: 'json',
          }),
        );
      database
        .prepare(
          "INSERT INTO outages (monitor_id, started_at, initial_error) VALUES (?, ?, 'No heartbeat')",
        )
        .run(monitor.id, now - 360);

      const result = await publicRequest(`/api/v1/heartbeat/${monitor.heartbeat_token}`, 'POST');
      expect(result.status).toBe(202);
      await flushSideEffects();

      const delivery = database
        .prepare(
          "SELECT event_type, status FROM notification_deliveries WHERE event_type = 'monitor.up'",
        )
        .get() as { event_type: string; status: string } | undefined;
      expect(delivery).toMatchObject({ event_type: 'monitor.up', status: 'success' });
      expect(fetchMock).toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
      database.close();
    }
  });

  it('turns a silent heartbeat down once the grace window passes', async () => {
    const { database, adminRequest, publicRequest } = createApp();

    const created = await adminRequest('/api/v1/admin/monitors', 'POST', {
      name: 'ETL job',
      type: 'heartbeat',
      interval_sec: 300,
    });
    const { monitor } = (await created.json()) as HeartbeatPayload;
    const now = Math.floor(Date.now() / 1000);

    database
      .prepare(
        "INSERT INTO monitor_state (monitor_id, status, last_checked_at, last_changed_at, consecutive_failures, consecutive_successes) VALUES (?, 'up', ?, ?, 0, 5)",
      )
      .run(monitor.id, now - 4000, now - 4000);
    database
      .prepare('UPDATE monitors SET last_heartbeat_at = ? WHERE id = ?')
      .run(now - 4000, monitor.id);

    // Heartbeats ignore consecutive-count thresholds: the grace window already covers lateness.
    await runExclusivePersistedMonitorBatch({
      db: sqliteD1(database),
      ids: [monitor.id],
      checkedAt: now,
      stateMachineConfig: { failuresToDownFromUp: 5, successesToUpFromDown: 5 },
    });

    expect(readState(database, monitor.id)).toMatchObject({
      status: 'down',
      consecutive_failures: 0,
      consecutive_successes: 0,
    });
    // Heartbeats are never probed over the network.
    expect(vi.mocked(runHttpCheck)).not.toHaveBeenCalled();
    expect(vi.mocked(runTcpCheck)).not.toHaveBeenCalled();

    const recovered = await publicRequest(`/api/v1/heartbeat/${monitor.heartbeat_token}`, 'POST');
    expect(recovered.status).toBe(202);
    expect(readState(database, monitor.id)).toMatchObject({
      status: 'up',
      consecutive_failures: 0,
      consecutive_successes: 0,
    });
  });

  it('uses the configured grace period instead of the two-interval default', async () => {
    const { database, adminRequest } = createApp();

    const created = await adminRequest('/api/v1/admin/monitors', 'POST', {
      name: 'Nightly export',
      type: 'heartbeat',
      interval_sec: 300,
      heartbeat_grace_sec: 120,
    });
    const { monitor } = (await created.json()) as HeartbeatPayload & {
      heartbeat_grace_sec?: number | null;
    };
    expect(monitor.heartbeat_grace_sec).toBe(120);

    const now = Math.floor(Date.now() / 1000);
    database
      .prepare(
        "INSERT INTO monitor_state (monitor_id, status, last_checked_at, last_changed_at, consecutive_failures, consecutive_successes) VALUES (?, 'up', ?, ?, 0, 1)",
      )
      .run(monitor.id, now - 400, now - 400);
    database
      .prepare('UPDATE monitors SET last_heartbeat_at = ? WHERE id = ?')
      .run(now - 400, monitor.id);

    // 400s of silence is inside 300s + 120s of grace.
    await runExclusivePersistedMonitorBatch({
      db: sqliteD1(database),
      ids: [monitor.id],
      checkedAt: now,
      stateMachineConfig: { failuresToDownFromUp: 5, successesToUpFromDown: 5 },
    });
    expect(readState(database, monitor.id)?.status).toBe('up');

    database
      .prepare('UPDATE monitor_state SET last_checked_at = ? WHERE monitor_id = ?')
      .run(now - 500, monitor.id);
    database
      .prepare('UPDATE monitors SET last_heartbeat_at = ? WHERE id = ?')
      .run(now - 500, monitor.id);

    await runExclusivePersistedMonitorBatch({
      db: sqliteD1(database),
      ids: [monitor.id],
      checkedAt: now,
      stateMachineConfig: { failuresToDownFromUp: 5, successesToUpFromDown: 5 },
    });
    expect(readState(database, monitor.id)?.status).toBe('down');
  });

  it('remains pending until the first ping and does not refresh its timer on scheduler ticks', async () => {
    const { database, adminRequest, publicRequest } = createApp();
    const created = await adminRequest('/api/v1/admin/monitors', 'POST', {
      name: 'Deferred cron job',
      type: 'heartbeat',
      interval_sec: 60,
      heartbeat_grace_sec: 0,
    });
    const { monitor } = (await created.json()) as HeartbeatPayload;
    const now = Math.floor(Date.now() / 1000);
    await runExclusivePersistedMonitorBatch({
      db: sqliteD1(database),
      ids: [monitor.id],
      checkedAt: now,
      stateMachineConfig: { failuresToDownFromUp: 1, successesToUpFromDown: 1 },
    });
    expect(readState(database, monitor.id)?.status).toBe('unknown');
    expect(
      database.prepare('SELECT COUNT(*) AS n FROM outages WHERE monitor_id=?').get(monitor.id),
    ).toMatchObject({ n: 0 });

    const response = await publicRequest(`/api/v1/heartbeat/${monitor.heartbeat_token}`);
    expect(response.status, await response.clone().text()).toBe(202);
    const started = database
      .prepare('SELECT last_heartbeat_at FROM monitors WHERE id=?')
      .get(monitor.id) as { last_heartbeat_at: number };
    expect(started.last_heartbeat_at).toBeGreaterThan(0);
    await runExclusivePersistedMonitorBatch({
      db: sqliteD1(database),
      ids: [monitor.id],
      checkedAt: started.last_heartbeat_at + 60,
      stateMachineConfig: { failuresToDownFromUp: 1, successesToUpFromDown: 1 },
    });
    expect(readState(database, monitor.id)?.status).toBe('up');
    await runExclusivePersistedMonitorBatch({
      db: sqliteD1(database),
      ids: [monitor.id],
      checkedAt: started.last_heartbeat_at + 120,
      stateMachineConfig: { failuresToDownFromUp: 1, successesToUpFromDown: 1 },
    });
    expect(readState(database, monitor.id)?.status).toBe('down');
    const final = database
      .prepare('SELECT last_heartbeat_at FROM monitors WHERE id=?')
      .get(monitor.id) as { last_heartbeat_at: number };
    expect(final.last_heartbeat_at).toBe(started.last_heartbeat_at);
  });

  it('does not resume a paused heartbeat when its job continues to ping', async () => {
    const { database, adminRequest, publicRequest } = createApp();
    const created = await adminRequest('/api/v1/admin/monitors', 'POST', {
      name: 'Pause safely',
      type: 'heartbeat',
      interval_sec: 60,
    });
    const { monitor } = (await created.json()) as HeartbeatPayload;
    await publicRequest(`/api/v1/heartbeat/${monitor.heartbeat_token}`);
    const previous = database
      .prepare('SELECT last_heartbeat_at FROM monitors WHERE id=?')
      .get(monitor.id) as { last_heartbeat_at: number };
    const paused = await adminRequest(`/api/v1/admin/monitors/${monitor.id}/pause`, 'POST');
    expect(paused.status).toBe(200);
    const ping = await publicRequest(`/api/v1/heartbeat/${monitor.heartbeat_token}`);
    expect(ping.status, await ping.clone().text()).toBe(202);
    expect((await ping.json()) as { ignored: boolean }).toMatchObject({ ignored: true });
    expect(readState(database, monitor.id)?.status).toBe('paused');
    const after = database
      .prepare('SELECT last_heartbeat_at FROM monitors WHERE id=?')
      .get(monitor.id) as { last_heartbeat_at: number };
    expect(after.last_heartbeat_at).toBe(previous.last_heartbeat_at);
  });

  it('falls back to the default policy when no grace period is configured', () => {
    expect(heartbeatGraceSeconds(60)).toBe(300);
    expect(heartbeatGraceSeconds(600)).toBe(1200);
    expect(heartbeatGraceSeconds(300, 0)).toBe(300);
    expect(heartbeatGraceSeconds(300, 120)).toBe(420);
    expect(heartbeatGraceSeconds(300, null)).toBe(600);
  });

  it('adjusts daily deadlines for daylight-saving transitions in the server timezone', () => {
    const springLastPing = Date.UTC(2026, 2, 28, 8) / 1000;
    const fallLastPing = Date.UTC(2026, 9, 24, 7) / 1000;

    expect(heartbeatDeadlineAt(springLastPing, 86_400, 0, 'Europe/Berlin')).toBe(
      Date.UTC(2026, 2, 29, 7) / 1000,
    );
    expect(heartbeatDeadlineAt(fallLastPing, 86_400, 0, 'Europe/Berlin')).toBe(
      Date.UTC(2026, 9, 25, 8) / 1000,
    );
    expect(heartbeatDeadlineAt(springLastPing, 3_600, 0, 'Europe/Berlin')).toBe(
      springLastPing + 3_600,
    );

    const springTwoDaysBefore = Date.UTC(2026, 2, 27, 8) / 1000;
    const fallTwoDaysBefore = Date.UTC(2026, 9, 23, 7) / 1000;
    expect(heartbeatDeadlineAt(springTwoDaysBefore, 86_400, null, 'Europe/Berlin')).toBe(
      Date.UTC(2026, 2, 29, 7) / 1000,
    );
    expect(heartbeatDeadlineAt(fallTwoDaysBefore, 86_400, null, 'Europe/Berlin')).toBe(
      Date.UTC(2026, 9, 25, 8) / 1000,
    );
  });
});

describe('heartbeat escalation cancellation', () => {
  it('cancels a pending escalation once the incident is acknowledged or resolved', async () => {
    const { database, env, ctx } = createApp();
    try {
      database
        .prepare(
          "INSERT INTO monitors (id, name, type, target) VALUES (1, 'Heartbeat job', 'heartbeat', '')",
        )
        .run();
      const insertOutage = database.prepare(
        "INSERT INTO outages (monitor_id, started_at, ended_at, initial_error) VALUES (1, 1700000000, ?, 'No heartbeat')",
      );
      const insertIncident = database.prepare(
        "INSERT INTO incidents (title, status, impact, started_at, resolved_at, acknowledged_at, outage_id) VALUES ('Heartbeat job', ?, 'major', 1700000000, ?, ?, ?)",
      );
      const ackedIncident = Number(
        insertIncident.run(
          'investigating',
          null,
          1700000100,
          insertOutage.run(null).lastInsertRowid,
        ).lastInsertRowid,
      );
      const resolvedIncident = Number(
        insertIncident.run(
          'resolved',
          1700000200,
          null,
          insertOutage.run(1700000200).lastInsertRowid,
        ).lastInsertRowid,
      );
      const openIncident = Number(
        insertIncident.run('investigating', null, null, insertOutage.run(null).lastInsertRowid)
          .lastInsertRowid,
      );
      const insertEscalation = database.prepare(
        "INSERT INTO heartbeat_escalations (incident_id, monitor_id, due_at, status, created_at) VALUES (?, 1, 1700000300, 'pending', 1700000250)",
      );
      insertEscalation.run(ackedIncident);
      insertEscalation.run(resolvedIncident);
      insertEscalation.run(openIncident);

      const notify = {
        ctx,
        envRecord: {},
        channels: [],
        groupsByMonitor: new Map(),
      } as unknown as NotifyContext;
      await processHeartbeatEscalations(env, notify, 1700000400);

      const statuses = database
        .prepare('SELECT incident_id, status FROM heartbeat_escalations ORDER BY incident_id')
        .all() as Array<{ incident_id: number; status: string }>;
      expect(statuses).toEqual([
        { incident_id: ackedIncident, status: 'cancelled' },
        { incident_id: resolvedIncident, status: 'cancelled' },
        { incident_id: openIncident, status: 'pending' },
      ]);
    } finally {
      database.close();
    }
  });
});
