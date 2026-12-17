import { useEffect, useState } from 'react';
import { ChevronRight } from 'lucide-react';

// The two shapes the Runs tab repeats: the small caps label that introduces a
// block, and the disclosure a transcript hides behind. Deliberately its own
// file rather than an import from thread/: the Chat cards and the record now
// answer different questions, and sharing a component would tie the two
// together again the moment one of them changes.

export function TabLabel({ children, right }: { children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2 mb-2">
      <span className="text-[11px] font-semibold text-muted uppercase tracking-wider">{children}</span>
      {right}
    </div>
  );
}

// Contents are not mounted until the first open: a run with eight stages would
// otherwise fetch a transcript eight times over for a reader who asked for
// none. `openWhen` is how a deep link opens the one stage it points at without
// taking the disclosure's state away from the reader afterwards.
export function Disclosure({
  label,
  openWhen = false,
  children,
}: {
  label: string;
  openWhen?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(openWhen);
  useEffect(() => {
    if (openWhen) setOpen(true);
  }, [openWhen]);
  return (
    <details open={open} className="mt-2.5 group">
      <summary
        onClick={e => {
          e.preventDefault();
          setOpen(o => !o);
        }}
        className="text-[12px] text-muted hover:text-ink cursor-pointer select-none inline-flex items-center gap-1"
      >
        <ChevronRight size={12} className="transition-transform group-open:rotate-90" /> {label}
      </summary>
      {open && <div className="mt-2.5">{children}</div>}
    </details>
  );
}
