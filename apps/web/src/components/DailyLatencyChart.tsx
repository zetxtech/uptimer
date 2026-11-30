import { ResponseTimeFault, useResponseTimeFault } from './ResponseTimeFault';
import { outageFaults, type OutageDetail } from '../utils/latencyHistory';
import { OUTAGE_FILL, OUTAGE_OPACITY } from '../utils/responseTimeStyle';
import {
  CartesianGrid,
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  ReferenceArea,
} from 'recharts';
import type { MonitorAnalyticsDayPoint } from '../api/types';
import { useI18n } from '../app/I18nContext';
import { buildDailyLatencyRows, clipTimeBands, type TimeBand } from '../utils/latencyHistory';
import { ResponseTimeLegend, ResponseTimeLegendItem } from './ResponseTimeLegend';

interface DailyLatencyChartProps {
  points: MonitorAnalyticsDayPoint[];
  start: number;
  end: number;
  outages?: TimeBand[];
  outageDetails?: OutageDetail[];
  height?: number;
  timeZone?: string;
}

export function DailyLatencyChart({
  points,
  start,
  end,
  outages = [],
  outageDetails = [],
  height = 220,
  timeZone = 'UTC',
}: DailyLatencyChartProps) {
  const { t, locale } = useI18n();
  const outageBands = clipTimeBands(outages, start, end);
  const rawData = buildDailyLatencyRows(points);
  const hasSuccessfulLatency = rawData.some(
    (point) => point.p50_latency_ms !== null || point.p95_latency_ms !== null,
  );
  const hasLatency = hasSuccessfulLatency;
  const { fault, shapeFor } = useResponseTimeFault(
    outageFaults(outages, outageDetails, start, end),
  );
  const data = rawData.map((point) => ({
    p50_latency_ms: point.p50_latency_ms,
    p95_latency_ms: point.p95_latency_ms,
    time: (Math.max(point.day, start) + Math.min(point.day + 86400, end)) / 2,
  }));
  const axisColor = 'var(--color-text-secondary)';
  const p50Color = 'var(--color-up)';
  const p95Color = 'var(--color-maintenance)';
  const formatDay = (timestamp: number) =>
    new Intl.DateTimeFormat(locale, { timeZone: 'UTC', month: '2-digit', day: '2-digit' }).format(
      new Date(timestamp * 1000),
    );
  if (!hasLatency && !outageBands.length) {
    return (
      <div
        className="ui-chart-empty flex items-center justify-center text-ink-2"
        style={{ height }}
      >
        {t('common.no_latency_data')}
      </div>
    );
  }
  return (
    <div>
      <ResponseTimeLegend>
        {hasSuccessfulLatency && (
          <>
            <ResponseTimeLegendItem label="P50" color={p50Color} />
            <ResponseTimeLegendItem label="P95" color={p95Color} />
          </>
        )}
        {outageBands.length > 0 && (
          <ResponseTimeLegendItem
            label={t('response_time.outage_period')}
            color="color-mix(in srgb, var(--color-down) 22%, transparent)"
            band
          />
        )}
        {!hasLatency && <span>{t('common.no_latency_data')}</span>}
      </ResponseTimeLegend>
      <ResponsiveContainer width="100%" height={height}>
        <LineChart data={data} margin={{ top: 8, right: 20, bottom: 5, left: 0 }}>
          <CartesianGrid stroke="var(--color-border)" strokeOpacity={0.55} vertical={false} />
          <XAxis
            dataKey="time"
            type="number"
            domain={[start, end]}
            allowDataOverflow
            tickFormatter={formatDay}
            tick={{ fontSize: 12, fill: axisColor }}
            stroke={axisColor}
          />
          <YAxis
            domain={[0, hasLatency ? 'auto' : 1000]}
            tick={{ fontSize: 12, fill: axisColor }}
            stroke={axisColor}
            tickFormatter={(v) => (hasLatency ? `${v}ms` : '')}
          />
          {outageBands.map((band) => (
            <ReferenceArea
              key={band.start}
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
            labelFormatter={(v) => formatDay(Number(v))}
            formatter={(value: number, name) => [
              `${value}ms`,
              name === 'p50_latency_ms' ? 'P50' : 'P95',
            ]}
            contentStyle={{
              backgroundColor: 'var(--color-card)',
              borderColor: 'var(--color-border)',
              borderRadius: '0.5rem',
              color: 'var(--color-text-primary)',
            }}
          />
          {hasSuccessfulLatency && (
            <>
              <Line
                type="linear"
                dataKey="p95_latency_ms"
                stroke={p95Color}
                strokeWidth={2}
                dot={{ r: 2.5 }}
                connectNulls={false}
                isAnimationActive={false}
              />
              <Line
                type="linear"
                dataKey="p50_latency_ms"
                stroke={p50Color}
                strokeWidth={2}
                dot={{ r: 2.5 }}
                connectNulls={false}
                isAnimationActive={false}
              />
            </>
          )}
        </LineChart>
      </ResponsiveContainer>
      <ResponseTimeFault fault={fault} timeZone={timeZone} />
    </div>
  );
}
