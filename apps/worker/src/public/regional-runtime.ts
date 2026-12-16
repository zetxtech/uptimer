import { computeTodayPartialUptimeBatch, listHeartbeatsByMonitorId } from './data';
import {
  MONITOR_RUNTIME_HEARTBEAT_POINTS,
  readPublicMonitorRuntimeSnapshot,
  runtimeEntryToHeartbeats,
  runtimeHeartbeatsToGapSec,
  toRuntimeStatusCode,
  utcDayStart,
  writePublicMonitorRuntimeSnapshot,
  type PublicMonitorRuntimeEntry,
} from './monitor-runtime';
import { rebuildPublicMonitorRuntimeSnapshot } from './monitor-runtime-bootstrap';

type RegionalMonitorRow = {
  id: number;
  interval_sec: number;
  created_at: number;
  state_status: string | null;
  last_checked_at: number | null;
};

type HistoryPoint = ReturnType<typeof runtimeEntryToHeartbeats>[number];

// Batch uptime queries are grouped by (previous materialization, checkpoint). Checkpoints are
// floored to the minute so monitors that advanced within the same minute share one batch query
// instead of one query per monitor; any sub-minute sliver is covered by the next window.
const CHECKPOINT_ALIGNMENT_SECONDS = 60;

function alignCheckpoint(value: number): number {
  return value - (value % CHECKPOINT_ALIGNMENT_SECONDS);
}

function historyChangedBefore(
  previous: PublicMonitorRuntimeEntry,
  history: readonly HistoryPoint[],
  checkpoint: number,
): boolean {
  const oldHistory = runtimeEntryToHeartbeats(previous);
  if (oldHistory.length === 0 || history.length === 0) return false;
  const sharedStart = Math.max(
    oldHistory[oldHistory.length - 1]!.checked_at,
    history[history.length - 1]!.checked_at,
  );
  const signature = (points: readonly HistoryPoint[]) =>
    points
      .filter((point) => point.checked_at > sharedStart && point.checked_at < checkpoint)
      .map((point) => `${point.checked_at}:${point.status}`)
      .join(',');
  return signature(oldHistory) !== signature(history);
}

function shouldReloadRegionalHistory(
  monitor: RegionalMonitorRow,
  previous: PublicMonitorRuntimeEntry | undefined,
): boolean {
  if (!previous) return true;
  if (previous.created_at !== monitor.created_at) return true;
  if (previous.interval_sec !== monitor.interval_sec) return true;
  if (previous.range_start_at === null) return true;
  if (monitor.last_checked_at === null || previous.last_checked_at === null) return true;
  if (monitor.last_checked_at !== previous.last_checked_at) return true;
  if (previous.last_status_code !== toRuntimeStatusCode(monitor.state_status)) return true;
  if (previous.last_outage_open !== (monitor.state_status === 'down')) return true;
  return false;
}

