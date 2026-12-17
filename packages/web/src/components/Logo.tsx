// The Friday mark: two lanes of a task board form the F, and the orb is the arm
// Friday does itself. Lanes follow currentColor; the orb keeps its own gradient
// on every theme and accent. See docs/brand/friday-brand.html.

let seq = 0;

export function Mark({ size = 24, className = '' }: { size?: number; className?: string }) {
  // Gradient ids must be unique per instance or the first one on the page wins.
  const id = `friday-orb-${++seq}`;
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" className={className} aria-hidden="true">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#6e8bff" />
          <stop offset=".55" stopColor="#a78bfa" />
          <stop offset="1" stopColor="#ff7a59" />
        </linearGradient>
        <radialGradient id={`${id}-shine`} cx=".35" cy=".28" r=".6">
          <stop offset="0" stopColor="#fff" stopOpacity=".55" />
          <stop offset=".45" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
      </defs>
      <g fill="currentColor">
        <rect x="12" y="10" width="40" height="10" rx="5" />
        <rect x="12" y="10" width="10" height="44" rx="5" />
        <rect x="12" y="29" width="28" height="10" rx="5" />
      </g>
      <circle cx="43" cy="49" r="8.5" fill={`url(#${id})`} />
      <circle cx="43" cy="49" r="8.5" fill={`url(#${id}-shine)`} />
    </svg>
  );
}

// Mark plus wordmark. `descriptor` adds "AI Workplace" for the login and setup screens.
export function Logo({
  size = 22,
  wordSize = 15,
  descriptor = false,
  className = '',
}: {
  size?: number;
  wordSize?: number;
  descriptor?: boolean;
  className?: string;
}) {
  return (
    <span className={`inline-flex items-center gap-2 text-ink-strong ${className}`}>
      <Mark size={size} />
      <span className="font-display font-extrabold tracking-[-0.025em] leading-none" style={{ fontSize: wordSize }}>
        Friday{descriptor && <span className="font-medium text-muted tracking-[-0.01em]"> AI Workplace</span>}
      </span>
    </span>
  );
}
