import type { MonitorAnalyticsResponse, ProbeHistoryResponse } from '../api/types';
import {
  checkFaults,
  clipTimeBands,
  measuredLatency,
  outageFaults,
  probeFaults,
  subtractTimeBands,
  successfulLatencyRows,
  type FaultDetail,
  type TimeBand,
} from './latencyHistory';

export type ResponseSample = { time: number; value: number | null };
export type ResponseSeries = {
  id: string;
  label: string;
  color: string;
  samples: ResponseSample[];
  latestFailed?: boolean;
  aggregate?: 'bucket' | 'daily';
  latestValue?: number | null;
  latestAt?: number | undefined;
};

const COLORS = ['#7479ef', '#e3a34d', '#26b98c', '#a77ae2', '#389fda', '#dd81a3', '#47bfc3'];

export function mergeFaults(faults: FaultDetail[]): FaultDetail[] {
  const groups = new Map<string, FaultDetail[]>();
  for (const fault of faults) {
    const key = JSON.stringify([fault.kind, fault.source, fault.error]);
    const group = groups.get(key) ?? [];
    group.push(fault);
    groups.set(key, group);
  }
  return [...groups.values()]
    .flatMap((group) =>
      clipTimeBands(group, -Infinity, Infinity).map((band) => ({ ...group[0]!, ...band })),
    )
    .sort(
      (a, b) =>
        b.end - a.end ||
        b.start - a.start ||
        Number(b.kind === 'outage') - Number(a.kind === 'outage'),
    );
}

export function faultKey(fault: FaultDetail): string {
  return JSON.stringify([fault.kind, fault.source, fault.error, fault.start, fault.end]);
}

function withOutageBreaks(
  samples: ResponseSample[],
  bands: TimeBand[],
  start: number,
  end: number,
) {
  const rows = new Map(samples.map((sample) => [sample.time, sample]));
  for (const band of clipTimeBands(bands, start, end)) {
    for (const sample of samples) {
      if (sample.time >= band.start && sample.time < band.end)
        rows.set(sample.time, { ...sample, value: null });
    }
    rows.set(band.start, { time: band.start, value: null });
  }
  return [...rows.values()].sort((a, b) => a.time - b.time);
}

export function responseTimeModel({
  analytics,
  history,
  region = '',
  hiddenProbeIds = [],
  interval,
  latencyLabel,
  bucketLabel = latencyLabel,
  dailyLabel = latencyLabel,
}: {
  analytics?: MonitorAnalyticsResponse | undefined;
  history?: ProbeHistoryResponse | undefined;
  region?: string;
  hiddenProbeIds?: string[];
  interval: number;
  latencyLabel: string;
  bucketLabel?: string;
  dailyLabel?: string;
}) {
  const start = history?.start ?? analytics?.range_start_at ?? 0;
  const end = history?.end ?? analytics?.range_end_at ?? start + 1;
  const outages = clipTimeBands(analytics?.outage_intervals ?? [], start, end);
  const confirmed = outageFaults(outages, analytics?.outage_details ?? [], start, end);
  let series: ResponseSeries[] = [];
  let observations: FaultDetail[] = [];
  if (history) {
    const probes = history.probes
      .map((probe, index) => ({ probe, index }))
      .filter(({ probe }) => !region || probe.region === region);
    const activeProbes = probes.filter(({ probe }) => !hiddenProbeIds.includes(probe.probe_id));
    observations = probeFaults(
      history,
      (activeProbes.length ? activeProbes : probes).map(({ probe }) => probe.probe_id),
    );
    const first = Math.floor(start / history.bucket_seconds) * history.bucket_seconds;
    series = probes.map(({ probe, index }) => {
      const points = new Map(probe.points.map((point) => [point.checked_at, point]));
      const samples: ResponseSample[] = [];
      for (let bucket = first; bucket < end; bucket += history.bucket_seconds) {
        const point = points.get(bucket);
        samples.push({
          time: (Math.max(bucket, start) + Math.min(bucket + history.bucket_seconds, end)) / 2,
          value: point && point.checks_up > 0 ? measuredLatency(point.avg_latency_ms) : null,
        });
      }
      const latest = probe.points.reduce<(typeof probe.points)[number] | undefined>(
        (previous, point) =>
          !previous || point.checked_at > previous.checked_at ? point : previous,
        undefined,
      );
      return {
        id: probe.probe_id,
        label: probe.name,
        color: COLORS[index % COLORS.length]!,
        samples,
        latestAt: latest?.checked_at ?? undefined,
        latestValue: latest && latest.checks_up > 0 ? measuredLatency(latest.avg_latency_ms) : null,
        latestFailed: !!latest && latest.checks_down > 0 && latest.checks_up === 0,
      };
    });
  } else if (analytics && (analytics.range === '1h' || analytics.range === '24h')) {
    const samples = successfulLatencyRows(analytics.points, start, end, outages).map((row) => ({
      time: row.time,
      value: row.latency,
    }));
    const withGaps: ResponseSample[] = [];
    for (const sample of samples) {
      const previous = withGaps.at(-1);
      if (
        previous &&
        previous.value !== null &&
        sample.time - previous.time > Math.max(1, interval) * 1.8
      ) {
        withGaps.push({ time: (previous.time + sample.time) / 2, value: null });
      }
      withGaps.push(sample);
    }
    series = [
      { id: 'latency', label: latencyLabel, color: 'var(--color-up-strong)', samples: withGaps },
    ];
    observations = checkFaults(analytics.points, interval, start, end).flatMap((fault) =>
      subtractTimeBands([fault], outages).map((band) => ({ ...fault, ...band })),
    );
  } else if (analytics) {
    const detailed = analytics.response_history;
    const coverage = detailed ? Math.max(start, detailed.coverage_start) : end;
    if (detailed && detailed.points.length) {
      const step = detailed.bucket_seconds;
      const measured = detailed.points.map((point) => ({
        time: point.checked_at,
        value: measuredLatency(point.latency_ms),
      }));
      const samples: ResponseSample[] = [];
      for (const sample of measured) {
        const previous = samples.at(-1);
        if (
          previous &&
          previous.value !== null &&
          sample.time - previous.time > Math.max(interval, step) * 1.8
        )
          samples.push({ time: (previous.time + sample.time) / 2, value: null });
        samples.push(sample);
      }
      series.push({
        id: 'latency',
        label: interval < step ? bucketLabel : latencyLabel,
        color: 'var(--color-up-strong)',
        samples: withOutageBreaks(samples, outages, start, end),
        ...(interval < step ? { aggregate: 'bucket' as const } : {}),
      });
      observations = detailed.points
        .filter((point) => point.checks_down > 0)
        .flatMap((point) =>
          subtractTimeBands(
            clipTimeBands([{ start: point.bucket_at, end: point.bucket_at + step }], start, end),
            outages,
          ).map((band) => ({ ...band, kind: 'check' as const, error: point.failure_error })),
        );
    }
    // Only use daily rollups for complete days outside the retained detailed history.
    const days = new Map(analytics.daily.map((point) => [point.day_start_at, point]));
    const daily: ResponseSample[] = [];
    for (let day = Math.floor(start / 86400) * 86400; day < coverage; day += 86400) {
      const left = Math.max(day, start);
      const right = Math.min(day + 86400, end);
      if (right > coverage) break;
      const available = subtractTimeBands([{ start: left, end: right }], outages);
      const part = available.sort((a, b) => b.end - b.start - (a.end - a.start))[0];
      daily.push({
        time: part ? (part.start + part.end) / 2 : (left + right) / 2,
        value: part ? measuredLatency(days.get(day)?.avg_latency_ms) : null,
      });
    }
    if (daily.some((point) => point.value !== null)) {
      series.unshift({
        id: 'daily',
        label: dailyLabel,
        color: 'var(--color-up-strong)',
        aggregate: 'daily',
        samples: withOutageBreaks(daily, outages, start, end),
      });
    }
  }
  return {
    start,
    end: Math.max(start + 1, end),
    series,
    outages,
    failureBands: subtractTimeBands(clipTimeBands(observations, start, end), outages),
    faults: mergeFaults([...confirmed, ...observations]),
    outageSeconds: outages.reduce((sum, band) => sum + band.end - band.start, 0),
  };
}

