import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../src/env';
import { createFakeD1Database } from './helpers/fake-d1';
import { DatabaseSync, sqliteD1 } from './helpers/sqlite-d1';
import type { ShardRunInput, ShardRunResult } from '../src/probes/shard-task';
import {
  isDueOnlyDispatchEnabled,
  isProbeShardDispatchEnabled,
  loadDueProbeShardPlan,
  REGIONAL_PROBES,
  resolveShardCount,
  runProbeShardDispatch,
} from '../src/probes/shard-dispatch';

type PlanRow = { probe_id: string; shard_index: number };

function createProbeDb(planRows: PlanRow[] = [], options: { failPlan?: boolean } = {}) {
  const writes: unknown[][] = [];
  const db = createFakeD1Database([
    {
      match: 'select p.id as probe_id',
      all: () => {
        if (options.failPlan) {
          throw new Error('plan query failed');
        }
        return planRows;
      },
    },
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

function fullPlan(shardCount: number): PlanRow[] {
  return REGIONAL_PROBES.flatMap((probe) =>
    Array.from({ length: shardCount }, (_unused, shardIndex) => ({
      probe_id: probe.id,
      shard_index: shardIndex,
    })),
  );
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

function createNamespace(options: { failProbeIds?: ReadonlySet<string> } = {}) {
  const calls: Array<{
    objectName: string;
    locationHint: string | undefined;
    input: ShardRunInput;
  }> = [];
  const namespace = {
    idFromName: vi.fn((name: string) => name),
    get: vi.fn((id: string, init?: { locationHint?: string }) => ({
      runShard: async (input: ShardRunInput) => {
        calls.push({ objectName: id, locationHint: init?.locationHint, input });
        if (options.failProbeIds?.has(input.probeId)) {
          return { ...shardResult(input, 0), ok: false, reason: `${input.probeId}_unavailable` };
        }
        return shardResult(input);
      },
    })),
  };
  return { namespace, calls };
}

function createEnv(
  db: D1Database,
  namespace: unknown,
  overrides: Record<string, string> = {},
): Env {
  return {
    DB: db,
    PROBE_SHARD: namespace,
    UPTIMER_DO_PROBES: '1',
    UPTIMER_DO_SHARD_COUNT: '3',
    ...overrides,
  } as unknown as Env;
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

  it('defaults to due-only dispatch and can be turned off explicitly', () => {
    expect(isDueOnlyDispatchEnabled({} as Env)).toBe(true);
    expect(isDueOnlyDispatchEnabled({ UPTIMER_DO_DISPATCH_DUE_ONLY: '' } as Env)).toBe(true);
    expect(isDueOnlyDispatchEnabled({ UPTIMER_DO_DISPATCH_DUE_ONLY: '1' } as Env)).toBe(true);
    expect(isDueOnlyDispatchEnabled({ UPTIMER_DO_DISPATCH_DUE_ONLY: '0' } as Env)).toBe(false);
    expect(isDueOnlyDispatchEnabled({ UPTIMER_DO_DISPATCH_DUE_ONLY: 'false' } as Env)).toBe(false);
  });

  it('dispatches each region to its own stable Durable Object with the matching location hint', async () => {
    const { db, writes } = createProbeDb(fullPlan(3));
    const { namespace, calls } = createNamespace();
    const env = createEnv(db, namespace, { UPTIMER_DO_SHARD_COUNT: '3' });

    const summary = await runProbeShardDispatch(env, {} as ExecutionContext);

    expect(namespace.get).toHaveBeenCalledTimes(REGIONAL_PROBES.length * 3);
    // Every probe produced results, so no heartbeat touch is needed.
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
      dispatched: REGIONAL_PROBES.length * 3,
      skipped: 0,
      probed: REGIONAL_PROBES.length * 3,
      accepted: REGIONAL_PROBES.length * 3,
      applied: REGIONAL_PROBES.length * 3,
      failures: [],
    });
    expect(summary.prefilterFallback).toBeUndefined();
  });

  it('wakes only the shards with due checks', async () => {
    const plan: PlanRow[] = [
      { probe_id: 'cf-do-eeur', shard_index: 2 },
      { probe_id: 'cf-do-apac-ne', shard_index: 1 },
    ];
    const { db, writes } = createProbeDb(plan);
    const { namespace, calls } = createNamespace();
    const env = createEnv(db, namespace, { UPTIMER_DO_SHARD_COUNT: '3' });

    const summary = await runProbeShardDispatch(env, {} as ExecutionContext);

    expect(calls.map((call) => call.objectName).sort()).toEqual(
      ['regional-probe:cf-do-eeur:shard:2', 'regional-probe:cf-do-apac-ne:shard:1'].sort(),
    );
    expect(summary).toMatchObject({
      dispatched: 2,
      skipped: REGIONAL_PROBES.length * 3 - 2,
      probed: 2,
      failures: [],
    });
    // Only the two woken probes produced results; the five untouched probes keep their heartbeat.
    expect(writes).toHaveLength(REGIONAL_PROBES.length - 2);
  });

  it('wakes nothing when no shard has due checks and touches every probe', async () => {
    const { db, writes } = createProbeDb([]);
    const { namespace } = createNamespace();
    const env = createEnv(db, namespace, { UPTIMER_DO_SHARD_COUNT: '3' });

    const summary = await runProbeShardDispatch(env, {} as ExecutionContext);

    expect(namespace.get).not.toHaveBeenCalled();
    expect(writes).toHaveLength(REGIONAL_PROBES.length);
    expect(summary).toMatchObject({
      dispatched: 0,
      skipped: REGIONAL_PROBES.length * 3,
      probed: 0,
      failures: [],
    });
  });

  it('falls back to waking every shard when the due prefilter fails', async () => {
    const { db, writes } = createProbeDb([], { failPlan: true });
    const { namespace, calls } = createNamespace();
    const env = createEnv(db, namespace, { UPTIMER_DO_SHARD_COUNT: '3' });

    const summary = await runProbeShardDispatch(env, {} as ExecutionContext);

    expect(calls).toHaveLength(REGIONAL_PROBES.length * 3);
    expect(writes).toHaveLength(0);
    expect(summary.prefilterFallback).toBe(true);
    expect(summary).toMatchObject({
      dispatched: REGIONAL_PROBES.length * 3,
      skipped: 0,
      probed: REGIONAL_PROBES.length * 3,
      failures: [],
    });
  });

  it('wakes every shard on every tick when due-only dispatch is disabled', async () => {
    const { db } = createProbeDb([], { failPlan: true });
    const { namespace, calls } = createNamespace();
    const env = createEnv(db, namespace, {
      UPTIMER_DO_SHARD_COUNT: '3',
      UPTIMER_DO_DISPATCH_DUE_ONLY: '0',
    });

    const summary = await runProbeShardDispatch(env, {} as ExecutionContext);

    expect(calls).toHaveLength(REGIONAL_PROBES.length * 3);
    expect(summary.prefilterFallback).toBeUndefined();
    expect(summary).toMatchObject({ dispatched: REGIONAL_PROBES.length * 3, skipped: 0 });
  });

  it('keeps healthy regions running when one regional Durable Object fails', async () => {
    const shardCount = 1;
    const { db } = createProbeDb(fullPlan(shardCount));
    const { namespace, calls } = createNamespace({ failProbeIds: new Set(['cf-do-weur']) });
    const env = createEnv(db, namespace, { UPTIMER_DO_SHARD_COUNT: String(shardCount) });

    const summary = await runProbeShardDispatch(env, {} as ExecutionContext);

    expect(calls).toHaveLength(REGIONAL_PROBES.length);
    expect(summary.failures).toEqual([
      {
        probeId: 'cf-do-weur',
        region: 'weur',
        shardIndex: 0,
        error: 'cf-do-weur_unavailable',
      },
    ]);
    expect(summary.probed).toBe(REGIONAL_PROBES.length - 1);
  });
});

describe('loadDueProbeShardPlan', () => {
  const NOW = 1_000_000;

  function createPlanDb(): D1Database {
    const sql = new DatabaseSync(':memory:');
    sql.exec(`
      CREATE TABLE probes (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        is_enabled INTEGER NOT NULL DEFAULT 1
      );
      CREATE TABLE monitors (
        id INTEGER PRIMARY KEY,
        is_active INTEGER NOT NULL DEFAULT 1,
        probe_mode TEXT NOT NULL DEFAULT 'worker',
        probe_ids_json TEXT,
        interval_sec INTEGER NOT NULL DEFAULT 60
      );
      CREATE TABLE monitor_probe_state (
        monitor_id INTEGER NOT NULL,
        probe_id TEXT NOT NULL,
        last_checked_at INTEGER,
        PRIMARY KEY (monitor_id, probe_id)
      );
      CREATE TABLE monitor_state (
        monitor_id INTEGER PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'up'
      );
    `);
    sql.exec(`
      INSERT INTO probes (id, kind, is_enabled) VALUES ('cf-do-a', 'durable_object', 1);
      INSERT INTO probes (id, kind, is_enabled) VALUES ('cf-do-b', 'durable_object', 0);
      INSERT INTO probes (id, kind, is_enabled) VALUES ('edgeone-cn', 'edgeone', 1);

      INSERT INTO monitors (id, is_active, probe_mode, interval_sec) VALUES (1, 1, 'multi_region', 300);
      INSERT INTO monitors (id, is_active, probe_mode, interval_sec) VALUES (2, 1, 'multi_region', 3600);
      INSERT INTO monitors (id, is_active, probe_mode, interval_sec) VALUES (3, 0, 'multi_region', 60);
      INSERT INTO monitors (id, is_active, probe_mode, interval_sec) VALUES (4, 1, 'worker', 60);
      INSERT INTO monitors (id, is_active, probe_mode, interval_sec) VALUES (5, 1, 'multi_region', 60);
      INSERT INTO monitors (id, is_active, probe_mode, interval_sec) VALUES (6, 1, 'multi_region', 300);
      INSERT INTO monitors (id, is_active, probe_mode, interval_sec) VALUES (7, 1, 'multi_region', 300);
      INSERT INTO monitors (id, is_active, probe_mode, interval_sec) VALUES (8, 1, 'multi_region', 300);

      INSERT INTO monitor_probe_state (monitor_id, probe_id, last_checked_at) VALUES (1, 'cf-do-a', ${NOW - 299});
      INSERT INTO monitor_probe_state (monitor_id, probe_id, last_checked_at) VALUES (2, 'cf-do-a', ${NOW - 1000});
      INSERT INTO monitor_probe_state (monitor_id, probe_id, last_checked_at) VALUES (7, 'cf-do-a', NULL);
      INSERT INTO monitor_probe_state (monitor_id, probe_id, last_checked_at) VALUES (8, 'cf-do-a', ${NOW - 100});
      INSERT INTO monitor_probe_state (monitor_id, probe_id, last_checked_at) VALUES (8, 'cf-do-b', ${NOW - 4000});

      INSERT INTO monitor_state (monitor_id, status) VALUES (5, 'paused');
    `);
    return sqliteD1(sql);
  }

  it('plans exactly the shards with due, non-paused multi-region checks', async () => {
    const db = createPlanDb();

    const plan = await loadDueProbeShardPlan(db, 3, NOW);

    // id 6 (no state row) -> shard 0, id 7 (null last_checked_at) -> shard 1.
    // id 2 is not due yet; ids 1/3/4/5/8 are filtered out.
    expect([...plan.entries()]).toEqual([['cf-do-a', new Set([0, 1])]]);
  });

  it('collapses every due monitor onto shard 0 for a single-shard probe', async () => {
    const db = createPlanDb();

    const plan = await loadDueProbeShardPlan(db, 1, NOW);

    expect([...plan.entries()]).toEqual([['cf-do-a', new Set([0])]]);
  });
});
