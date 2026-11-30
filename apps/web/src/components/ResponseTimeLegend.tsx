import type { ReactNode } from 'react';

export function ResponseTimeLegend({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-8 flex-wrap items-center gap-x-5 gap-y-2 px-2 pb-2 text-xs text-ink-2">
      {children}
    </div>
  );
}

export function ResponseTimeLegendItem({
  label,
  color,
  band = false,
  dot = false,
}: {
  label: string;
  color: string;
  band?: boolean;
  dot?: boolean;
}) {
  return (
    <span className="inline-flex items-center gap-2 whitespace-nowrap">
      <span
        aria-hidden
        className={
          band
            ? 'h-3 w-5 rounded-sm border'
            : dot
              ? 'h-2.5 w-2.5 rounded-full'
              : 'h-0.5 w-5 rounded-full'
        }
        style={
          band ? { background: color, borderColor: 'var(--color-down)' } : { background: color }
        }
      />
      {label}
    </span>
  );
}