export function latencyAxisScale(series: ResponseSeries[]) {
  let max = 0;
  for (const line of series)
    for (const sample of line.samples) max = Math.max(max, sample.value ?? 0);
  if (!max) return { max: 400, ticks: [0, 100, 200, 300, 400] };
  const rough = Math.max(1, max / 4);
  const magnitude = 10 ** Math.floor(Math.log10(rough));
  const candidates = [1, 2, 2.5, 5, 10].map((n) => n * magnitude);
  const step = Math.max(
    1,
    candidates.reduce((best, next) =>
      Math.abs(next - rough) < Math.abs(best - rough) ? next : best,
    ),
  );
  const count = Math.max(1, Math.ceil(max / step));
  return { max: count * step, ticks: Array.from({ length: count + 1 }, (_, i) => i * step) };
}

export function latencyAxisMax(series: ResponseSeries[]) {
  return latencyAxisScale(series).max;
}

export function responseSegments(samples: ResponseSample[]) {
  const segments: Array<Array<{ time: number; value: number }>> = [];
  let current: Array<{ time: number; value: number }> = [];
  for (const sample of samples) {
    if (sample.value === null) {
      if (current.length) segments.push(current);
      current = [];
    } else current.push({ time: sample.time, value: sample.value });
  }
  if (current.length) segments.push(current);
  return segments;
}

export function nearestResponseSample(
  samples: ResponseSample[],
  time: number,
): ResponseSample | undefined {
  let lo = 0;
  let hi = samples.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (samples[mid]!.time < time) lo = mid + 1;
    else hi = mid;
  }
  const before = samples[lo - 1];
  const after = samples[lo];
  if (!before) return after;
  if (!after) return before;
  return time - before.time <= after.time - time ? before : after;
}

export function responseTooltipPosition({
  x,
  y,
  width,
  height,
  tooltipWidth,
  tooltipHeight,
}: {
  x: number;
  y: number;
  width: number;
  height: number;
  tooltipWidth: number;
  tooltipHeight: number;
}) {
  const pad = 8;
  const gap = 16;
  const clamp = (value: number, extent: number, size: number) =>
    Math.max(pad, Math.min(value, extent - size - pad));
  const left = x + gap + tooltipWidth <= width - pad ? x + gap : x - gap - tooltipWidth;
  const top = y + 12 + tooltipHeight <= height - pad ? y + 12 : y - 12 - tooltipHeight;
  return { left: clamp(left, width, tooltipWidth), top: clamp(top, height, tooltipHeight) };
}
