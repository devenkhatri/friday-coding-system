import { useState } from 'react';
import { Check, ChevronRight, X } from 'lucide-react';
import { Spinner } from '../../../../ui';
import type { ToolCall } from './buildStageThread';

// One stretch of tool calls in a stage's chat (docs/task-chat-plan.md, "The
// stage chat"). A run makes hundreds of these, so the face of the group is one
// quiet line per call - what ran and on what - and the whole call, with what
// came back, is one click under it.
//
// The Runs tab's transcript groups tool calls too (Transcript.tsx's
// ToolGroupRow) and this deliberately looks like it; it is not shared with it,
// because that one is a monospace log line and this is a chat.

const STATUS_ICON = {
  running: <Spinner className="w-3 h-3 border" />,
  ok: <Check size={12} className="text-ok" />,
  error: <X size={12} className="text-danger" />,
};

// "Read ×2, Edit, Bash" - the tools the group used, in the order they were
// first used, so the header says what happened rather than sorting it away.
function breakdown(calls: ToolCall[]): string {
  const counts = new Map<string, number>();
  for (const c of calls) counts.set(c.name, (counts.get(c.name) ?? 0) + 1);
  return [...counts.entries()].map(([name, n]) => (n > 1 ? `${name} ×${n}` : name)).join(', ');
}

export function ToolRow({ calls, role }: { calls: ToolCall[]; role?: 'judge' }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const anyOpen = calls.some(c => open[c.id]);

  const toggle = (id: string) => setOpen(prev => ({ ...prev, [id]: !prev[id] }));
  // The header opens the lot and closes the lot: a reader who wants the group
  // wants all of it. With anything open it closes - keyed on "all open" instead,
  // a group with one call opened by hand could only ever be opened further
  // from the header, never folded back up.
  const toggleAll = () => setOpen(anyOpen ? {} : Object.fromEntries(calls.map(c => [c.id, true])));

  return (
    <div className="text-[12.5px]">
      {role === 'judge' && (
        <div className="text-[10.5px] font-semibold uppercase tracking-wider text-warn mb-1">Judge</div>
      )}
      {calls.length > 1 && (
        <button
          type="button"
          onClick={toggleAll}
          aria-expanded={anyOpen}
          className="inline-flex items-center gap-1 -ml-0.5 text-muted hover:text-ink transition-colors select-none"
        >
          <ChevronRight size={13} className={`shrink-0 transition-transform ${anyOpen ? 'rotate-90' : ''}`} />
          {`${calls.length} tool calls · ${breakdown(calls)}`}
        </button>
      )}
      <div className={`space-y-0.5 ${calls.length > 1 ? 'mt-1' : ''}`}>
        {calls.map(c => (
          <ToolCallRow key={c.id} call={c} expanded={!!open[c.id]} onToggle={() => toggle(c.id)} />
        ))}
      </div>
    </div>
  );
}

function ToolCallRow({ call, expanded, onToggle }: { call: ToolCall; expanded: boolean; onToggle: () => void }) {
  return (
    <div className="border-l-2 border-bord pl-2.5">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        data-status={call.status}
        className="group flex items-center gap-1.5 w-full h-6 text-left text-muted hover:text-ink transition-colors min-w-0"
      >
        <span className="w-3 h-3 inline-flex items-center justify-center shrink-0">{STATUS_ICON[call.status]}</span>
        <span className="font-medium text-ink shrink-0">{call.name}</span>
        {/* Collapsed, the detail is a hint; open, it is the call itself, and
            printing both would say the same thing twice. */}
        {!expanded && <span className="truncate min-w-0">{call.detail}</span>}
        {/* The row's own affordance, so an opened call visibly has a way back. */}
        <ChevronRight
          size={12}
          aria-hidden
          className={`ml-auto shrink-0 text-faint group-hover:text-muted transition-transform ${expanded ? 'rotate-90' : ''}`}
        />
      </button>
      {expanded && (
        <div className="mt-0.5 mb-2 space-y-1.5">
          <div className="whitespace-pre-wrap break-words text-muted">{call.detail}</div>
          {call.result != null && call.result !== '' && (
            <pre className="bg-bg border border-bord rounded-lg px-2.5 py-2 font-mono text-[11.5px] leading-relaxed text-ink/85 max-h-56 overflow-y-auto overflow-x-auto">
              {call.result}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}
