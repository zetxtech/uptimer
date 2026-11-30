import type { ProbeHistoryResponse } from '../api/types';

export type ProbeHistoryMetric = 'latency' | 'availability';

export function buildProbeHistoryRows(history: ProbeHistoryResponse, metric: ProbeHistoryMetric) {
  const times = new Map<number, Record<string, number | null>>();
  const start = Math.floor(history.start / history.bucket_seconds) * history.bucket_seconds;
  for (let time = start; time <= history.end; time += history.bucket_seconds) {
    times.set(time, { time });
  }
  history.probes.forEach((probe, index) => {
    const key = `probe_${index}`;
    for (const row of times.values()) row[key] = null;
    for (const point of probe.points) {
      const row = times.get(point.checked_at);
      if (!row) continue;
      const known = point.checks_up + point.checks_down;
      row[key] =
        metric === 'latency'
          ? point.checks_up > 0
            ? point.avg_latency_ms
            : null
          : known > 0
            ? Math.round((point.checks_up / known) * 1000) / 10
            : null;
    }
  });
  return [...times.values()];
}

export function probeHistoryLabel(probe: ProbeHistoryResponse['probes'][number]) {
  return probe.region ? `${probe.name} · ${probe.region}` : probe.name;
}
