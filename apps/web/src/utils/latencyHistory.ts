import type { LatencyPoint, MonitorAnalyticsDayPoint } from '../api/types';

export function measuredLatency(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function buildLatencyRows(points: LatencyPoint[]) {
  return points.map((point) => {
    const latency = measuredLatency(point.latency_ms);
    return {
      time: point.checked_at,
      latency: point.status === 'up' ? latency : null,
      failed_latency: point.status === 'down' ? latency : null,
    };
  });
}

export function buildDailyLatencyRows(points: MonitorAnalyticsDayPoint[]) {
  return points.map((point) => ({
    day: point.day_start_at,
    p50_latency_ms: measuredLatency(point.p50_latency_ms),
    p95_latency_ms: measuredLatency(point.p95_latency_ms),
    avg_failed_latency_ms: measuredLatency(point.avg_failed_latency_ms),
  }));
}

export function defaultResponseTimeRange(intervalSeconds: number): '24h' | '7d' {
  return intervalSeconds >= 43200 ? '7d' : '24h';
}
