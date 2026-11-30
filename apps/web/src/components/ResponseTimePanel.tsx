import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from 'react';
import type { MonitorAnalyticsResponse, ProbeHistoryResponse } from '../api/types';
import { useI18n } from '../app/I18nContext';
import { formatProseDuration } from '../utils/datetime';
import { locationFlag } from '../utils/probeLocation';
import { type FaultDetail } from '../utils/latencyHistory';
import {
  faultKey,
  latencyAxisScale,
  nearestResponseSample,
  responseTooltipPosition,
  responseSegments,
  responseTimeModel,
} from '../utils/responseTimeModel';

function useChartWidth() {
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const update = () => setWidth(Math.max(240, Math.floor(node.getBoundingClientRect().width)));
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return { ref, width };
}

function faultReason(fault: FaultDetail, fallback: string) {
  const reason = fault.error?.trim();
  return reason?.replace(/^Unexpected HTTP status:\s*(\d+)$/i, 'HTTP $1') || fallback;
}

function milliseconds(value: number | null | undefined, locale: string) {
  return typeof value === 'number' && Number.isFinite(value)
    ? new Intl.NumberFormat(locale, { maximumFractionDigits: 1 }).format(value)
    : '—';
}

export function ResponseTimePanel({
  analytics,
  history,
  region,
  interval,
  timeZone,
}: {
  analytics?: MonitorAnalyticsResponse | undefined;
  history?: ProbeHistoryResponse | undefined;
  region?: string;
  interval: number;
  timeZone: string;
}) {
  const { t, locale } = useI18n();
  const [hidden, setHidden] = useState<string[]>([]);
  const model = useMemo(
    () =>
      responseTimeModel({
        analytics,
        history,
        region: region ?? '',
        hiddenProbeIds: hidden,
        interval,
        latencyLabel: t('response_time.total'),
        bucketLabel: t('response_time.bucket_average'),
        dailyLabel: t('response_time.daily_average'),
      }),
    [analytics, history, region, interval, t, hidden],
  );
  const { ref, width } = useChartWidth();
  const [selected, setSelected] = useState<string | null>(null);
  const [hover, setHover] = useState<{ time: number; y: number } | null>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const [visibleCount, setVisibleCount] = useState(3);
  const [faultsExpanded, setFaultsExpanded] = useState(false);
  const rangeKey = history?.range ?? analytics?.range;
  useEffect(() => {
    setSelected(null);
    setHover(null);
    setVisibleCount(3);
    setFaultsExpanded(false);
    setHidden([]);
  }, [rangeKey, region]);
  const filtered = model.series.filter((line) => !hidden.includes(line.id));
  const visible = filtered.length ? filtered : model.series;
  const anyLatency = visible.some((line) => line.samples.some((sample) => sample.value !== null));
  const hasAnyLatency = model.series.some((line) =>
    line.samples.some((sample) => sample.value !== null),
  );
  const faults = model.faults;
  const active = faults.find((fault) => faultKey(fault) === selected) ?? faults[0];
  const compact = width < 480;
  const height = compact ? 292 : 444;
  const margin = { left: compact ? 55 : 74, right: compact ? 12 : 24, top: 12, bottom: 28 };
  const plotWidth = Math.max(1, width - margin.left - margin.right);
  const plotHeight = height - margin.top - margin.bottom;
  const scale = latencyAxisScale(visible);
  const max = scale.max;
  const x = (time: number) =>
    margin.left + ((time - model.start) / (model.end - model.start)) * plotWidth;
  const y = (value: number) => margin.top + plotHeight * (1 - value / max);
  const short = rangeKey === '1h' || rangeKey === '24h';
  const timeFormat = new Intl.DateTimeFormat(locale, {
    timeZone,
    ...(short
      ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' as const }
      : { month: 'short', day: 'numeric' }),
  });
  const detailFormat = new Intl.DateTimeFormat(locale, {
    timeZone,
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const tickStep =
    rangeKey === '1h'
      ? compact
        ? 1200
        : 600
      : rangeKey === '24h'
        ? compact
          ? 21600
          : 14400
        : rangeKey === '7d'
          ? compact
            ? 172800
            : 86400
          : compact
            ? 86400 * 10
            : 86400 * 5;
  const ticks: number[] = [];
  for (let time = Math.ceil(model.start / tickStep) * tickStep; time <= model.end; time += tickStep)
    ticks.push(time);
  if (ticks.length < 2) ticks.push(model.start, model.end);
  const faultAt = (time: number, tolerance = 0) =>
    faults
      .filter((fault) => time >= fault.start - tolerance && time < fault.end + tolerance)
      .sort(
        (a, b) => Number(b.kind === 'outage') - Number(a.kind === 'outage') || b.start - a.start,
      )[0];
  const hoverTime = hover?.time ?? null;
  const closestSamples =
    hoverTime === null
      ? []
      : visible.flatMap((line) => {
          const sample = nearestResponseSample(line.samples, hoverTime);
          const window =
            line.aggregate === 'daily'
              ? 86400
              : (history?.bucket_seconds ??
                analytics?.response_history?.bucket_seconds ??
                (short ? interval : 86400));
          return sample?.value != null &&
            Math.abs(sample.time - hoverTime) <= Math.max(1, window) / 2
            ? [{ line, sample: { time: sample.time, value: sample.value } }]
            : [];
        });
  const primary =
    hover === null
      ? undefined
      : [...closestSamples].sort(
          (a, b) =>
            Math.abs(a.sample.time - hover.time) - Math.abs(b.sample.time - hover.time) ||
            Math.abs(y(a.sample.value) - hover.y) - Math.abs(y(b.sample.value) - hover.y),
        )[0];
  const hoverAnchor = primary?.sample.time ?? hoverTime;
  const hoveredFault =
    hoverTime === null
      ? undefined
      : (faultAt(hoverTime) ?? (hoverAnchor !== null ? faultAt(hoverAnchor) : undefined));
  const showTooltip = hover !== null && (hoveredFault !== undefined || primary !== undefined);
  const displayFault = hoveredFault ?? (selected ? active : undefined);
  const faultSummary = hoveredFault ?? active;
  const hoverRows = closestSamples.filter(({ sample }) => sample.time === hoverAnchor);
  const tooltipTime = new Intl.DateTimeFormat(locale, {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'shortOffset',
  });
  const tooltipDate = new Intl.DateTimeFormat(locale, { timeZone, month: 'short', day: 'numeric' });
  const selectedProbe = primary
    ? history?.probes.find((probe) => probe.probe_id === primary.line.id)
    : undefined;
  const flag = selectedProbe
    ? locationFlag(selectedProbe.region ?? '')
    : region
      ? locationFlag(region)
      : null;
  const anchorX = hoverAnchor === null ? 0 : x(hoverAnchor);
  const anchorY = primary ? y(primary.sample.value) : (hover?.y ?? margin.top);
  useLayoutEffect(() => {
    const tooltip = tooltipRef.current;
    if (!tooltip || !showTooltip) return;
    const position = responseTooltipPosition({
      x: anchorX,
      y: anchorY,
      width,
      height,
      tooltipWidth: tooltip.offsetWidth,
      tooltipHeight: tooltip.offsetHeight,
    });
    tooltip.style.left = `${position.left}px`;
    tooltip.style.top = `${position.top}px`;
  });
  const timeAt = (event: PointerEvent<SVGSVGElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    const px = ((event.clientX - bounds.left) * width) / bounds.width;
    const py = ((event.clientY - bounds.top) * height) / bounds.height;
    if (
      px < margin.left ||
      px > width - margin.right ||
      py < margin.top ||
      py > height - margin.bottom
    )
      return null;
    return {
      time: model.start + ((px - margin.left) / plotWidth) * (model.end - model.start),
      y: py,
    };
  };
  const rows = faults.slice(0, visibleCount);
  if (active && !rows.some((fault) => faultKey(fault) === faultKey(active))) rows.push(active);
  const duration = (seconds: number) =>
    seconds > 0 && seconds < 60
      ? new Intl.NumberFormat(locale, {
          style: 'unit',
          unit: 'second',
          unitDisplay: 'short',
        }).format(Math.ceil(seconds))
      : formatProseDuration(seconds, locale);
  const reason = (fault: FaultDetail) => faultReason(fault, t('response_time.reason_unknown'));
  const label = (fault: FaultDetail) =>
    t(
      fault.kind === 'outage'
        ? 'response_time.outage_period'
        : fault.kind === 'probe'
          ? 'response_time.failed_probe_period'
          : 'response_time.failed_check_period',
    );
  const changeVisible = (id: string) =>
    setHidden((current) =>
      current.includes(id)
        ? current.filter((item) => item !== id)
        : current.length >= model.series.length - 1
          ? current
          : [...current, id],
    );
  const showPlot = rangeKey !== undefined;
  return (
    <div className="ui-response-panel">
      {history?.truncated && (
        <p className="ui-response-truncated">{t('probes.history_truncated')}</p>
      )}
      <div className="ui-response-plot" ref={ref}>
        {showPlot ? (
          <>
            <svg
              className="ui-response-svg"
              viewBox={`0 0 ${width} ${height}`}
              width={width}
              height={height}
              style={{ height }}
              role="img"
              aria-label={t('monitor_detail.response_times')}
              onPointerMove={(event) => setHover(timeAt(event))}
              onPointerLeave={() => setHover(null)}
              onPointerDown={(event) => {
                const point = timeAt(event);
                if (point === null) return;
                const fault = faultAt(point.time, ((model.end - model.start) * 5) / plotWidth);
                if (fault) setSelected(faultKey(fault));
              }}
            >
              {model.failureBands.map((band) => (
                <rect
                  key={band.start}
                  className="ui-response-failure-band"
                  x={x(band.start)}
                  y={margin.top}
                  width={Math.max(0, x(band.end) - x(band.start))}
                  height={plotHeight}
                  fill="var(--color-down)"
                  opacity={0.045}
                />
              ))}
              {model.outages.map((band) => (
                <g key={band.start}>
                  <rect
                    className="ui-response-outage-band"
                    x={x(band.start)}
                    y={margin.top}
                    width={Math.max(0, x(band.end) - x(band.start))}
                    height={plotHeight}
                    fill="var(--color-down)"
                    opacity={0.08}
                  />
                </g>
              ))}
              {scale.ticks.map((value, i) => {
                return (
                  <g key={i}>
                    <line
                      x1={margin.left}
                      x2={width - margin.right}
                      y1={y(value)}
                      y2={y(value)}
                      className="ui-response-grid"
                    />
                    <text
                      x={margin.left - 9}
                      y={y(value) + 4}
                      textAnchor="end"
                      className="ui-response-axis ui-response-y-tick"
                    >
                      {Number(value.toFixed(1)).toLocaleString(locale)}
                      ms
                    </text>
                  </g>
                );
              })}
              {model.outages.map((band) => (
                <rect
                  key={'marker-' + band.start}
                  className="ui-response-outage-marker"
                  x={x(band.start)}
                  y={height - margin.bottom - 2}
                  width={Math.max(1, x(band.end) - x(band.start))}
                  height={3}
                  rx={1}
                  fill="var(--color-down)"
                  opacity={0.8}
                />
              ))}
              {displayFault && (
                <rect
                  className="ui-response-active-band"
                  x={x(displayFault.start)}
                  y={margin.top + 0.5}
                  width={Math.max(1, x(displayFault.end) - x(displayFault.start))}
                  height={plotHeight - 1}
                  fill="var(--color-down)"
                  fillOpacity={0.07}
                  stroke="var(--color-down)"
                  strokeOpacity={0.65}
                  strokeWidth={1}
                />
              )}
              {visible.flatMap((line) =>
                responseSegments(line.samples).map((segment, index) => (
                  <g key={line.id + ':' + index}>
                    {segment.length > 1 && (
                      <polyline
                        className="ui-response-curve"
                        points={segment
                          .map((sample) => `${x(sample.time)},${y(sample.value)}`)
                          .join(' ')}
                        fill="none"
                        stroke={line.color}
                        strokeWidth={line.aggregate === 'daily' ? 1.25 : 1.05}
                        strokeDasharray={line.aggregate === 'daily' ? '4 3' : undefined}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    )}
                    {(segment.length < 4 || line.samples.length < 45) &&
                      segment.map((sample) => (
                        <circle
                          key={sample.time}
                          className="ui-response-point"
                          cx={x(sample.time)}
                          cy={y(sample.value)}
                          r={line.aggregate === 'daily' ? 3 : 2.4}
                          fill={line.color}
                          stroke="var(--color-card)"
                          strokeWidth={1}
                        />
                      ))}
                  </g>
                )),
              )}
              {!anyLatency && (
                <text
                  x={margin.left + plotWidth / 2}
                  y={margin.top + plotHeight / 2 + 4}
                  textAnchor="middle"
                  className="ui-response-empty-label"
                >
                  {hasAnyLatency || faults.length === 0
                    ? t('common.no_latency_data')
                    : t('response_time.no_success')}
                </text>
              )}
              {ticks.map((time, index) => (
                <text
                  key={index}
                  x={x(time)}
                  y={height - 9}
                  textAnchor={index === 0 ? 'start' : index === ticks.length - 1 ? 'end' : 'middle'}
                  className="ui-response-axis"
                >
                  {timeFormat.format(new Date(time * 1000))}
                </text>
              ))}
              {showTooltip && hoverAnchor !== null && (
                <line
                  className="ui-response-crosshair"
                  x1={anchorX}
                  x2={anchorX}
                  y1={margin.top}
                  y2={height - margin.bottom}
                  stroke="var(--color-text-primary)"
                  strokeWidth={1}
                  opacity={0.85}
                  pointerEvents="none"
                />
              )}
              {showTooltip &&
                hoverRows.map(({ line, sample }) => (
                  <circle
                    key={line.id}
                    className="ui-response-hover-point"
                    cx={x(sample.time)}
                    cy={y(sample.value)}
                    r={4}
                    fill={line.color}
                    stroke="var(--color-card)"
                    strokeWidth={1.5}
                    pointerEvents="none"
                  />
                ))}
            </svg>
            <div className="ui-response-legend">
              {(model.series.length
                ? model.series
                : [
                    {
                      id: 'latency',
                      label: t('response_time.total'),
                      color: 'var(--color-up-strong)',
                      aggregate: undefined,
                    },
                  ]
              ).map((line) => (
                <button
                  key={line.id}
                  type="button"
                  className="ui-response-legend-series"
                  aria-pressed={
                    model.series.length === 0 || visible.some((item) => item.id === line.id)
                  }
                  onClick={() => changeVisible(line.id)}
                  disabled={model.series.length < 2}
                >
                  <i
                    style={{
                      background: line.color,
                      opacity: line.aggregate === 'daily' ? 0.65 : 1,
                    }}
                  />
                  {line.label}
                </button>
              ))}
              {!!model.outages.length && (
                <span>
                  <i className="ui-response-outage-swatch" />
                  {t('response_time.outage_period')}
                </span>
              )}
              {!!model.failureBands.length && (
                <span>
                  <i className="ui-response-failure-swatch" />
                  {t(
                    history
                      ? 'response_time.failed_probe_period'
                      : 'response_time.failed_check_period',
                  )}
                </span>
              )}
            </div>
            {showTooltip && hoverAnchor !== null && (
              <div ref={tooltipRef} className="ui-response-tooltip" role="tooltip">
                <div className="ui-response-tooltip-time">
                  <strong>{tooltipTime.format(new Date(hoverAnchor * 1000))}</strong>
                  <span> · {tooltipDate.format(new Date(hoverAnchor * 1000))}</span>
                </div>
                {primary && (
                  <div className="ui-response-tooltip-total">
                    <div>
                      <strong>
                        {milliseconds(primary.sample.value, locale)}
                        <small>ms</small>
                      </strong>
                      <span>{primary.line.label}</span>
                    </div>
                    {flag && (
                      <span className="ui-response-tooltip-flag" aria-hidden>
                        {flag}
                      </span>
                    )}
                  </div>
                )}
                {hoverRows.length > 1 && (
                  <div className="ui-response-tooltip-breakdown">
                    {hoverRows.map(({ line, sample }) => (
                      <div key={line.id} className="ui-response-tooltip-value">
                        <i style={{ background: line.color }} />
                        <span>{line.label}</span>
                        <strong>{milliseconds(sample.value, locale)}ms</strong>
                      </div>
                    ))}
                  </div>
                )}
                {hoveredFault && (
                  <div className="ui-response-tooltip-error">
                    <div className="ui-response-tooltip-error-heading">
                      <span className="ui-response-tooltip-error-icon" aria-hidden>
                        <svg width="14" height="14" viewBox="0 0 20 20">
                          <path
                            d="M9 3a1.15 1.15 0 0 1 2 0l7 12a1.1 1.1 0 0 1-1 1.7H3a1.1 1.1 0 0 1-1-1.7Z"
                            fill="currentColor"
                          />
                          <path
                            d="M10 7v4m0 2v.2"
                            stroke="var(--color-down)"
                            strokeWidth="1.8"
                            strokeLinecap="round"
                          />
                        </svg>
                      </span>
                      <strong>{label(hoveredFault)}</strong>
                    </div>
                    <span>
                      {hoveredFault.source ? hoveredFault.source + ' · ' : ''}
                      {reason(hoveredFault)}
                    </span>
                  </div>
                )}
              </div>
            )}
          </>
        ) : (
          <div className="ui-response-empty-label ui-response-no-data">
            {t('common.no_latency_data')}
          </div>
        )}
      </div>
      {faults.length > 0 && (
        <div className="ui-response-faults">
          {faultSummary && (
            <div className="ui-response-fault-strip">
              <span className="ui-response-fault-strip-label">
                <i />
                {t(
                  faultSummary.kind === 'outage'
                    ? 'response_time.outage_reason'
                    : 'response_time.check_reason',
                )}
              </span>
              <strong title={reason(faultSummary)}>
                {faultSummary.source ? faultSummary.source + ' · ' : ''}
                {reason(faultSummary)}
              </strong>
              <span className="ui-response-fault-strip-time">
                {detailFormat.format(new Date(faultSummary.start * 1000))} –{' '}
                {detailFormat.format(new Date(faultSummary.end * 1000))}
              </span>
              <button
                type="button"
                aria-expanded={faultsExpanded}
                onClick={() => setFaultsExpanded((value) => !value)}
              >
                {t('response_time.failures_title')} ({faults.length}){' '}
                <span aria-hidden>{faultsExpanded ? '⌃' : '⌄'}</span>
              </button>
            </div>
          )}
          {faultsExpanded && (
            <div className="ui-response-fault-details">
              <div className="ui-response-fault-header">
                <h3>
                  {t('response_time.failures_title')} <span>{faults.length}</span>
                </h3>
                {faults.length > 3 && (
                  <button
                    type="button"
                    onClick={() =>
                      setVisibleCount((n) =>
                        n >= faults.length ? 3 : Math.min(n + 12, faults.length),
                      )
                    }
                  >
                    {visibleCount >= faults.length
                      ? t('response_time.collapse')
                      : t('response_time.show_more', { count: faults.length - visibleCount })}
                  </button>
                )}
              </div>
              <div className="ui-response-fault-list">
                {rows.map((fault) => {
                  const key = faultKey(fault);
                  return (
                    <button
                      key={key}
                      type="button"
                      className="ui-response-fault-row"
                      aria-pressed={!!active && key === faultKey(active)}
                      onClick={() => {
                        setSelected(key);
                        setHover(null);
                      }}
                    >
                      <span className="ui-response-fault-icon" aria-hidden>
                        !
                      </span>
                      <span className="ui-response-fault-content">
                        <strong>{reason(fault)}</strong>
                        <span>
                          {fault.source ? fault.source + ' · ' : ''}
                          {label(fault)}
                        </span>
                      </span>
                      <span className="ui-response-fault-time">
                        <span>
                          {detailFormat.format(new Date(fault.start * 1000))} –{' '}
                          {detailFormat.format(new Date(fault.end * 1000))}
                        </span>
                        <span>{duration(fault.end - fault.start)}</span>
                      </span>
                      <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden>
                        <path
                          d="m8 5 5 5-5 5"
                          stroke="currentColor"
                          strokeWidth="1.5"
                          fill="none"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </svg>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
