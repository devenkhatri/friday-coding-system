import { HandHelping } from 'lucide-react';
import type { NeedYouItem } from '../../api';
import { Badge } from '../../ui';

// docs/autopilot-plan.md, Chunk G2: the exceptions queue. Autopilot is meant to
// be driving, and these are the tasks it could not carry on by itself - a
// decision it parked, a proposal nobody accepted, a feature that spent its budget.
// The toolbar counts them and the count is a filter; each affected card says why
// in one line, so nobody has to open it to learn what is being asked.

export function NeedYouBadge({
  count,
  active,
  onToggle,
}: {
  count: number | undefined;
  active: boolean;
  onToggle: () => void;
}) {
  if (!count || count <= 0) return null;
  return (
    <button
      type="button"
      onClick={onToggle}
      aria-pressed={active}
      title={
        active
          ? 'Showing only what needs you. Press to show the whole board.'
          : 'Tasks Autopilot parked or held for a person. Press to show only these.'
      }
      className="inline-flex items-center rounded-md transition-colors hover:bg-panel2"
    >
      <Badge color="var(--yellow)" soft className={active ? 'ring-1 ring-warn/60' : ''}>
        <HandHelping size={10} /> {count} need{count === 1 ? 's' : ''} you
      </Badge>
    </button>
  );
}

// The one line under a card, in the same yellow the "needs an answer" badge uses.
export function NeedYouLine({ item }: { item: NeedYouItem | undefined }) {
  if (!item) return null;
  return (
    <div
      role="note"
      className="mx-0.5 mt-1 flex items-start gap-1.5 rounded-md border border-warn/30 bg-warn/10 px-2 py-1 text-[11.5px] leading-snug text-warn"
    >
      <HandHelping size={11} className="mt-px shrink-0" />
      <span className="min-w-0 line-clamp-2">{item.why}</span>
    </div>
  );
}
