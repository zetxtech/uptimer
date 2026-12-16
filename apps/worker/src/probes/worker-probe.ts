import pLimit from 'p-limit';

import type { Env } from '../env';
import { filterDueMonitors, loadAssignedMonitors, loadProbeLastCheckedAt } from './assignment';
import { checkProbeMonitor } from './check-monitor';
import { ingestProbeBatch, resolveProbeById } from './core';

/**
 * The in-Worker overseas probe: the every-minute cron checks monitors directly instead of
 * waking a regional Durable Object, so the default overseas coverage costs no Durable Object
 * duration. It shares the assignment, due filtering and ingest core with the regional shards.
 */
export const WORKER_OVERSEAS_PROBE_ID = 'worker-overseas';

const CHECK_CONCURRENCY = 5;
const MAX_RESULTS_PER_RUN = 64;

export type WorkerProbeRunResult = {
  ok: boolean;
  reason?: string;
  probeId: string;
  probeModeCount: number;
  due: number;
  probed: number;
  batchId: string | null;
  accepted: number;
  duplicate: boolean;
};

function makeBatchId(probeId: string): string {
  const suffix =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  return `${probeId}-w-${suffix}`;
}

export async function runWorkerOverseasProbe(
  env: Env,
  ctx: ExecutionContext,
): Promise<WorkerProbeRunResult> {
  const empty = {
    probeId: WORKER_OVERSEAS_PROBE_ID,
    probeModeCount: 0,
    due: 0,
    probed: 0,
    batchId: null,
    accepted: 0,
    duplicate: false,
  };
  const now = Math.floor(Date.now() / 1000);

  const probe = await resolveProbeById(env.DB, WORKER_OVERSEAS_PROBE_ID);
  if (!probe) {
    return { ok: false, reason: 'probe_not_registered', ...empty };
  }

  const assigned = await loadAssignedMonitors(env.DB, { id: probe.id, kind: probe.kind });
  const lastCheckedAt = await loadProbeLastCheckedAt(
    env.DB,
    probe.id,
    assigned.map((monitor) => monitor.id),
  );
  const due = filterDueMonitors(assigned, lastCheckedAt, now).slice(0, MAX_RESULTS_PER_RUN);
  if (due.length === 0) {
    return { ok: true, ...empty, probeModeCount: assigned.length };
  }

  const limit = pLimit(CHECK_CONCURRENCY);
  const results = await Promise.all(due.map((monitor) => limit(() => checkProbeMonitor(monitor))));

  const batchId = makeBatchId(probe.id);
  const summary = await ingestProbeBatch({ env, ctx, probe, batchId, results, now });

  return {
    ok: true,
    probeId: probe.id,
    probeModeCount: assigned.length,
    due: due.length,
    probed: results.length,
    batchId,
    accepted: summary.accepted,
    duplicate: summary.duplicate,
  };
}
