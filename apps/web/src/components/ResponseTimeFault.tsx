import { useState } from 'react';
import { useI18n } from '../app/I18nContext';
import { formatDateTime } from '../utils/datetime';
import { selectFault, type FaultDetail, type TimeBand } from '../utils/latencyHistory';

interface BandShapeProps {
  x?: number;
  y?: number;
  width?: number;
  height?: number;
  fill?: string;
  fillOpacity?: number;
}

export function useResponseTimeFault(details: FaultDetail[]) {
  const [hovered, setHovered] = useState<number | null>(null);
  const fault = selectFault(details, hovered) ?? selectFault(details, null);
  const shapeFor = (band: TimeBand) =>
    function FaultBand({ x = 0, y = 0, width = 0, height = 0, fill, fillOpacity }: BandShapeProps) {
      return (
        <rect
          x={x}
          y={y}
          width={width}
          height={height}
          fill={fill}
          fillOpacity={fillOpacity}
          stroke="none"
          onMouseMove={(event) => {
            const bounds = event.currentTarget.getBoundingClientRect();
            if (bounds.width > 0) {
              const fraction = Math.max(
                0,
                Math.min(0.999999, (event.clientX - bounds.left) / bounds.width),
              );
              setHovered(band.start + fraction * (band.end - band.start));
            }
          }}
          onMouseLeave={() => setHovered(null)}
        />
      );
    };
  return { fault, shapeFor };
}

export function ResponseTimeFault({
  fault,
  timeZone,
}: {
  fault: FaultDetail | undefined;
  timeZone: string;
}) {
  const { t, locale } = useI18n();
  if (!fault) return null;
  const label = t(
    fault.kind === 'outage' ? 'response_time.outage_reason' : 'response_time.check_reason',
  );
  const reason = fault.error || t('response_time.reason_unknown');
  const timestamp = formatDateTime(fault.start, timeZone, locale);
  const until = formatDateTime(fault.end, timeZone, locale);
  return (
    <div
      className="ui-response-time-fault mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-1 border-t border-line-soft px-2 pt-3 text-sm"
      title={`${timestamp} – ${until} · ${reason}`}
    >
      <span className="inline-flex shrink-0 items-center gap-2 font-medium text-status-down">
        <span aria-hidden className="h-2 w-2 rounded-full bg-status-down" />
        {label}
      </span>
      <span className="text-ink-2 tabular-nums">
        {timestamp} – {until}
      </span>
      <span className="min-w-0 break-words text-ink">
        {fault.source ? `${fault.source} · ` : ''}
        {reason}
      </span>
    </div>
  );
}
