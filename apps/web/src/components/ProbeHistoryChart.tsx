import { ResponseTimeFault, useResponseTimeFault } from './ResponseTimeFault';
import { outageFaults, type OutageDetail, probeFaults } from '../utils/latencyHistory';
import { OUTAGE_FILL, OUTAGE_OPACITY, FAILED_CHECK_OPACITY } from '../utils/responseTimeStyle';
import { useState } from 'react';
import {
  CartesianGrid,
  Line,
  LineChart,
  ReferenceArea,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import {
  clipTimeBands,
  failedProbeBands,
  subtractTimeBands,
  type TimeBand,
} from '../utils/latencyHistory';
import { ResponseTimeLegend, ResponseTimeLegendItem } from './ResponseTimeLegend';

import type { ProbeHistoryResponse } from '../api/types';
import { useI18n } from '../app/I18nContext';
import { formatDateTime } from '../utils/datetime';
import {
  buildProbeHistoryRows,
  probeHistoryLabel,
  type ProbeHistoryMetric,
} from '../utils/probeHistory';

/** Reference palette: primary, amber, green, violet, blue, red, cyan. */
const COLORS = ['#5b63d3', '#dd9c51', '#00af79', '#a579e9', '#4bb9e8', '#e0687d', '#55bfc1'];

export function ProbeHistoryChart({
  history,
  timeZone,
  latencyOnly = false,
  height = 240,
  region = '',
  initialMetric = 'latency',
  outages = [],
  outageDetails = [],
}: {
  history: ProbeHistoryResponse;
  timeZone: string;
  latencyOnly?: boolean;
  height?: number;
  region?: string;
  initialMetric?: ProbeHistoryMetric;
  outages?: TimeBand[];
  outageDetails?: OutageDetail[];
}) {
  const { t, locale } = useI18n();
  const [hidden, setHidden] = useState<string[]>([]);
  const [selectedMetric, setMetric] = useState<ProbeHistoryMetric>(initialMetric);
  const metric = latencyOnly ? 'latency' : selectedMetric;
  const series = history.probes
    .map((probe, index) => ({ probe, index }))
    .filter(({ probe }) => !region || probe.region === region);
  const axisColor = 'var(--color-text-secondary)';
  const visibleIds = series
    .filter(({ probe }) => !hidden.includes(probe.probe_id))
    .map(({ probe }) => probe.probe_id);
  const { fault, shapeFor } = useResponseTimeFault([
    ...outageFaults(outages, outageDetails, history.start, history.end),
    ...probeFaults(history, visibleIds),
  ]);

  if (series.length === 0 && !outages.length) {
    return (
      <p className="ui-chart-empty py-8 text-center text-sm text-ink-2">
        {t('probes.history_empty')}
      </p>
    );
  }

  const data = buildProbeHistoryRows(history, metric);
  const outageBands = clipTimeBands(outages, history.start, history.end);
  const rawFailedBands = failedProbeBands(
    history,
    series
      .filter(({ probe }) => !hidden.includes(probe.probe_id))
      .map(({ probe }) => probe.probe_id),
  );
  const failedBands = subtractTimeBands(rawFailedBands, outageBands);
  const showBands = metric === 'latency' && (outageBands.length > 0 || failedBands.length > 0);
  const hasLatency = series.some(
    ({ probe }) =>
      !hidden.includes(probe.probe_id) &&
      probe.points.some((point) =>
        metric === 'latency'
          ? point.checks_up > 0 && point.avg_latency_ms !== null
          : point.checks_up + point.checks_down > 0,
      ),
  );
  const formatTick = (timestamp: number) =>
    new Intl.DateTimeFormat(locale, {
      timeZone,
      ...(history.range === '1h' || history.range === '24h'
        ? { hour: '2-digit', minute: '2-digit' }
        : { month: 'short', day: 'numeric' }),
    }).format(new Date(timestamp * 1000));

  return (
    <div className="space-y-4">
      {history.truncated && (
        <p className="text-sm text-amber-700 dark:text-amber-300">
          {t('probes.history_truncated')}
        </p>
      )}
      {latencyOnly ? (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pt-3 text-xs text-ink-2">
          {series.map(({ probe, index }) => (
            <label key={probe.probe_id} className="inline-flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={!hidden.includes(probe.probe_id)}
                onChange={(event) =>
                  setHidden((previous) =>
                    event.target.checked
                      ? previous.filter((id) => id !== probe.probe_id)
                      : [...previous, probe.probe_id],
                  )
                }
              />
              <span
                aria-hidden
                className="h-2.5 w-2.5 rounded-full"
                style={{ backgroundColor: COLORS[index % COLORS.length] }}
              />
              {probeHistoryLabel(probe)}
            </label>
          ))}
        </div>
      ) : (
        <>
          <div
            className="ui-admin-metric-switch inline-flex rounded-lg border border-line p-1 dark:border-line"
            role="group"
            aria-label={t('probes.history_title')}
          >
            {(['latency', 'availability'] as const).map((option) => (
              <button
                key={option}
                type="button"
                aria-pressed={metric === option}
                onClick={() => setMetric(option)}
                className={
                  metric === option
                    ? 'rounded px-3 py-1 text-sm bg-surface text-white dark:bg-surface-2 dark:text-ink'
                    : 'rounded px-3 py-1 text-sm text-ink-2'
                }
              >
                {option === 'latency' ? t('probes.history_avg') : t('probes.history_availability')}
              </button>
            ))}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[500px] text-sm">
              <thead className="text-left text-xs text-ink-2 dark:text-ink-3">
                <tr>
                  <th className="py-2 pr-4">{t('probes.title')}</th>
                  <th className="py-2 pr-4">{t('probes.history_up')}</th>
                  <th className="py-2 pr-4">{t('probes.history_down')}</th>
                  <th className="py-2">{t('probes.history_unknown')}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-line">
                {series.map(({ probe, index }) => {
                  const counts = probe.points.reduce(
                    (total, point) => ({
                      up: total.up + point.checks_up,
                      down: total.down + point.checks_down,
                      unknown: total.unknown + point.checks_unknown,
                    }),
                    { up: 0, down: 0, unknown: 0 },
                  );
                  return (
                    <tr key={probe.probe_id}>
                      <td className="py-2 pr-4">
                        <label className="inline-flex items-center gap-2">
                          <input
                            type="checkbox"
                            checked={!hidden.includes(probe.probe_id)}
                            onChange={(event) =>
                              setHidden((previous) =>
                                event.target.checked
                                  ? previous.filter((id) => id !== probe.probe_id)
                                  : [...previous, probe.probe_id],
                              )
                            }
                          />
                          <span
                            className="h-2.5 w-2.5 shrink-0 rounded-full"
                            style={{ backgroundColor: COLORS[index % COLORS.length] }}
                          />
                          <span>{probeHistoryLabel(probe)}</span>
                        </label>
                      </td>
                      <td className="py-2 pr-4 tabular-nums">{counts.up}</td>
                      <td className="py-2 pr-4 tabular-nums">{counts.down}</td>
                      <td className="py-2 tabular-nums">{counts.unknown}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </>
      )}
      {showBands && (
        <ResponseTimeLegend>
          {outageBands.length > 0 && (
            <ResponseTimeLegendItem
              label={t('response_time.outage_period')}
              color="color-mix(in srgb, var(--color-down) 22%, transparent)"
              band
            />
          )}
          {failedBands.length > 0 && (
            <ResponseTimeLegendItem
              label={t('response_time.failed_probe_period')}
              color="color-mix(in srgb, var(--color-down) 10%, transparent)"
              band
            />
          )}
          {!hasLatency && <span>{t('common.no_latency_data')}</span>}
        </ResponseTimeLegend>
      )}
      {hasLatency || showBands ? (
        <ResponsiveContainer width="100%" height={height}>
          <LineChart
            data={data}
            margin={{ top: 8, right: 12, bottom: 4, left: 0 }}
            accessibilityLayer
          >
            <CartesianGrid stroke="var(--color-border)" strokeOpacity={0.55} vertical={false} />
            <XAxis
              dataKey="time"
              type="number"
              domain={[history.start, history.end]}
              allowDataOverflow
              tickFormatter={formatTick}
              tick={{ fontSize: 12, fill: axisColor }}
              stroke={axisColor}
            />
            <YAxis
              width={55}
              domain={metric === 'availability' ? [0, 100] : [0, hasLatency ? 'auto' : 1000]}
              tick={{ fontSize: 12, fill: axisColor }}
              stroke={axisColor}
              tickFormatter={(value) =>
                metric === 'latency' && !hasLatency
                  ? ''
                  : `${value}${metric === 'latency' ? 'ms' : '%'}`
              }
            />
            {metric === 'latency' &&
              failedBands.map((band) => (
                <ReferenceArea
                  key={`check-${band.start}`}
                  className="ui-latency-check-band"
                  x1={band.start}
                  x2={band.end}
                  fill={OUTAGE_FILL}
                  fillOpacity={FAILED_CHECK_OPACITY}
                  stroke="none"
                  shape={shapeFor(band)}
                  ifOverflow="hidden"
                />
              ))}
            {metric === 'latency' &&
              outageBands.map((band) => (
                <ReferenceArea
                  key={`outage-${band.start}`}
                  className="ui-latency-outage-band"
                  x1={band.start}
                  x2={band.end}
                  fill={OUTAGE_FILL}
                  fillOpacity={OUTAGE_OPACITY}
                  stroke="none"
                  shape={shapeFor(band)}
                  ifOverflow="hidden"
                />
              ))}
            <Tooltip
              labelFormatter={(value) => formatDateTime(Number(value), timeZone, locale)}
              formatter={(value: number, name: string) => [
                `${value}${metric === 'latency' ? 'ms' : '%'}`,
                name,
              ]}
              contentStyle={{
                backgroundColor: 'var(--color-card)',
                borderColor: 'var(--color-border)',
                borderRadius: '0.5rem',
                color: 'var(--color-text-primary)',
              }}
            />
            {series.map(({ probe, index }) => (
              <Line
                key={probe.probe_id}
                name={probeHistoryLabel(probe)}
                dataKey={`probe_${index}`}
                stroke={COLORS[index % COLORS.length]}
                strokeWidth={2}
                dot={
                  probe.points.length <= 48 ||
                  (metric === 'latency' &&
                    probe.points.filter((point) => point.avg_latency_ms !== null).length <
                      data.length * 0.75)
                    ? { r: 2 }
                    : false
                }
                connectNulls={false}
                hide={hidden.includes(probe.probe_id)}
                isAnimationActive={false}
              />
            ))}
          </LineChart>
        </ResponsiveContainer>
      ) : (
        <p
          className="ui-chart-empty flex items-center justify-center text-sm text-ink-2"
          style={{ height }}
        >
          {metric === 'latency' ? t('common.no_latency_data') : t('common.no_data')}
        </p>
      )}
      {metric === 'latency' && <ResponseTimeFault fault={fault} timeZone={timeZone} />}
    </div>
  );
}
