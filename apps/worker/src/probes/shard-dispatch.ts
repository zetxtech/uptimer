import type { Env } from '../env';
import { touchProbe } from './core';
import type { ShardRunInput, ShardRunResult } from './shard-task';

const DEFAULT_SHARD_COUNT = 3;
const MAX_SHARD_COUNT = 8;

type RegionalProbeConfig = {
  id: string;
  name: string;
  region: string;
  locationHint: string;
};

export const REGIONAL_PROBES: readonly RegionalProbeConfig[] = [
  {
    id: 'cf-do-apac-ne',
    name: 'Asia-Pacific Northeast',
    region: 'apac-ne',
    locationHint: 'apac-ne',
  },
  {
    id: 'cf-do-apac-se',
    name: 'Asia-Pacific Southeast',
    region: 'apac-se',
    locationHint: 'apac-se',
  },
  {
    id: 'cf-do-weur',
    name: 'Western Europe',
    region: 'weur',
    locationHint: 'weur',
  },
  {
    id: 'cf-do-eeur',
    name: 'Eastern Europe',
    region: 'eeur',
    locationHint: 'eeur',
  },
  {
    id: 'cf-do-enam',
    name: 'North America East',
    region: 'enam',
    locationHint: 'enam',
  },
  {
    id: 'cf-do-wnam',
    name: 'North America West',
    region: 'wnam',
    locationHint: 'wnam',
  },
  {
    id: 'cf-do-oc',
    name: 'Oceania',
    region: 'oc',
    locationHint: 'oc',
  },
] as const;

export type ProbeShardFailure = {
  probeId: string;
  region: string;
  shardIndex: number;
  error: string;
};

export type RegionalProbeSummary = {
  probeId: string;
  name: string;
  region: string;
  locationHint: string;
  probed: number;
  accepted: number;
  applied: number;
};

export type ShardDispatchSummary = {
  enabled: boolean;
  skippedReason?: string;
  shardCount: number;
  regionCount: number;
  dispatched: number;
  skipped: number;
  probed: number;
  accepted: number;
  applied: number;
  failures: ProbeShardFailure[];
  regions: RegionalProbeSummary[];
  prefilterFallback?: boolean;
};

type ShardDispatchTask = {
  probe: RegionalProbeConfig;
  shardIndex: number;
};

/**
 * Shards that have at least one due check for their regional probe.
 *
 * This mirrors what `runProbeShard` decides inside the Durable Object (same paused filter,
 * same `id % shardCount` assignment, same per-probe `last_checked_at`), so the dispatcher
 * can skip waking shards that would only run their no-op path. A shard that is never woken
 * stays hibernated and does not consume Durable Object duration.
 */
const DUE_PROBE_SHARDS_SQL = `
  SELECT p.id AS probe_id, (m.id % ?1) AS shard_index
  FROM probes p
  JOIN monitors m
    ON m.is_active = 1
   AND m.probe_mode = 'multi_region'
  LEFT JOIN monitor_probe_state s
    ON s.probe_id = p.id
   AND s.monitor_id = m.id
  LEFT JOIN monitor_state ms
    ON ms.monitor_id = m.id
  WHERE p.kind = 'durable_object'
    AND p.is_enabled = 1
    AND (
      m.probe_ids_json IS NULL
      OR EXISTS (
        SELECT 1 FROM json_each(m.probe_ids_json) AS selected
        WHERE selected.value = p.id
      )
    )
    AND (ms.status IS NULL OR ms.status <> 'paused')
    AND (s.last_checked_at IS NULL OR s.last_checked_at <= ?2 - m.interval_sec)
  GROUP BY p.id, shard_index
`;

export async function loadDueProbeShardPlan(
  db: D1Database,
  shardCount: number,
  now: number,
): Promise<Map<string, Set<number>>> {
  const { results } = await db
    .prepare(DUE_PROBE_SHARDS_SQL)
    .bind(shardCount, now)
    .all<{ probe_id: string; shard_index: number }>();

  const plan = new Map<string, Set<number>>();
  for (const row of results ?? []) {
    const shardIndex = Number(row.shard_index);
    if (!Number.isInteger(shardIndex) || shardIndex < 0 || shardIndex >= shardCount) continue;
    const shards = plan.get(row.probe_id) ?? new Set<number>();
    shards.add(shardIndex);
    plan.set(row.probe_id, shards);
  }
  return plan;
}

function isTruthy(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes' || normalized === 'on';
}

function readBoundedInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'string') return fallback;
  const parsed = Number.parseInt(value.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

export function resolveShardCount(env: Env): number {
  return readBoundedInt(env.UPTIMER_DO_SHARD_COUNT, DEFAULT_SHARD_COUNT, 1, MAX_SHARD_COUNT);
}

/**
 * Due-only dispatch is the default; the legacy "wake every shard on every tick" behaviour
 * remains available through `UPTIMER_DO_DISPATCH_DUE_ONLY = "0"`.
 */
export function isDueOnlyDispatchEnabled(env: Env): boolean {
  const raw =
    typeof env.UPTIMER_DO_DISPATCH_DUE_ONLY === 'string'
      ? env.UPTIMER_DO_DISPATCH_DUE_ONLY.trim()
      : '';
  if (raw === '') return true;
  return isTruthy(raw);
}

export function isProbeShardDispatchEnabled(env: Env): boolean {
  return Boolean(env.PROBE_SHARD) && isTruthy(env.UPTIMER_DO_PROBES);
}

/**
 * Dispatches one independent Durable Object probe for every configured overseas region.
 * Each region and shard has a stable object name, so its first location hint determines
 * the placement of that regional probe without reusing the legacy global object.
 *
 * By default only shards with due checks are woken: a regional shard that has nothing to
 * check stays hibernated and does not consume Durable Object duration.
 */
export async function runProbeShardDispatch(
  env: Env,
  ctx: ExecutionContext,
): Promise<ShardDispatchSummary> {
  const shardCount = resolveShardCount(env);
  const namespace = env.PROBE_SHARD;
  const now = Math.floor(Date.now() / 1000);

  const regions: RegionalProbeSummary[] = REGIONAL_PROBES.map((probe) => ({
    probeId: probe.id,
    name: probe.name,
    region: probe.region,
    locationHint: probe.locationHint,
    probed: 0,
    accepted: 0,
    applied: 0,
  }));

  const allTasks: ShardDispatchTask[] = REGIONAL_PROBES.flatMap((probe) =>
    Array.from({ length: shardCount }, (_unused, shardIndex) => ({ probe, shardIndex })),
  );

  const skeleton: ShardDispatchSummary = {
    enabled: true,
    shardCount,
    regionCount: REGIONAL_PROBES.length,
    dispatched: allTasks.length,
    skipped: 0,
    probed: 0,
    accepted: 0,
    applied: 0,
    failures: [],
    regions,
  };

  if (!namespace) {
    return { ...skeleton, enabled: false, skippedReason: 'binding_missing' };
  }

  let tasks = allTasks;
  if (isDueOnlyDispatchEnabled(env)) {
    try {
      const duePlan = await loadDueProbeShardPlan(env.DB, shardCount, now);
      tasks = allTasks.filter(({ probe, shardIndex }) => duePlan.get(probe.id)?.has(shardIndex));
    } catch (err) {
      // A failed prefilter must never stop probing: fall back to waking every shard.
      console.error('probe_shard_dispatch due prefilter failed; waking all shards', err);
      tasks = allTasks;
      skeleton.prefilterFallback = true;
    }
  }
  skeleton.dispatched = tasks.length;
  skeleton.skipped = allTasks.length - tasks.length;

  const settled = await Promise.allSettled(
    tasks.map(async ({ probe, shardIndex }) => {
      const objectName = `regional-probe:${probe.id}:shard:${shardIndex}`;
      const id = namespace.idFromName(objectName);
      const stub = namespace.get(id, {
        locationHint: probe.locationHint as DurableObjectLocationHint,
      });
      const runnable = stub as unknown as {
        runShard(input: ShardRunInput): Promise<ShardRunResult>;
      };
      const input: ShardRunInput = { probeId: probe.id, shardIndex, shardCount };
      return await runnable.runShard(input);
    }),
  );

  const failedProbeIds = new Set<string>();
  const probesWithResults = new Set<string>();
  settled.forEach((entry, taskIndex) => {
    const task = tasks[taskIndex];
    if (!task) return;

    const regionSummary = regions.find((region) => region.probeId === task.probe.id);
    if (!regionSummary) return;

    if (entry.status === 'rejected') {
      const error = entry.reason instanceof Error ? entry.reason.message : String(entry.reason);
      failedProbeIds.add(task.probe.id);
      skeleton.failures.push({
        probeId: task.probe.id,
        region: task.probe.region,
        shardIndex: task.shardIndex,
        error,
      });
      return;
    }

    const result = entry.value;
    if (!result.ok) {
      failedProbeIds.add(task.probe.id);
      skeleton.failures.push({
        probeId: task.probe.id,
        region: task.probe.region,
        shardIndex: task.shardIndex,
        error: result.reason ?? 'shard_failed',
      });
      return;
    }

    if (result.probed > 0) probesWithResults.add(task.probe.id);
    regionSummary.probed += result.probed;
    regionSummary.accepted += result.accepted;
    regionSummary.applied += result.applied;
    skeleton.probed += result.probed;
    skeleton.accepted += result.accepted;
    skeleton.applied += result.applied;
  });

  // Probes that produced no result and did not fail keep their heartbeat. This includes
  // shards skipped by the due prefilter: nothing else refreshes `last_seen_at` for them,
  // and the statement itself throttles writes to at most once per `offline_after_sec / 3`.
  const probesToTouch = REGIONAL_PROBES.map((probe) => probe.id).filter(
    (probeId) => !probesWithResults.has(probeId) && !failedProbeIds.has(probeId),
  );
  await Promise.all(probesToTouch.map((probeId) => touchProbe(env.DB, probeId, now, null)));

  if (skeleton.probed > 0 || skeleton.failures.length > 0) {
    console.log(
      `probe_shard_dispatch ${JSON.stringify({
        region_count: skeleton.regionCount,
        shard_count: skeleton.shardCount,
        dispatched: skeleton.dispatched,
        skipped: skeleton.skipped,
        probed: skeleton.probed,
        accepted: skeleton.accepted,
        applied: skeleton.applied,
        failures: skeleton.failures.length,
        regions: skeleton.regions,
        failure_details: skeleton.failures,
        prefilter_fallback: skeleton.prefilterFallback === true,
      })}`,
    );
  }

  void ctx;

  return skeleton;
}