export async function refreshRegionalMonitorRuntimeSnapshot(
  db: D1Database,
  now: number,
): Promise<boolean> {
  const { results } = await db
    .prepare(
      `
      SELECT m.id, m.interval_sec, m.created_at, s.status AS state_status, s.last_checked_at
      FROM monitors m
      LEFT JOIN monitor_state s ON s.monitor_id = m.id
      WHERE m.is_active = 1 AND m.probe_mode = 'multi_region'
      ORDER BY m.id
    `,
    )
    .all<RegionalMonitorRow>();
  const monitors = results ?? [];
  if (monitors.length === 0) return false;

  const dayStart = utcDayStart(now);
  const snapshot =
    (await readPublicMonitorRuntimeSnapshot(db, now, 24 * 60 * 60)) ??
    (await rebuildPublicMonitorRuntimeSnapshot(db, now));
  const previousById = new Map(snapshot.monitors.map((entry) => [entry.monitor_id, entry]));
  const historyMonitorIds = monitors
    .filter((monitor) => shouldReloadRegionalHistory(monitor, previousById.get(monitor.id)))
    .map((monitor) => monitor.id);
  const historyById =
    historyMonitorIds.length > 0
      ? await listHeartbeatsByMonitorId(db, historyMonitorIds, MONITOR_RUNTIME_HEARTBEAT_POINTS)
      : new Map<number, HistoryPoint[]>();
  const historyMonitorIdSet = new Set(historyMonitorIds);
  const nextById = new Map(previousById);

  const groups = new Map<
    string,
    Array<{
      monitor: RegionalMonitorRow;
      previous: PublicMonitorRuntimeEntry | undefined;
      history: HistoryPoint[];
      checkpoint: number;
      start: number;
    }>
  >();

  for (const monitor of monitors) {
    // Monitors whose state and configuration are unchanged keep their stored entry as-is;
    // their history is not re-read.
    if (!historyMonitorIdSet.has(monitor.id)) continue;
    const history: HistoryPoint[] = (historyById.get(monitor.id) ?? []).filter(
      (point) => point.checked_at <= now,
    );
    const lastCheckedAt = history[0]?.checked_at ?? monitor.last_checked_at;
    const checkpoint = alignCheckpoint(
      Math.max(dayStart, Math.min(now, lastCheckedAt ?? dayStart)),
    );
    const previous = previousById.get(monitor.id);
    // Materialize only through an observed check. The live tail is derived on read. A stored
    // materialization point at or past the aligned position of the entry's last check is
    // reusable: entries written by the fragments refresh use the exact check time, entries
    // written here use the aligned checkpoint, and both cover everything up to that point.
    const canReuse =
      previous !== undefined &&
      previous.created_at === monitor.created_at &&
      previous.interval_sec === monitor.interval_sec &&
      previous.materialized_at >=
        alignCheckpoint(Math.max(dayStart, previous.last_checked_at ?? dayStart)) &&
      previous.range_start_at !== null &&
      !historyChangedBefore(previous, history, previous.materialized_at);
    const start = canReuse ? previous.materialized_at : dayStart;
    const key = `${start}:${checkpoint}`;
    const group = groups.get(key) ?? [];
    group.push({ monitor, previous: canReuse ? previous : undefined, history, checkpoint, start });
    groups.set(key, group);
  }

  for (const group of groups.values()) {
    const { start, checkpoint } = group[0]!;
    // Never move a materialization point backwards: when a checkpoint lands at or before the
    // stored point (a same-minute advance completed by the fragments refresh), the entry keeps
    // its totals and only refreshes the observed check state below.
    const materializedAt = Math.max(checkpoint, start);
    const totals =
      checkpoint > start
        ? await computeTodayPartialUptimeBatch(
            db,
            group.map(({ monitor }) => ({
              id: monitor.id,
              interval_sec: monitor.interval_sec,
              created_at: monitor.created_at,
              last_checked_at: monitor.last_checked_at,
            })),
            start,
            checkpoint,
          )
        : new Map();
    for (const { monitor, previous, history } of group) {
      const delta = totals.get(monitor.id);
      const totalSec = (previous?.total_sec ?? 0) + (delta?.total_sec ?? 0);
      const downtimeSec = (previous?.downtime_sec ?? 0) + (delta?.downtime_sec ?? 0);
      const unknownSec = (previous?.unknown_sec ?? 0) + (delta?.unknown_sec ?? 0);
      const uptimeSec = (previous?.uptime_sec ?? 0) + (delta?.uptime_sec ?? 0);
      const latest = history[0];
      const lastCheckedAt = latest?.checked_at ?? monitor.last_checked_at;
      nextById.set(monitor.id, {
        monitor_id: monitor.id,
        created_at: monitor.created_at,
        interval_sec: monitor.interval_sec,
        range_start_at:
          totalSec > 0
            ? materializedAt - totalSec
            : (previous?.range_start_at ??
              (monitor.created_at < dayStart
                ? dayStart
                : lastCheckedAt !== null && lastCheckedAt >= monitor.created_at
                  ? Math.min(checkpoint, lastCheckedAt)
                  : null)),
        materialized_at: materializedAt,
        last_checked_at: lastCheckedAt,
        last_status_code: toRuntimeStatusCode(latest?.status ?? monitor.state_status),
        last_outage_open: monitor.state_status === 'down',
        total_sec: totalSec,
        downtime_sec: downtimeSec,
        unknown_sec: unknownSec,
        uptime_sec: uptimeSec,
        heartbeat_gap_sec: runtimeHeartbeatsToGapSec(history.map((point) => point.checked_at)),
        heartbeat_latency_ms: history.map((point) => point.latency_ms),
        heartbeat_status_codes: history.map((point) => toRuntimeStatusCode(point.status)).join(''),
      });
    }
  }

  await writePublicMonitorRuntimeSnapshot(
    db,
    {
      ...snapshot,
      generated_at: now,
      monitors: [...nextById.values()].sort((a, b) => a.monitor_id - b.monitor_id),
    },
    now,
  );
  return true;
}
