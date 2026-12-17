import { describe, expect, it } from 'vitest';

import {
  syncPublicMonitorRuntimeMonitorState,
  type PublicMonitorRuntimeSnapshot,
} from '../src/public/monitor-runtime';
import { createFakeD1Database } from './helpers/fake-d1';

describe('public monitor runtime state sync', () => {
  it.each([
    ['paused', 'p'],
    ['unknown', 'x'],
  ] as const)(
    'updates the compact and full snapshots when a monitor becomes %s',
    async (status, code) => {
      const snapshot = {
        version: 1,
        generated_at: 100,
        day_start_at: 0,
        monitors: [
          {
            monitor_id: 1,
            created_at: 1,
            interval_sec: 60,
            range_start_at: 0,
            materialized_at: 100,
            last_checked_at: 90,
            last_status_code: 'u',
            last_outage_open: false,
            total_sec: 100,
            downtime_sec: 0,
            unknown_sec: 0,
            uptime_sec: 100,
            heartbeat_gap_sec: '',
            heartbeat_latency_ms: [20],
            heartbeat_status_codes: 'u',
          },
        ],
      } satisfies PublicMonitorRuntimeSnapshot;
      let writtenArgs: unknown[] | null = null;
      const db = createFakeD1Database([
        {
          match: 'from public_snapshots',
          first: (args) =>
            args[0] === 'monitor-runtime'
              ? {
                  generated_at: snapshot.generated_at,
                  updated_at: snapshot.generated_at,
                  body_json: JSON.stringify(snapshot),
                }
              : null,
        },
        {
          match: 'insert into public_snapshots',
          run: (args) => {
            writtenArgs = args;
            return { meta: { changes: 2 } };
          },
        },
      ]);

      const changed = await syncPublicMonitorRuntimeMonitorState(db, {
        monitorId: 1,
        status,
        lastCheckedAt: 90,
        now: 120,
      });

      expect(changed).toBe(true);
      expect(writtenArgs).not.toBeNull();
      const fullSnapshot = JSON.parse(writtenArgs?.[2] as string) as PublicMonitorRuntimeSnapshot;
      const totalsSnapshot = JSON.parse(writtenArgs?.[6] as string) as {
        monitors: Array<{ last_status_code: string; last_checked_at: number | null }>;
      };

      expect(fullSnapshot.monitors[0]).toMatchObject({
        last_checked_at: 90,
        last_status_code: code,
        last_outage_open: false,
        heartbeat_status_codes: 'u',
      });
      expect(totalsSnapshot.monitors[0]).toMatchObject({
        last_checked_at: 90,
        last_status_code: code,
        last_outage_open: false,
      });
    },
  );

  it('skips writes when the stored state already matches', async () => {
    const snapshot = {
      version: 1,
      generated_at: 100,
      day_start_at: 0,
      monitors: [
        {
          monitor_id: 1,
          created_at: 1,
          interval_sec: 60,
          range_start_at: 0,
          materialized_at: 100,
          last_checked_at: 90,
          last_status_code: 'p',
          last_outage_open: false,
          total_sec: 100,
          downtime_sec: 0,
          unknown_sec: 0,
          uptime_sec: 100,
          heartbeat_gap_sec: '',
          heartbeat_latency_ms: [20],
          heartbeat_status_codes: 'u',
        },
      ],
    } satisfies PublicMonitorRuntimeSnapshot;
    const db = createFakeD1Database([
      {
        match: 'from public_snapshots',
        first: () => ({
          generated_at: snapshot.generated_at,
          updated_at: snapshot.generated_at,
          body_json: JSON.stringify(snapshot),
        }),
      },
    ]);

    await expect(
      syncPublicMonitorRuntimeMonitorState(db, {
        monitorId: 1,
        status: 'paused',
        lastCheckedAt: 90,
        now: 120,
      }),
    ).resolves.toBe(false);
  });
});
