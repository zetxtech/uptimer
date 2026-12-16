import { readFileSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../src/monitor/http', () => ({
  runHttpCheck: vi.fn(),
}));
vi.mock('../src/monitor/tcp', () => ({
  runTcpCheck: vi.fn(),
}));
vi.mock('../src/probes/core', () => ({
  resolveProbeById: vi.fn(),
  ingestProbeBatch: vi.fn(),
}));

import type { Env } from '../src/env';
import { runHttpCheck } from '../src/monitor/http';
import { ingestProbeBatch, resolveProbeById } from '../src/probes/core';
import { runWorkerOverseasProbe, WORKER_OVERSEAS_PROBE_ID } from '../src/probes/worker-probe';
import { createFakeD1Database } from './helpers/fake-d1';

const PROBE = {
  id: WORKER_OVERSEAS_PROBE_ID,
  name: 'Overseas (Worker cron)',
  kind: 'worker' as const,
  scope: 'overseas' as const,
  region: 'overseas',
  isRequired: true,
  configVersion: 1,
};

function monitorRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    name: 'API',
    type: 'http',
    target: 'https://example.com',
    interval_sec: 300,
    timeout_ms: 10_000,
    state_status: 'up',
    http_method: 'GET',
    http_headers_json: null,
    http_body: null,
    follow_redirects: 1,
    keep_cookies: 0,
    expected_status_json: null,
    forbidden_status_json: null,
    response_keyword: null,
    response_keyword_mode: null,
    response_forbidden_keyword: null,
    response_forbidden_keyword_mode: null,
    ...overrides,
  };
}

describe('worker overseas probe', () => {
  beforeEach(() => {
    vi.mocked(runHttpCheck).mockImplementation(async () => ({
      status: 'up' as const,
      latencyMs: 12,
      httpStatus: 200,
      error: null,
      attempts: 1,
    }));
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('is a no-op while its probe row is missing or disabled', async () => {
    vi.mocked(resolveProbeById).mockResolvedValue(null);
    const env = { DB: createFakeD1Database([]) } as Env;
    const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

    const result = await runWorkerOverseasProbe(env, ctx);

    expect(result).toMatchObject({ ok: false, reason: 'probe_not_registered' });
    expect(runHttpCheck).not.toHaveBeenCalled();
    expect(ingestProbeBatch).not.toHaveBeenCalled();
  });

  it('probes due monitors directly and reports them through the ingest pipeline', async () => {
    vi.mocked(resolveProbeById).mockResolvedValue(PROBE);
    vi.mocked(ingestProbeBatch).mockResolvedValue({
      duplicate: false,
      accepted: 1,
      deduplicated: 0,
      rejected: [],
      applied: [],
    });
    const now = Math.floor(Date.now() / 1000);
    const db = createFakeD1Database([
      {
        match: 'from monitors m',
        all: () => [monitorRow({ id: 1 }), monitorRow({ id: 2, state_status: 'paused' })],
      },
      {
        match: 'from monitor_probe_state',
        all: () => [{ monitor_id: 1, last_checked_at: now - 400 }],
      },
    ]);
    const env = { DB: db } as Env;
    const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

    const result = await runWorkerOverseasProbe(env, ctx);

    expect(runHttpCheck).toHaveBeenCalledTimes(1);
    expect(ingestProbeBatch).toHaveBeenCalledTimes(1);
    const call = vi.mocked(ingestProbeBatch).mock.calls[0]![0];
    expect(call.probe).toEqual(PROBE);
    expect(call.batchId).toMatch(/^worker-overseas-w-/);
    expect(call.results).toEqual([
      {
        monitor_id: 1,
        checked_at: expect.any(Number),
        status: 'up',
        latency_ms: 12,
        http_status: 200,
        error: null,
        attempts: 1,
      },
    ]);
    expect(result).toMatchObject({ ok: true, due: 1, probed: 1, accepted: 1 });
  });

  it('skips paused monitors and monitors that already reported within their interval', async () => {
    vi.mocked(resolveProbeById).mockResolvedValue(PROBE);
    const now = Math.floor(Date.now() / 1000);
    const db = createFakeD1Database([
      { match: 'from monitors m', all: () => [monitorRow({ id: 1 })] },
      {
        match: 'from monitor_probe_state',
        all: () => [{ monitor_id: 1, last_checked_at: now - 100 }],
      },
    ]);
    const env = { DB: db } as Env;
    const ctx = { waitUntil: vi.fn() } as unknown as ExecutionContext;

    const result = await runWorkerOverseasProbe(env, ctx);

    expect(runHttpCheck).not.toHaveBeenCalled();
    expect(ingestProbeBatch).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, due: 0, probed: 0 });
  });

  it('ships the worker probe through the default-coverage migration', () => {
    const migration = readFileSync(
      new URL('../migrations/0050_worker_overseas_probe_default.sql', import.meta.url),
      'utf8',
    );
    expect(migration).toContain(`'${WORKER_OVERSEAS_PROBE_ID}'`);
    expect(migration).toContain("'worker', 'overseas', 'overseas'");
  });
});
