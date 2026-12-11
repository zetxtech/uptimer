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
  probed: number;
  accepted: number;
  applied: number;
  failures: ProbeShardFailure[];
  regions: RegionalProbeSummary[];
};

type ShardDispatchTask = {
  probe: RegionalProbeConfig;
  shardIndex: number;
};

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

export function isProbeShardDispatchEnabled(env: Env): boolean {
  return Boolean(env.PROBE_SHARD) && isTruthy(env.UPTIMER_DO_PROBES);
}

/**
 * Dispatches one independent Durable Object probe for every configured overseas region.
 * Each region and shard has a stable object name, so its first location hint determines
 * the placement of that regional probe without reusing the legacy global object.
 */
export async function runProbeShardDispatch(
  env: Env,
  ctx: ExecutionContext,
): Promise<ShardDispatchSummary> {
  const shardCount = resolveShardCount(env);
  const namespace = env.PROBE_SHARD;

  const regions: RegionalProbeSummary[] = REGIONAL_PROBES.map((probe) => ({
    probeId: probe.id,
    name: probe.name,
    region: probe.region,
    locationHint: probe.locationHint,
    probed: 0,
    accepted: 0,
    applied: 0,
  }));

  const skeleton: ShardDispatchSummary = {
    enabled: true,
    shardCount,
    regionCount: REGIONAL_PROBES.length,
    probed: 0,
    accepted: 0,
    applied: 0,
    failures: [],
    regions,
  };

  if (!namespace) {
    return { ...skeleton, enabled: false, skippedReason: 'binding_missing' };
  }

  const tasks: ShardDispatchTask[] = REGIONAL_PROBES.flatMap((probe) =>
    Array.from({ length: shardCount }, (_unused, shardIndex) => ({ probe, shardIndex })),
  );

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

  const healthyProbeIds = new Set<string>();
  const probesWithResults = new Set<string>();
  settled.forEach((entry, taskIndex) => {
    const task = tasks[taskIndex];
    if (!task) return;

    const regionSummary = regions.find((region) => region.probeId === task.probe.id);
    if (!regionSummary) return;

    if (entry.status === 'rejected') {
      const error = entry.reason instanceof Error ? entry.reason.message : String(entry.reason);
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
      skeleton.failures.push({
        probeId: task.probe.id,
        region: task.probe.region,
        shardIndex: task.shardIndex,
        error: result.reason ?? 'shard_failed',
      });
      return;
    }

    healthyProbeIds.add(task.probe.id);
    if (result.probed > 0) probesWithResults.add(task.probe.id);
    regionSummary.probed += result.probed;
    regionSummary.accepted += result.accepted;
    regionSummary.applied += result.applied;
    skeleton.probed += result.probed;
    skeleton.accepted += result.accepted;
    skeleton.applied += result.applied;
  });

  const probesWithoutResults = [...healthyProbeIds].filter((probeId) => !probesWithResults.has(probeId));
  const now = Math.floor(Date.now() / 1000);
  await Promise.all(probesWithoutResults.map((probeId) => touchProbe(env.DB, probeId, now, null)));

  if (skeleton.probed > 0 || skeleton.failures.length > 0) {
    console.log(
      `probe_shard_dispatch ${JSON.stringify({
        region_count: skeleton.regionCount,
        shard_count: skeleton.shardCount,
        probed: skeleton.probed,
        accepted: skeleton.accepted,
        applied: skeleton.applied,
        failures: skeleton.failures.length,
        regions: skeleton.regions,
        failure_details: skeleton.failures,
      })}`,
    );
  }

  void ctx;

  return skeleton;
}
