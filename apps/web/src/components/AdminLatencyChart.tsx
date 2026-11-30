import { ResponseTimeFault, useResponseTimeFault } from './ResponseTimeFault';
import {
  outageFaults,
  type OutageDetail,
  successfulLatencyRows,
  checkFaults,
} from '../utils/latencyHistory';
import { OUTAGE_FILL, OUTAGE_OPACITY, FAILED_CHECK_OPACITY } from '../utils/responseTimeStyle';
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
import type { LatencyPoint } from '../api/types';
import { useI18n } from '../app/I18nContext';
import {
  clipTimeBands,
  failedCheckBands,
  subtractTimeBands,
  type TimeBand,
} from '../utils/latencyHistory';
import { ResponseTimeLegend, ResponseTimeLegendItem } from './ResponseTimeLegend';

interface LatencyChartProps {
  points: LatencyPoint[];
  start: number;
  end: number;
  interval: number;
  outages?: TimeBand[];
  outageDetails?: OutageDetail[];
  height?: number;
  timeZone?: string;
}

export function AdminLatencyChart({
  points,
  start,
  end,
  interval,
  outages = [],
  outageDetails = [],
  height = 200,
  timeZone = 'UTC',
}: LatencyChartProps) {
  const { t, locale } = useI18n();
  const outageBands = clipTimeBands(outages, start, end);
  const failedBands = subtractTimeBands(
    failedCheckBands(points, interval, start, end),
    outageBands,
  );
  const data = successfulLatencyRows(points, start, end, outageBands);
  const { fault, shapeFor } = useResponseTimeFault([
    ...outageFaults(outages, outageDetails, start, end),
    ...checkFaults(points, interval, start, end),
  ]);
  const count = data.filter((point) => point.latency !== null).length;
  const hasBands = outageBands.length > 0 || failedBands.length > 0;
  const axisColor = 'var(--color-text-secondary)';
  const lineColor = 'var(--color-up)';
  const formatTime = (timestamp: number) =>
    new Intl.DateTimeFormat(locale, { timeZone, hour: '2-digit', minute: '2-digit' }).format(
      new Date(timestamp * 1000),
    );
  const formatLabel = (timestamp: number) =>
    new Intl.DateTimeFormat(locale, { timeZone, dateStyle: 'medium', timeStyle: 'medium' }).format(
      new Date(timestamp * 1000),
    );
  const chartData = [{ time: start, latency: null }, ...data, { time: end, latency: null }];

  if (!count && !hasBands) {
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
        <ResponseTimeLegendItem label={t('admin_analytics.latency')} color={lineColor} />
        {outageBands.length > 0 && (
          <ResponseTimeLegendItem
            label={t('response_time.outage_period')}
            color="color-mix(in srgb, var(--color-down) 22%, transparent)"
            band
          />
        )}
        {failedBands.length > 0 && (
          <ResponseTimeLegendItem
            label={t('response_time.failed_check_period')}
            color="color-mix(in srgb, var(--color-down) 10%, transparent)"
            band
          />
        )}
        {!count && <span>{t('common.no_latency_data')}</span>}
      </ResponseTimeLegend>
      <ResponsiveContainer width="100%" height={height}>
        <LineChart data={chartData} margin={{ top: 8, right: 20, bottom: 5, left: 0 }}>
          <CartesianGrid stroke="var(--color-border)" strokeOpacity={0.55} vertical={false} />
          <XAxis
            dataKey="time"
            type="number"
            domain={[start, end]}
            allowDataOverflow
            tickFormatter={formatTime}
            tick={{ fontSize: 12, fill: axisColor }}
            stroke={axisColor}
          />
          <YAxis
            domain={[0, count ? 'auto' : 1000]}
            tick={{ fontSize: 12, fill: axisColor }}
            stroke={axisColor}
            tickFormatter={(v) => (count ? `${v}ms` : '')}
          />
          {failedBands.map((band) => (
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
          {outageBands.map((band) => (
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
            labelFormatter={(v) => formatLabel(Number(v))}
            formatter={(value: number) => [`${value}ms`, t('admin_analytics.latency')]}
            contentStyle={{
              backgroundColor: 'var(--color-card)',
              borderColor: 'var(--color-border)',
              borderRadius: '0.5rem',
              color: 'var(--color-text-primary)',
            }}
          />
          <Line
            type="linear"
            dataKey="latency"
            stroke={lineColor}
            strokeWidth={2}
            dot={count <= 48 || count < data.length ? { r: 2.5 } : false}
            activeDot={{ r: 4 }}
            connectNulls={false}
            isAnimationActive={false}
          />
        </LineChart>
      </ResponsiveContainer>
      <ResponseTimeFault fault={fault} timeZone={timeZone} />
    </div>
  );
}
