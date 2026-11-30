import { LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer } from 'recharts';
import type { LatencyPoint } from '../api/types';
import { useI18n } from '../app/I18nContext';
import { buildLatencyRows } from '../utils/latencyHistory';
import { suggestLatencyAxisCeiling } from '../utils/latencyScale';

interface LatencyChartProps {
  points: LatencyPoint[];
  height?: number;
}

function formatTime(timestamp: number): string {
  return new Date(timestamp * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

export function LatencyChart({ points, height = 200 }: LatencyChartProps) {
  const { t } = useI18n();

  const rawData = buildLatencyRows(points);
  const hasFailedLatency = rawData.some((point) => point.failed_latency !== null);
  const hasSuccessfulLatency = rawData.some((point) => point.latency !== null);
  const axisCeiling = hasFailedLatency
    ? null
    : suggestLatencyAxisCeiling(
        rawData.flatMap((point) => (point.latency === null ? [] : [point.latency])),
      );
  const data = rawData.map((point) => ({
    ...point,
    latency_plot:
      point.latency !== null && axisCeiling !== null && point.latency > axisCeiling
        ? null
        : point.latency,
  }));
  const yAxisDomainProps =
    axisCeiling === null
      ? {}
      : { domain: [0, axisCeiling] as [number, number], allowDataOverflow: true };

  if (!hasSuccessfulLatency && !hasFailedLatency) {
    return (
      <div
        className="ui-chart-empty flex items-center justify-center text-ink-2 dark:text-ink-3"
        style={{ height }}
      >
        {t('common.no_latency_data')}
      </div>
    );
  }

  const axisColor = 'var(--color-text-secondary)';
  const lineColor = 'var(--color-up)';

  return (
    <ResponsiveContainer width="100%" height={height}>
      <LineChart data={data} margin={{ top: 5, right: 20, bottom: 5, left: 0 }}>
        <XAxis
          dataKey="time"
          tickFormatter={formatTime}
          tick={{ fontSize: 12, fill: axisColor }}
          stroke={axisColor}
        />
        <YAxis
          tick={{ fontSize: 12, fill: axisColor }}
          stroke={axisColor}
          {...yAxisDomainProps}
          tickFormatter={(v) => `${v}ms`}
        />
        <Tooltip
          labelFormatter={(v) => new Date(Number(v) * 1000).toLocaleString()}
          formatter={(value: number, name) => [
            `${value}ms`,
            name === 'failed_latency'
              ? `${t('status.down')} · ${t('admin_analytics.latency')}`
              : t('admin_analytics.latency'),
          ]}
          contentStyle={{
            backgroundColor: 'var(--color-card)',
            borderColor: 'var(--color-border)',
            borderRadius: '0.5rem',
            color: 'var(--color-text-primary)',
          }}
        />
        <Line
          type="monotone"
          dataKey="latency_plot"
          stroke={lineColor}
          strokeWidth={2}
          dot={
            data.filter((point) => point.latency_plot !== null).length < data.length ||
            data.length <= 48
              ? { r: 2.5 }
              : false
          }
          connectNulls={false}
        />
        {hasFailedLatency && (
          <Line
            type="linear"
            dataKey="failed_latency"
            stroke="var(--color-down)"
            strokeWidth={2}
            dot={{ r: 2.5 }}
            connectNulls={false}
            isAnimationActive={false}
          />
        )}
      </LineChart>
    </ResponsiveContainer>
  );
}
