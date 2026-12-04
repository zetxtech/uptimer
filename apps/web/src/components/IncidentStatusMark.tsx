import { cn } from './ui';

export function IncidentStatusMark({ resolved, label }: { resolved: boolean; label: string }) {
  return (
    <span
      className={cn('ui-incident-row-status', resolved && 'ui-incident-row-status-resolved')}
      role="img"
      aria-label={label}
    >
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        aria-hidden
      >
        <path
          strokeLinecap="round"
          strokeLinejoin="round"
          d="M12 9v3.75m0 3h.008M20.618 5.984A15.557 15.557 0 0 1 12 2.25a15.557 15.557 0 0 1-8.618 3.734A15.58 15.58 0 0 0 3 9.75c0 6.116 3.52 11.154 9 12.75 5.48-1.596 9-6.634 9-12.75 0-1.293-.132-2.554-.382-3.766Z"
        />
      </svg>
      <span className="ui-incident-status-badge" aria-hidden>
        <svg
          width="9"
          height="9"
          viewBox="0 0 12 12"
          fill="none"
          stroke="currentColor"
          strokeWidth={1.6}
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d={resolved ? 'm2.5 6 2.3 2.3 4.7-4.7' : 'M6 2.5v4M6 9h.01'}
          />
        </svg>
      </span>
    </span>
  );
}
