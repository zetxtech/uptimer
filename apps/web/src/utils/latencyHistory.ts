import type { LatencyPoint, MonitorAnalyticsDayPoint, ProbeHistoryResponse } from '../api/types';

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

export type TimeBand = { start: number; end: number };

export function clipTimeBands(bands: TimeBand[], start: number, end: number): TimeBand[] {
  const clipped = bands
    .map((band) => ({ start: Math.max(band.start, start), end: Math.min(band.end, end) }))
    .filter(
      (band) => Number.isFinite(band.start) && Number.isFinite(band.end) && band.end > band.start,
    )
    .sort((a, b) => a.start - b.start);
  const merged: TimeBand[] = [];
  for (const band of clipped) {
    const previous = merged.at(-1);
    if (previous && band.start <= previous.end) previous.end = Math.max(previous.end, band.end);
    else merged.push(band);
  }
  return merged;
}

export function failedCheckBands(
  points: LatencyPoint[],
  interval: number,
  start: number,
  end: number,
) {
  const sorted = [...points].sort((a, b) => a.checked_at - b.checked_at);
  return clipTimeBands(
    sorted.flatMap((point, i) =>
      point.status === 'down'
        ? [
            {
              start: point.checked_at,
              end: Math.min(
                point.checked_at + Math.max(1, interval),
                sorted[i + 1]?.checked_at ?? end,
              ),
            },
          ]
        : [],
    ),
    start,
    end,
  );
}

export function failedProbeBands(history: ProbeHistoryResponse, visibleIds: string[]) {
  return clipTimeBands(
    history.probes
      .filter((probe) => visibleIds.includes(probe.probe_id))
      .flatMap((probe) =>
        probe.points
          .filter((point) => point.checks_down > 0)
          .map((point) => ({
            start: point.checked_at,
            end: point.checked_at + history.bucket_seconds,
          })),
      ),
    history.start,
    history.end,
  );
}

export function subtractTimeBands(bands: TimeBand[], excluded: TimeBand[]): TimeBand[] {
  return bands.flatMap((band) => {
    let remaining = [band];
    for (const other of excluded) {
      remaining = remaining.flatMap((part) => {
        if (other.end <= part.start || other.start >= part.end) return [part];
        return [
          { start: part.start, end: Math.min(part.end, other.start) },
          { start: Math.max(part.start, other.end), end: part.end },
        ].filter((part) => part.end > part.start);
      });
    }
    return remaining;
  });
}
