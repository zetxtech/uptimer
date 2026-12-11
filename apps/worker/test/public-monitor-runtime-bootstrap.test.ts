import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  computeTodayPartialUptimeBatch: vi.fn(),
  listHeartbeatsByMonitorId: vi.fn(),
}));

vi.mock('../src/public/data', () => ({
  computeTodayPartialUptimeBatch: mocks.computeTodayPartialUptimeBatch,
  listHeartbeatsByMonitorId: mocks.listHeartbeatsByMonitorId,
}));

import { rebuildPublicMonitorRuntimeSnapshot } from '../src/public/monitor-runtime-bootstrap';
import { createFakeD1Database } from './helpers/fake-d1';

describe('public monitor runtime bootstrap', () => {
  beforeEach(() => {
    mocks.computeTodayPartialUptimeBatch.mockResolvedValue(
      new Map([
        [
          1,
          {
            total_sec: 100,
            downtime_sec: 10,
            unknown_sec: 0,
            uptime_sec: 90,
          },
        ],
      ]),
    );
    mocks.listHeartbeatsByMonitorId.mockResolvedValue(
      new Map([
        [
          1,
          [{ checked_at: 150, latency_ms: 12, status: 'up' }],
        ],
      ]),
    );
  });

  it.each([
    ['paused', 'p', false],
    ['down', 'd', true],
  ] as const)(
    'uses current monitor state for %s monitors when heartbeat history lags',
    async (stateStatus, expectedStatusCode, expectedOutageOpen) => {
      const db = createFakeD1Database([
        {
          match: 'from monitors m',
          all: () => [
            {
              id: 1,
              interval_sec: 60,
              created_at: 100,
              state_status: stateStatus,
              last_checked_at: 200,
            },
          ],
        },
      ]);

      const snapshot = await rebuildPublicMonitorRuntimeSnapshot(db, 300);
      const entry = snapshot.monitors[0];

      expect(entry).toMatchObject({
        monitor_id: 1,
        last_checked_at: 200,
        last_status_code: expectedStatusCode,
        last_outage_open: expectedOutageOpen,
        heartbeat_status_codes: 'u',
      });
    },
  );

  it('uses the latest heartbeat when monitor state has no check timestamp or status', async () => {
    const db = createFakeD1Database([
      {
        match: 'from monitors m',
        all: () => [
          {
            id: 1,
            interval_sec: 60,
            created_at: 100,
            state_status: null,
            last_checked_at: null,
          },
        ],
      },
    ]);

    const snapshot = await rebuildPublicMonitorRuntimeSnapshot(db, 300);
    const entry = snapshot.monitors[0];

    expect(entry).toMatchObject({
      last_checked_at: 150,
      last_status_code: 'u',
      last_outage_open: false,
    });
  });
});
