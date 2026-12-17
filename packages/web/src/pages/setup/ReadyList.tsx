import { useState } from 'react';
import type { Check } from '../../api';

// Rows that need nothing from anyone: a label and the detail the doctor found,
// no button. Collapsed by default, because a page whose whole point is what
// still needs doing should not open with a wall of things that are already fine.
export function ReadyList({ checks }: { checks: Check[] }) {
  const [open, setOpen] = useState(false);
  if (!checks.length) return null;

  return (
    <section className="mb-6">
      <div className="flex items-center gap-2">
        <h2 className="text-[13.5px] font-semibold text-ink-strong">Already ready</h2>
        <button type="button" className="text-[12.5px] text-accent hover:underline" onClick={() => setOpen(o => !o)}>
          {open ? 'Hide' : 'Show'}
        </button>
      </div>
      {open && (
        <div className="mt-2">
          {checks.map(c => (
            <div key={c.id} className="py-2 flex items-center gap-3 text-[13px] border-b border-bord last:border-b-0">
              <span className="font-medium text-ink-strong w-40 shrink-0">{c.label}</span>
              <span className="text-muted min-w-0 flex-1 truncate">{c.detail}</span>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
