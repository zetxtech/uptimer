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

export type OutageDetail = TimeBand & { error: string | null };
export type FaultDetail = OutageDetail & {
  kind: 'outage' | 'check' | 'probe';
  source?: string;
};

export function successfulLatencyRows(
  points: LatencyPoint[],
  start: number,
  end: number,
  outages: TimeBand[] = [],
) {
  const bands = clipTimeBands(outages, start, end);
  const rows = new Map<number, { time: number; latency: number | null }>();
  for (const point of points) {
    if (point.checked_at < start || point.checked_at > end) continue;
    const down = bands.some(
      (band) => point.checked_at >= band.start && point.checked_at < band.end,
    );
    rows.set(point.checked_at, {
      time: point.checked_at,
      latency: point.status === 'up' && !down ? measuredLatency(point.latency_ms) : null,
    });
  }
  for (const band of bands) rows.set(band.start, { time: band.start, latency: null });
  return [...rows.values()].sort((a, b) => a.time - b.time);
}

export function outageFaults(
  bands: TimeBand[],
  details: OutageDetail[],
  start: number,
  end: number,
): FaultDetail[] {
  const source = details.length ? details : bands.map((band) => ({ ...band, error: null }));
  return source.flatMap((detail) =>
    clipTimeBands([detail], start, end).map((band) => ({
      ...band,
      error: detail.error,
      kind: 'outage' as const,
    })),
  );
}

export function checkFaults(
  points: LatencyPoint[],
  interval: number,
  start: number,
  end: number,
): FaultDetail[] {
  const sorted = [...points].sort((a, b) => a.checked_at - b.checked_at);
  return sorted.flatMap((point, i) =>
    point.status === 'down'
      ? clipTimeBands(
          [
            {
              start: point.checked_at,
              end: Math.min(
                point.checked_at + Math.max(1, interval),
                sorted[i + 1]?.checked_at ?? end,
              ),
            },
          ],
          start,
          end,
        ).map((band) => ({ ...band, kind: 'check' as const, error: point.error ?? null }))
      : [],
  );
}

export function probeFaults(history: ProbeHistoryResponse, visibleIds: string[]): FaultDetail[] {
  return history.probes
    .filter((probe) => visibleIds.includes(probe.probe_id))
    .flatMap((probe) =>
      probe.points
        .filter((point) => point.checks_down > 0)
        .flatMap((point) =>
          clipTimeBands(
            [{ start: point.checked_at, end: point.checked_at + history.bucket_seconds }],
            history.start,
            history.end,
          ).map((band) => ({
            ...band,
            kind: 'probe' as const,
            error: point.failure_error ?? null,
            source: probe.name,
          })),
        ),
    );
}

export function selectFault(details: FaultDetail[], at: number | null): FaultDetail | undefined {
  const eligible =
    at === null ? details : details.filter((detail) => at >= detail.start && at < detail.end);
  return [...eligible].sort(
    (a, b) =>
      (at !== null ? Number(b.kind === 'outage') - Number(a.kind === 'outage') : 0) ||
      b.end - a.end ||
      b.start - a.start ||
      Number(!!b.error) - Number(!!a.error),
  )[0];
}
