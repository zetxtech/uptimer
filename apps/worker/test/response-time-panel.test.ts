import { describe, expect, it } from 'vitest';
import type { MonitorAnalyticsResponse, ProbeHistoryResponse } from '../../web/src/api/types';
import {
  latencyAxisMax,
  latencyAxisScale,
  nearestResponseSample,
  responseTooltipPosition,
  mergeFaults,
  responseSegments,
  responseTimeModel,
} from '../../web/src/utils/responseTimeModel';

const analytics = (partial: Partial<MonitorAnalyticsResponse>) =>
  ({
    monitor: { id: 1, name: 'API', type: 'http' },
    range: '24h',
    range_start_at: 0,
    range_end_at: 900,
    total_sec: 900,
    downtime_sec: 0,
    unknown_sec: 0,
    uptime_sec: 900,
    uptime_pct: 100,
    unknown_pct: 0,
    avg_latency_ms: null,
    p50_latency_ms: null,
    p95_latency_ms: null,
    checks: { total: 0, up: 0, down: 0, unknown: 0, maintenance: 0 },
    points: [],
    daily: [],
    ...partial,
  }) as MonitorAnalyticsResponse;

describe('response time panel', () => {
  it('snaps to real check times without skipping a missing or failed sample', () => {
    const samples = [
      { time: 100, value: 35 },
      { time: 200, value: null },
      { time: 300, value: 250 },
    ];
    expect(nearestResponseSample(samples, 110)).toEqual(samples[0]);
    expect(nearestResponseSample(samples, 195)).toEqual(samples[1]);
    expect(nearestResponseSample(samples, 280)).toEqual(samples[2]);
    expect(nearestResponseSample([], 100)).toBeUndefined();
  });

  it('places the tooltip beside the hovered point, flipping and clamping at plot edges', () => {
    const dimensions = { width: 900, height: 444, tooltipWidth: 264, tooltipHeight: 135 };
    expect(responseTooltipPosition({ ...dimensions, x: 100, y: 100 })).toEqual({
      left: 116,
      top: 112,
    });
    expect(responseTooltipPosition({ ...dimensions, x: 850, y: 420 })).toEqual({
      left: 570,
      top: 273,
    });
    expect(
      responseTooltipPosition({
        width: 280,
        height: 292,
        tooltipWidth: 264,
        tooltipHeight: 280,
        x: 150,
        y: 270,
      }),
    ).toEqual({ left: 8, top: 8 });
  });

  it('retains a useful axis even if no successful response has been measured', () => {
    expect(latencyAxisScale([])).toEqual({ max: 400, ticks: [0, 100, 200, 300, 400] });
    expect(
      latencyAxisScale([
        { id: 'total', label: 'Latency', color: 'green', samples: [{ time: 1, value: null }] },
      ]),
    ).toEqual({ max: 400, ticks: [0, 100, 200, 300, 400] });
  });
  it('uses tightly fitted readable axis ticks for latency spikes', () => {
    expect(
      latencyAxisScale([
        { id: 'total', label: 'Latency', color: 'green', samples: [{ time: 1, value: 365 }] },
      ]),
    ).toEqual({ max: 400, ticks: [0, 100, 200, 300, 400] });
  });

  it('breaks lines across missing checks and confirmed outages; never plots failed timings', () => {
    const model = responseTimeModel({
      analytics: analytics({
        points: [
          { checked_at: 30, status: 'up', latency_ms: 100 },
          { checked_at: 90, status: 'up', latency_ms: 200 },
          { checked_at: 270, status: 'up', latency_ms: 300 },
          { checked_at: 330, status: 'down', latency_ms: 5000, error: 'HTTP 500' },
          { checked_at: 390, status: 'up', latency_ms: 400 },
          { checked_at: 450, status: 'up', latency_ms: 250 },
          { checked_at: 510, status: 'up', latency_ms: 250 },
        ],
        outage_intervals: [{ start: 320, end: 430 }],
        outage_details: [{ start: 320, end: 430, error: 'HTTP 503' }],
      }),
      interval: 60,
      latencyLabel: 'Response time',
    });
    expect(
      responseSegments(model.series[0]!.samples).map((segment) =>
        segment.map((point) => point.value),
      ),
    ).toEqual([[100, 200], [300], [250, 250]]);
    expect(model.outageSeconds).toBe(110);
    expect(model.faults).toEqual([{ start: 320, end: 430, error: 'HTTP 503', kind: 'outage' }]);
    expect(latencyAxisMax(model.series)).toBeGreaterThanOrEqual(300);
    expect(latencyAxisMax(model.series)).toBeLessThan(5000);
  });

  it('retains detailed weekly checks without substituting daily percentiles or plotting failed measurements', () => {
    const model = responseTimeModel({
      analytics: analytics({
        range: '7d',
        range_start_at: 0,
        range_end_at: 172800,
        daily: [
          { day_start_at: 0, avg_latency_ms: 135, p50_latency_ms: 110, p95_latency_ms: 160 },
          { day_start_at: 86400, avg_latency_ms: 999, p50_latency_ms: 990, p95_latency_ms: 1000 },
        ] as MonitorAnalyticsResponse['daily'],
        response_history: {
          bucket_seconds: 300,
          coverage_start: 86400,
          points: [
            {
              bucket_at: 86400,
              checked_at: 86400,
              measured_at: 86400,
              latency_ms: 100,
              checks_down: 0,
              failure_error: null,
            },
            {
              bucket_at: 86700,
              checked_at: 86700,
              measured_at: 86700,
              latency_ms: 380,
              checks_down: 0,
              failure_error: null,
            },
            {
              bucket_at: 87000,
              checked_at: 87000,
              measured_at: null,
              latency_ms: null,
              checks_down: 1,
              failure_error: 'HTTP 500',
            },
            {
              bucket_at: 87300,
              checked_at: 87300,
              measured_at: 87300,
              latency_ms: 90,
              checks_down: 0,
              failure_error: null,
            },
          ],
        },
        outage_intervals: [{ start: 87000, end: 87300 }],
        outage_details: [{ start: 87000, end: 87300, error: 'HTTP 500' }],
      }),
      interval: 300,
      latencyLabel: 'Response time',
      dailyLabel: 'Historical daily average',
    });
    expect(model.series.map((line) => line.label)).toEqual([
      'Historical daily average',
      'Response time',
    ]);
    expect(
      responseSegments(model.series[0]!.samples)
        .flat()
        .map((p) => p.value),
    ).toEqual([135]);
    expect(
      responseSegments(model.series[1]!.samples).map((segment) => segment.map((p) => p.value)),
    ).toEqual([[100, 380], [90]]);
    expect(model.outageSeconds).toBe(300);
  });

  it('preserves the successful probe when another fails and filters probe failure records', () => {
    const history: ProbeHistoryResponse = {
      monitor_id: 1,
      range: '1h',
      start: 0,
      end: 180,
      bucket_seconds: 60,
      truncated: false,
      probes: [
        {
          probe_id: 'cn',
          name: 'China',
          region: 'cn',
          scope: 'domestic',
          points: [
            { checked_at: 0, avg_latency_ms: 100, checks_up: 1, checks_down: 0, checks_unknown: 0 },
            {
              checked_at: 60,
              avg_latency_ms: null,
              checks_up: 0,
              checks_down: 0,
              checks_unknown: 1,
            },
          ],
        },
        {
          probe_id: 'us',
          name: 'US',
          region: 'us',
          scope: 'overseas',
          points: [
            {
              checked_at: 0,
              avg_latency_ms: 5000,
              checks_up: 0,
              checks_down: 1,
              checks_unknown: 0,
              failure_error: 'Timeout',
            },
            {
              checked_at: 60,
              avg_latency_ms: null,
              checks_up: 0,
              checks_down: 1,
              checks_unknown: 0,
              failure_error: 'Timeout',
            },
          ],
        },
      ],
    };
    const model = responseTimeModel({ history, interval: 60, latencyLabel: 'Latency' });
    expect(model.series.map((line) => line.latestValue)).toEqual([null, null]);
    expect(model.series[1]?.latestFailed).toBe(true);
    expect(responseSegments(model.series[1]!.samples)).toEqual([]);
    expect(model.faults).toEqual([
      { start: 0, end: 120, error: 'Timeout', source: 'US', kind: 'probe' },
    ]);
    expect(
      responseTimeModel({ history, hiddenProbeIds: ['us'], interval: 60, latencyLabel: 'Latency' })
        .faults,
    ).toEqual([]);
    expect(
      responseTimeModel({
        history,
        region: 'cn',
        interval: 60,
        latencyLabel: 'Latency',
      }).series.map((line) => line.id),
    ).toEqual(['cn']);
  });

  it('merges adjacent observations with the same reason, not distinct reasons or sources', () => {
    expect(
      mergeFaults([
        { start: 0, end: 60, kind: 'probe', source: 'CN', error: 'Timeout' },
        { start: 60, end: 120, kind: 'probe', source: 'CN', error: 'Timeout' },
        { start: 120, end: 180, kind: 'probe', source: 'CN', error: 'HTTP 500' },
        { start: 60, end: 120, kind: 'probe', source: 'US', error: 'Timeout' },
      ]),
    ).toEqual([
      { start: 120, end: 180, kind: 'probe', source: 'CN', error: 'HTTP 500' },
      { start: 60, end: 120, kind: 'probe', source: 'US', error: 'Timeout' },
      { start: 0, end: 120, kind: 'probe', source: 'CN', error: 'Timeout' },
    ]);
  });
});
