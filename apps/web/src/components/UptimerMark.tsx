interface UptimerMarkProps {
  className?: string;
}

export function UptimerMark({ className = 'h-4 w-10' }: UptimerMarkProps) {
  return (
    <svg
      viewBox="0 0 64 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth={4.8}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5 12H22L30 3L38 21L46 10.5H59" />
    </svg>
  );
}
