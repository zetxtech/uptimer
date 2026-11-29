import { describe, expect, it } from 'vitest';

import type { ProbeHistoryResponse } from '../../web/src/api/types';
import { buildProbeHistoryRows, probeHistoryLabel } from '../../web/src/utils/probeHistory';

describe('probe history chart', () => {
  it.each([
    ['1h', 60],
    ['24h', 300],
    ['7d', 3600],
    ['30d', 14400],
    ['90d', 43200],
  ] as const)(
    'keeps individual probe latencies and missing checks separate for %s',
    (range, bucket) => {
      const start = 180000 * bucket;
      const history: ProbeHistoryResponse = {
        monitor_id: 1,
        range,
        start: start + 1,
        end: start + 2 * bucket,
        bucket_seconds: bucket,
        truncated: false,
        probes: [
          {
            probe_id: 'cn',
            name: 'Mainland',
            scope: 'domestic',
            region: 'cn',
            points: [
              {
                checked_at: start,
                avg_latency_ms: 80,
                checks_up: 2,
                checks_down: 0,
                checks_unknown: 0,
              },
              {
                checked_at: start + bucket,
                avg_latency_ms: null,
                checks_up: 0,
                checks_down: 1,
                checks_unknown: 0,
              },
            ],
          },
          {
            probe_id: 'overseas',
            name: 'Overseas',
            scope: 'overseas',
            region: 'global',
            points: [
              {
                checked_at: start,
                avg_latency_ms: 260,
                checks_up: 1,
                checks_down: 0,
                checks_unknown: 0,
              },
              {
                checked_at: start + 2 * bucket,
                avg_latency_ms: 310,
                checks_up: 1,
                checks_down: 0,
                checks_unknown: 0,
              },
            ],
          },
          {
            probe_id: 'cn-2',
            name: 'Second Mainland',
            scope: 'domestic',
            region: 'cn',
            points: [
              {
                checked_at: start,
                avg_latency_ms: 110,
                checks_up: 1,
                checks_down: 0,
                checks_unknown: 0,
              },
            ],
          },
        ],
      };
      expect(buildProbeHistoryRows(history, 'latency')).toEqual([
        { time: start, probe_0: 80, probe_1: 260, probe_2: 110 },
        { time: start + bucket, probe_0: null, probe_1: null, probe_2: null },
        { time: start + 2 * bucket, probe_0: null, probe_1: 310, probe_2: null },
      ]);
      expect(buildProbeHistoryRows(history, 'availability')[1]).toEqual({
        time: start + bucket,
        probe_0: 0,
        probe_1: null,
        probe_2: null,
      });
      expect(history.probes.map(probeHistoryLabel)).toEqual([
        'Mainland · cn',
        'Overseas · global',
        'Second Mainland · cn',
      ]);
    },
  );
});
