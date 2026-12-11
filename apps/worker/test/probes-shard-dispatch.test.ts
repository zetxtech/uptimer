import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../src/env';
import { createFakeD1Database } from './helpers/fake-d1';
import type { ShardRunInput, ShardRunResult } from '../src/probes/shard-task';
import {
  isProbeShardDispatchEnabled,
  REGIONAL_PROBES,
  resolveShardCount,
  runProbeShardDispatch,
} from '../src/probes/shard-dispatch';

function createProbeDb() {
  const writes: unknown[][] = [];
  const db = createFakeD1Database([
    {
      match: 'update probes',
      run: (args) => {
        writes.push(args);
        return { meta: { changes: 1 } };
      },
    },
  ]);
  return { db, writes };
}

function shardResult(input: ShardRunInput, probed = 1): ShardRunResult {
  return {
    ok: true,
    probeId: input.probeId,
    shardIndex: input.shardIndex,
    shardCount: input.shardCount,
    probeModeCount: probed,
    assigned: probed,
    due: probed,
    probed,
    batchId: `${input.probeId}-batch`,
    accepted: probed,
    applied: probed,
    duplicate: false,
  };
}

describe('regional Durable Object probe dispatch', () => {
  it('requires both the Durable Object binding and the explicit enable flag', () => {
    expect(isProbeShardDispatchEnabled({ UPTIMER_DO_PROBES: '1' } as Env)).toBe(false);
    expect(isProbeShardDispatchEnabled({ PROBE_SHARD: {} } as unknown as Env)).toBe(false);
    expect(
      isProbeShardDispatchEnabled({
        PROBE_SHARD: {},
        UPTIMER_DO_PROBES: 'true',
      } as unknown as Env),
    ).toBe(true);
  });

  it('bounds the configured shard count', () => {
    expect(resolveShardCount({} as Env)).toBe(3);
    expect(resolveShardCount({ UPTIMER_DO_SHARD_COUNT: '3' } as Env)).toBe(3);
    expect(resolveShardCount({ UPTIMER_DO_SHARD_COUNT: '99' } as Env)).toBe(8);
    expect(resolveShardCount({ UPTIMER_DO_SHARD_COUNT: 'invalid' } as Env)).toBe(3);
  });

  it('dispatches each region to its own stable Durable Object with the matching location hint', async () => {
    const calls: Array<{
      objectName: string;
      locationHint: string | undefined;
      input: ShardRunInput;
    }> = [];
    const namespace = {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn((id: string, options?: { locationHint?: string }) => ({
        runShard: async (input: ShardRunInput) => {
          calls.push({ objectName: id, locationHint: options?.locationHint, input });
          return shardResult(input);
        },
      })),
    };
    const { db, writes } = createProbeDb();
    const env = {
      DB: db,
      PROBE_SHARD: namespace,
      UPTIMER_DO_PROBES: '1',
      UPTIMER_DO_SHARD_COUNT: '3',
    } as unknown as Env;
    const summary = await runProbeShardDispatch(env, {} as ExecutionContext);

    expect(namespace.get).toHaveBeenCalledTimes(REGIONAL_PROBES.length * 3);
    expect(writes).toHaveLength(0);
    expect(calls).toHaveLength(REGIONAL_PROBES.length * 3);
    expect(new Set(calls.map((call) => call.objectName)).size).toBe(REGIONAL_PROBES.length * 3);
    expect(calls.map((call) => call.input.probeId)).toEqual(
      REGIONAL_PROBES.flatMap((probe) => [probe.id, probe.id, probe.id]),
    );
    expect(calls.map((call) => call.locationHint)).toEqual(
      REGIONAL_PROBES.flatMap((probe) => [
        probe.locationHint,
        probe.locationHint,
        probe.locationHint,
      ]),
    );
    expect(summary).toMatchObject({
      enabled: true,
      regionCount: REGIONAL_PROBES.length,
      probed: REGIONAL_PROBES.length * 3,
      accepted: REGIONAL_PROBES.length * 3,
      applied: REGIONAL_PROBES.length * 3,
      failures: [],
    });
  });

  it('touches each healthy probe once when no shard has due checks', async () => {
    const { db, writes } = createProbeDb();
    const namespace = {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn(() => ({
        runShard: async (input: ShardRunInput) => shardResult(input, 0),
      })),
    };
    const env = {
      DB: db,
      PROBE_SHARD: namespace,
      UPTIMER_DO_PROBES: '1',
      UPTIMER_DO_SHARD_COUNT: '3',
    } as unknown as Env;

    await runProbeShardDispatch(env, {} as ExecutionContext);

    expect(namespace.get).toHaveBeenCalledTimes(REGIONAL_PROBES.length * 3);
    expect(writes).toHaveLength(REGIONAL_PROBES.length);
  });

  it('keeps healthy regions running when one regional Durable Object fails', async () => {
    const namespace = {
      idFromName: vi.fn((name: string) => name),
      get: vi.fn((id: string) => ({
        runShard: async (input: ShardRunInput) =>
          id.includes('cf-do-weur')
            ? {
                ...shardResult(input, 0),
                ok: false,
                reason: 'weur_unavailable',
              }
            : shardResult(input),
      })),
    };
    const { db } = createProbeDb();
    const env = {
      DB: db,
      PROBE_SHARD: namespace,
      UPTIMER_DO_PROBES: '1',
      UPTIMER_DO_SHARD_COUNT: '1',
    } as unknown as Env;
    const summary = await runProbeShardDispatch(env, {} as ExecutionContext);

    expect(summary.failures).toEqual([
      {
        probeId: 'cf-do-weur',
        region: 'weur',
        shardIndex: 0,
        error: 'weur_unavailable',
      },
    ]);
    expect(summary.probed).toBe(REGIONAL_PROBES.length - 1);
  });
});
