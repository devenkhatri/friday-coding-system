import { useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Avatar, Badge, StatusDot, timeAgo } from '../../../ui';
import { STATE_COLOR, stateWord } from '../stageWords';

// The visual language every card in the thread shares (docs/task-page-plan.md,
// "The thread"): a plain sentence on the face, the technical record one click
// away under it, and two voices that never look alike - the person's own bubble,
// and Friday's.
//
// Nothing here knows what a card is about; each card composes these.

// The panel a card that is not a bubble sits in: a step, the plan, the review.
export function CardShell({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return <div className={`bg-panel2 border border-bord rounded-xl px-4.5 py-3.5 ${className}`}>{children}</div>;
}

// The small caps label that introduces a block inside a card - the same weight
// and tracking SectionTitle gives the rest of the app.
export function CardLabel({ children, right }: { children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-2 mb-2">
      <span className="text-[11px] font-semibold text-muted uppercase tracking-wider inline-flex items-center gap-1.5">
        {children}
      </span>
      {right}
    </div>
  );
}

// The disclosure every card hides its technical record behind - the same
// ChevronRight summary the question cards' "Read the whole account" already
// use, so a reader learns the affordance once.
//
// Open state is React's, not the browser's, and the contents are not mounted
// until the first open: a long thread otherwise fetches a transcript and a diff
// for every step nobody has asked to see, on every render of the page.
export function ThreadDetails({ label = 'Details', children }: { label?: string; children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <details open={open} className="mt-3 group">
      <summary
        onClick={e => {
          e.preventDefault();
          setOpen(o => !o);
        }}
        className="text-[12px] text-muted hover:text-ink cursor-pointer select-none inline-flex items-center gap-1"
      >
        <ChevronRight size={12} className="transition-transform group-open:rotate-90" /> {label}
      </summary>
      {open && <div className="mt-2.5 space-y-3">{children}</div>}
    </details>
  );
}

// Friday's round mark, exactly as the discussion draws it.
export function FridayMark() {
  return (
    <span className="w-6.5 h-6.5 rounded-full bg-accent text-accent-fg text-[12px] font-extrabold inline-flex items-center justify-center shrink-0">
      F
    </span>
  );
}

// A person speaking: their avatar, their name, when they said it, and what they
// said. `badge` sits beside the name (a label, or a small action such as Edit);
// `trailing` is the hover control at the far right, today only Delete.
export function PersonBubble({
  name,
  color,
  at,
  badge,
  trailing,
  children,
}: {
  name: string;
  color?: string | null;
  at?: string | null;
  badge?: React.ReactNode;
  trailing?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="flex gap-2.5 group">
      <Avatar name={name} color={color ?? '#8a93a6'} size={26} />
      <div className="min-w-0 flex-1">
        <div className="text-[12px] text-muted mb-1 flex items-center gap-1.5 flex-wrap">
          <b className="text-ink">{name}</b>
          {at && <span>· {timeAgo(at)}</span>}
          {badge}
        </div>
        {children}
      </div>
      {trailing}
    </div>
  );
}

// Friday speaking back, under whatever it is answering.
export function FridayBubble({
  at,
  children,
  badge,
}: {
  at?: string | null;
  children: React.ReactNode;
  badge?: React.ReactNode;
}) {
  return (
    <div className="flex gap-2.5">
      <FridayMark />
      <div className="min-w-0 flex-1">
        <div className="text-[12px] text-muted mb-1 flex items-center gap-1.5 flex-wrap">
          <b className="text-accent">Friday</b>
          {at && <span>· {timeAgo(at)}</span>}
          {badge}
        </div>
        {children}
      </div>
    </div>
  );
}

// A step's title and where it has got to, the line every step card opens with.
export function StepHeader({ title, status, right }: { title: string; status: string; right?: React.ReactNode }) {
  return (
    <div className="flex items-center gap-2 flex-wrap mb-2">
      <StatusDot status={status} />
      <span className="text-[13.5px] font-semibold text-ink-strong">{title}</span>
      <Badge color={STATE_COLOR[status]} soft={!!STATE_COLOR[status]}>
        {stateWord(status)}
      </Badge>
      <span className="flex-1" />
      {right}
    </div>
  );
}

// What the agent is doing this second: quiet, one line, and pulsing so the eye
// reads it as live rather than as another sentence.
export function ActivityLine({ text }: { text: string }) {
  return (
    <div className="flex items-center gap-2 text-[12.5px] text-faint mt-1.5">
      <span className="w-1.5 h-1.5 rounded-full bg-accent pulse-dot shrink-0" />
      <span className="truncate">{text}</span>
    </div>
  );
}

// One line of what a person answered, once the question is behind them.
export function YouSaid({ text }: { text: string }) {
  return (
    <div className="text-[13px] text-muted mt-2">
      <b className="text-ink font-medium">You:</b> {text}
    </div>
  );
}

// The same line when Friday itself answered - a plan approved automatically,
// or the counter agent deciding in the person's place on Autopilot (task
// #122) - so a decision nobody on the team made never reads as "You".
export function FridaySaid({ text }: { text: string }) {
  return (
    <div className="text-[13px] text-muted mt-2">
      <b className="text-ink font-medium">Friday:</b> {text}
    </div>
  );
}
