import type { MonitorStatus } from '@uptimer/db';

import type { Env } from '../env';

export type HeartbeatPingResult = {
  receivedAt: number;
  recovered: boolean;
  ignored: boolean;
  previousStatus: MonitorStatus | null;
};

/**
 * The ping timestamp is independent from scheduled evaluations. No scheduler run may extend
 * the heartbeat deadline unless the monitored job actually sent another ping.
 */
export type HeartbeatMonitorConfig = {
  intervalSec: number;
  graceSec: number | null;
  serverTimezone: string | null;
};

export async function recordHeartbeatPing(
  env: Env,
  monitorId: number,
  now: number,
  config: HeartbeatMonitorConfig,
): Promise<HeartbeatPingResult> {
  const previous = await env.DB.prepare(
    'SELECT status, last_changed_at, consecutive_successes FROM monitor_state WHERE monitor_id = ?1',
  )
    .bind(monitorId)
    .first<{
      status: MonitorStatus;
      last_changed_at: number | null;
      consecutive_successes: number;
    }>();

  const previousStatus = previous?.status ?? null;
  if (previousStatus === 'paused') {
    return { receivedAt: now, recovered: false, ignored: true, previousStatus };
  }

  const lastChangedAt = previousStatus === 'up' ? (previous?.last_changed_at ?? now) : now;
  const successes = Math.min(1000, (previous?.consecutive_successes ?? 0) + 1);
  const deadlineAt = heartbeatDeadlineAt(
    now,
    config.intervalSec,
    config.graceSec,
    config.serverTimezone,
  );

  // The state update and all its dependent writes run as one D1 transaction.
  const [stateResult] = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO monitor_state (
         monitor_id, status, last_checked_at, last_changed_at, last_latency_ms,
         last_error, consecutive_failures, consecutive_successes
       ) VALUES (?1, 'up', ?2, ?3, NULL, NULL, 0, ?4)
       ON CONFLICT(monitor_id) DO UPDATE SET
         status = 'up', last_checked_at = excluded.last_checked_at,
         last_changed_at = excluded.last_changed_at, last_latency_ms = NULL,
         last_error = NULL, consecutive_failures = 0,
         consecutive_successes = excluded.consecutive_successes,
         failure_started_at = NULL, recovery_started_at = NULL
       WHERE monitor_state.status != 'paused'
         AND (monitor_state.last_checked_at IS NULL
           OR monitor_state.last_checked_at <= excluded.last_checked_at)`,
    ).bind(monitorId, now, lastChangedAt, successes),
    env.DB.prepare(
      `UPDATE monitors SET last_heartbeat_at = ?2, heartbeat_deadline_at = ?3
       WHERE id = ?1 AND type = 'heartbeat' AND is_active = 1
         AND (last_heartbeat_at IS NULL OR last_heartbeat_at <= ?2)
         AND EXISTS (
           SELECT 1 FROM monitor_state
           WHERE monitor_id = ?1 AND status = 'up' AND last_checked_at = ?2
         )`,
    ).bind(monitorId, now, deadlineAt),
    env.DB.prepare(
      `INSERT INTO check_results (
         monitor_id, checked_at, status, latency_ms, http_status, error, location, attempt
       ) SELECT ?1, ?2, 'up', NULL, NULL, NULL, 'heartbeat', 1
       WHERE EXISTS (
         SELECT 1 FROM monitor_state
         WHERE monitor_id = ?1 AND status = 'up' AND last_checked_at = ?2
       )`,
    ).bind(monitorId, now),
    env.DB.prepare(
      `UPDATE outages SET ended_at = ?2
       WHERE monitor_id = ?1 AND ended_at IS NULL
         AND EXISTS (
           SELECT 1 FROM monitor_state
           WHERE monitor_id = ?1 AND status = 'up' AND last_checked_at = ?2
         )`,
    ).bind(monitorId, now),
  ]);

  const ignored = (stateResult?.meta.changes ?? 0) === 0;
  return {
    receivedAt: now,
    recovered: !ignored && previousStatus === 'down',
    ignored,
    previousStatus,
  };
}

export function heartbeatGraceSeconds(intervalSec: number, graceSec: number | null = null): number {
  if (graceSec !== null && Number.isFinite(graceSec) && graceSec >= 0) {
    return intervalSec + graceSec;
  }
  return Math.max(300, intervalSec * 2);
}

export function isValidIanaTimezone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function timezoneOffsetSeconds(timeZone: string, timestamp: number): number | null {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date(timestamp * 1000));
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    const localAsUtc =
      Date.UTC(
        Number(values.year),
        Number(values.month) - 1,
        Number(values.day),
        Number(values.hour),
        Number(values.minute),
        Number(values.second),
      ) / 1000;
    return localAsUtc - timestamp;
  } catch {
    return null;
  }
}

/**
 * Materializes the next heartbeat deadline. Daily-or-longer schedules follow local wall time,
 * so the UTC interval is shortened or lengthened when the selected zone changes its offset.
 */
export function heartbeatDeadlineAt(
  lastHeartbeatAt: number,
  intervalSec: number,
  graceSec: number | null = null,
  serverTimezone: string | null = null,
): number {
  let timezoneAdjustment = 0;
  const daySeconds = 86_400;
  const hasExplicitGrace = graceSec !== null && Number.isFinite(graceSec) && graceSec >= 0;
  const localScheduleDuration = hasExplicitGrace
    ? intervalSec
    : heartbeatGraceSeconds(intervalSec, null);

  if (serverTimezone && intervalSec >= daySeconds && intervalSec % daySeconds === 0) {
    const offsetAtStart = timezoneOffsetSeconds(serverTimezone, lastHeartbeatAt);
    const offsetAtDeadline = timezoneOffsetSeconds(
      serverTimezone,
      lastHeartbeatAt + localScheduleDuration,
    );
    if (offsetAtStart !== null && offsetAtDeadline !== null) {
      timezoneAdjustment = offsetAtStart - offsetAtDeadline;
    }
  }

  return lastHeartbeatAt + heartbeatGraceSeconds(intervalSec, graceSec) + timezoneAdjustment;
}
