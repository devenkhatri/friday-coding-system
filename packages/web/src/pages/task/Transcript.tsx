import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronRight } from 'lucide-react';
import { stripMarkers, type RunEvent, type RunMessage } from '../../api';
import { useRunEvents, useRunMessages } from './hooks';

// A message sent to the run reads as its own transcript line, positioned by
// timestamp among the run's own events - it appears the moment it is sent,
// before the run ever acknowledges it.
function humanEvent(m: RunMessage): RunEvent {
  return {
    type: 'human',
    ts: m.created_at,
    key: `msg-${m.id}`,
    author: m.author_name ?? 'You',
    text: m.body,
    status: m.status,
    note: m.mode === 'interrupt' ? 'Sent as an interrupt.' : undefined,
  };
}

// How close to the bottom still counts as following the tail. Small: it only has
// to absorb sub-pixel scroll positions, not a whole event.
const TAIL_SLACK_PX = 24;

// A run with 300 tool calls is more than a person reads (docs/workflow-speed-plan.md,
// "What the human sees"). Every `tool` event of a stage is pulled out of the
// chronological stream and folded into one collapsible row for that stage, while
// everything else - stage results, check verdicts, notes, questions, answers,
// failures and the agent's own text - stays exactly where it was.
//
// A group only ever spans a *contiguous* run of tool events. The moment a
// non-tool event of the same stage lands between two tool calls, the open
// group closes right there and the next tool call starts a new one - so the
// rendered order always matches the order events actually happened in,
// instead of every later tool call of a stage being pulled forward into the
// first group regardless of what happened in between.
interface ToolGroup {
  // `stage-<n>-<i>` where n is the nth `stage_start` seen so far (a retry gets
  // its own group, same as it gets its own header) and i is the index in the
  // merged event list of the group's first event - stable as later events are
  // appended (by a live SSE stream), unlike a count or an array position,
  // which is what lets expand/collapse state survive an append. A tool event
  // emitted before the first stage header falls under a `pre-stage` bucket.
  key: string;
  // The stage this group belongs to, used only to look up whether that stage
  // has finished; several groups can share the same stageKey.
  stageKey: string;
  events: RunEvent[];
  // Only the group that is still open when iteration reaches the end of the
  // merged list can be `running`: that means nothing - not even a stray note -
  // has happened since its last tool call, so it may still be in flight.
  running: boolean;
}

type TranscriptItem =
  { kind: 'tools'; group: ToolGroup } | { kind: 'event'; event: RunEvent; renderKey: string | number };

// Whether a legacy `tool_error` has a `tool_result` standing for it. With ids
// on both, the answer is exact: the result for the same call. Events from
// before tool_use_id existed carry none, so the only honest test left is
// whether this run has any tool_result at all - a run that has them is one
// where a failure would have produced one.
function supersededByResult(e: RunEvent, resultIds: Set<string>, anyResult: boolean): boolean {
  if (e.tool_use_id != null) return resultIds.has(e.tool_use_id);
  return anyResult;
}

function groupToolEvents(merged: RunEvent[]): TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const finishedStages = new Set<string>();
  const resultIds = new Set<string>();
  let anyResult = false;
  for (const e of merged) {
    if (e.type !== 'tool_result') continue;
    anyResult = true;
    if (e.tool_use_id != null) resultIds.add(e.tool_use_id);
  }
  let stageKey = 'pre-stage';
  let stageSeq = -1;
  // The group currently accepting tool events, or null once something else has
  // interrupted the run. Only ever the most recently created group. Held in a
  // one-field box rather than a bare `let` so TS keeps widening its type to
  // `ToolGroup | null` across the closure below instead of narrowing it away.
  const open: { group: ToolGroup | null } = { group: null };

  merged.forEach((e, i) => {
    if (e.type === 'stage_start') {
      stageSeq += 1;
      stageKey = `stage-${stageSeq}`;
      open.group = null; // a new stage header never continues the previous group
    }
    if (e.type === 'tool') {
      if (!open.group || open.group.stageKey !== stageKey) {
        open.group = { key: `${stageKey}-${i}`, stageKey, events: [], running: false };
        items.push({ kind: 'tools', group: open.group });
      }
      open.group.events.push(e);
      return;
    }
    // What a call returned (docs/task-chat-plan.md, step 1). A result that went
    // fine is the Chat tab's business, not this terse transcript's, and it does
    // not end a run of calls; a failed one is drawn as the error line below.
    if (e.type === 'tool_result' && e.ok !== false) return;
    // The legacy failure event. Where a tool_result reports the same failure,
    // this is that failure said twice and is dropped; but a run file written
    // before tool_result existed carries only this, and dropping it there left
    // those runs with no error line at all - so it is kept when nothing else in
    // the run speaks for it.
    if (e.type === 'tool_error' && supersededByResult(e, resultIds, anyResult)) return;
    // Any non-tool event - text, a note, a check result, another role's line -
    // interrupts a contiguous run of tool calls and closes the group right
    // where it sits, instead of leaving it open to absorb a later tool event
    // of the same stage out of order.
    open.group = null;
    // The stage-level done/failed marker (no `role`) is the one that closes a
    // stage; a sub-agent role's own done/failed does not end the stage itself.
    if ((e.type === 'stage_done' || e.type === 'stage_failed') && !e.role) finishedStages.add(stageKey);
    items.push({ kind: 'event', event: e, renderKey: e.key ?? i });
  });

  // Only a group left open by the very last event (a tool call with nothing
  // after it yet) can still be running - if a note or anything else followed
  // it, that call already finished, whatever the stage's own status is.
  if (open.group && !finishedStages.has(open.group.stageKey)) open.group.running = true;

  return items;
}

export function Transcript({ runId }: { runId: number }) {
  const events = useRunEvents(runId);
  const { data: messages = [] } = useRunMessages(runId);
  const boxRef = useRef<HTMLDivElement>(null);
  // Per-stage expand/collapse for the tool groups above, kept only in component
  // state - a reader who opens a stage's tool calls once does not need that
  // choice remembered past this render.
  const [expandedStages, setExpandedStages] = useState<Record<string, boolean>>({});
  const toggleStage = (key: string) => setExpandedStages(prev => ({ ...prev, [key]: !prev[key] }));
  // Whether the log is following the tail. Only the reader's own scrolling moves
  // it, which is the whole point: deciding after the new events have rendered
  // reads one tall event - a paragraph of agent text easily outgrows the box -
  // as "they scrolled away", and following stopped mid-run for good.
  const following = useRef(true);

  const merged = useMemo(() => {
    // The run's own event log carries a 'human' entry for every message too
    // (services/runner/messages.ts's sendToRun emits one alongside the
    // run_messages row it writes), so keeping both here drew every message
    // sent while Friday works twice: once built from `messages` above with
    // the real author and a delivery tick, and once from the raw event, whose
    // `who` field this shape never declared (see RunEvent.author in
    // packages/shared/src/events.ts) - the empty name the live instance saw
    // on the second line. `messages` already says everything a sent message
    // needs to, so the raw copy is dropped rather than patched.
    const withoutRawHuman = events.filter(e => e.type !== 'human');
    const combined = [...withoutRawHuman, ...messages.map(humanEvent)];
    return combined.sort((a, b) => String(a.ts ?? '').localeCompare(String(b.ts ?? '')));
  }, [events, messages]);

  const items = useMemo(() => groupToolEvents(merged), [merged]);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (box && following.current) box.scrollTop = box.scrollHeight;
  }, [merged]);

  // Fires for the reader's scrolling and for the write above alike; either way it
  // leaves `following` describing where the viewport actually sits, so scrolling
  // back down to the bottom resumes following.
  const onScroll = () => {
    const box = boxRef.current;
    if (box) following.current = box.scrollHeight - box.scrollTop - box.clientHeight < TAIL_SLACK_PX;
  };

  return (
    <div
      ref={boxRef}
      onScroll={onScroll}
      className="bg-bg border border-bord rounded-xl px-3.5 py-3 max-h-[38vh] overflow-y-auto font-mono text-[12px] leading-relaxed"
    >
      {merged.length === 0 && <div className="text-faint">No activity yet.</div>}
      {items.map(item =>
        item.kind === 'tools' ? (
          <ToolGroupRow
            key={item.group.key}
            group={item.group}
            expanded={!!expandedStages[item.group.key]}
            onToggle={() => toggleStage(item.group.key)}
          />
        ) : (
          <TranscriptLine key={item.renderKey} e={item.event} />
        ),
      )}
    </div>
  );
}

// One stage's tool calls, collapsed behind a single row. While the stage is
// still running the most recent call is held out of the count and shown
// underneath as a live line instead, so a reader can tell the stage is alive
// without expanding it; once the stage finishes that call folds into the count
// like any other.
function ToolGroupRow({ group, expanded, onToggle }: { group: ToolGroup; expanded: boolean; onToggle: () => void }) {
  const live = group.running ? group.events.at(-1) : undefined;
  const completed = live ? group.events.slice(0, -1) : group.events;

  const byName = new Map<string, number>();
  for (const e of completed) if (e.name) byName.set(e.name, (byName.get(e.name) ?? 0) + 1);
  const breakdown = byName.size > 0 ? [...byName.entries()].map(([name, n]) => `${name} ${n}`).join(' · ') : null;

  return (
    <div className="my-1">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="text-muted hover:text-ink cursor-pointer select-none inline-flex items-center gap-1 font-mono text-[12px]"
      >
        <ChevronRight size={12} className={`transition-transform ${expanded ? 'rotate-90' : ''}`} />
        {completed.length} tool call{completed.length === 1 ? '' : 's'}
        {breakdown && <span className="text-faint">({breakdown})</span>}
      </button>
      {expanded ? (
        <div className="mt-1 pl-4 border-l border-bord2 space-y-0.5">
          {group.events.map((e, i) => (
            <TranscriptLine key={e.key ?? i} e={e} />
          ))}
        </div>
      ) : (
        live && (
          <div className="text-faint italic pl-4">
            currently: {live.name} <span>{live.detail}</span>
          </div>
        )
      )}
    </div>
  );
}

// A judge's session lands in the same transcript as the worker's, so every line
// it produces is tagged with the role that wrote it.
const ROLE_TINT: Record<string, string> = {
  implementer: 'text-accent',
  judge: 'text-warn',
};

function RoleTag({ role }: { role?: string }) {
  if (!role) return null;
  return <span className={`${ROLE_TINT[role] ?? 'text-muted'} opacity-90 mr-1.5`}>[{role}]</span>;
}

function TranscriptLine({ e }: { e: RunEvent }) {
  switch (e.type) {
    case 'run_started':
      return (
        <div className="text-ink font-semibold">
          Run started ({e.workflow}) on {e.branch}
          {e.input && <div className="text-muted font-normal whitespace-pre-wrap mt-1">{e.input}</div>}
        </div>
      );
    case 'stage_start':
      return (
        <div className="text-ink font-semibold border-t border-dashed border-bord2 mt-2 pt-2 first:mt-0 first:pt-0 first:border-0">
          Stage: {e.title ?? e.stage}{' '}
          <span className="text-faint font-normal">
            {/* What the stage resolved to: its model, the effort it thinks at,
                the rung of the project's ladder that chose them, and the task's
                effort level, which is what shifted that rung up or down. */}
            ({e.model}
            {e.effort ? ` at ${e.effort} effort` : ''}
            {e.rung ? `, ${e.rung} rung` : ''}
            {e.rung && e.effort_level ? `, ${e.effort_level} task` : ''}
            {(e.attempt ?? 0) > 1 ? `, attempt ${e.attempt}` : ''}
            {e.resumed ? ', resumed' : ''})
          </span>
        </div>
      );
    case 'text':
      return (
        <div className="whitespace-pre-wrap text-ink/90 my-1">
          <RoleTag role={e.role} />
          {e.text}
        </div>
      );
    case 'tool':
      return (
        <div className="text-accent">
          <RoleTag role={e.role} />
          &gt; {e.name} <span className="text-muted">{e.detail}</span>
        </div>
      );
    case 'tool_result':
    case 'tool_error':
      return (
        <div className="text-danger whitespace-pre-wrap">
          <RoleTag role={e.role} />
          tool error: {e.text}
        </div>
      );
    case 'stage_done':
      return (
        <div className="text-muted italic">
          <RoleTag role={e.role} />
          {e.role ? 'role' : 'stage'} done: {stripMarkers(String(e.summary ?? ''))}
        </div>
      );
    case 'stage_failed':
      return (
        <div className="text-danger">
          <RoleTag role={e.role} />
          {e.role ? 'role failed' : `stage failed (attempt ${e.attempt})`}: {e.error ?? e.summary}
        </div>
      );
    case 'human':
      return (
        <div className="my-1">
          <div className="text-ink">
            <span className="font-semibold text-ink-strong">{e.author}:</span> {e.text}
            {e.status === 'delivered' && (
              <span className="text-ok text-[11px] ml-1.5 inline-flex items-center gap-0.5 align-middle">
                <Check size={10} /> delivered
              </span>
            )}
            {e.status === 'expired' && <span className="text-faint text-[11px] ml-1.5 align-middle">expired</span>}
          </div>
          {e.note && <div className="text-muted italic">{e.note}</div>}
        </div>
      );
    case 'check_start':
      return (
        <div className="text-muted italic">
          check {e.round}:{' '}
          {e.kind === 'command' ? (
            <>
              running <span className="font-mono">{e.command}</span>
            </>
          ) : (
            `judge (${e.model}) reviewing the finished work`
          )}
        </div>
      );
    case 'check_result':
      return (
        <div className={e.verdict === 'pass' ? 'text-ok' : e.verdict === 'fail' ? 'text-danger' : 'text-muted'}>
          check {e.round} {e.kind} {e.verdict}: {e.summary}
        </div>
      );
    case 'check_escalated':
      return (
        <div className="text-warn italic">
          round {e.round}: escalated to {e.model}
          {e.effort ? ` at ${e.effort} effort` : ''}
        </div>
      );
    case 'question':
      return e.deciding ? (
        <div className="text-accent font-semibold mt-1">Question, for Friday to decide on Autopilot: {e.question}</div>
      ) : (
        <div className="text-warn font-semibold mt-1">Question for you: {e.question}</div>
      );
    case 'answer':
      return <div className="text-muted italic">answered: {e.answer}</div>;
    case 'note':
      return <div className="text-muted italic">{e.text}</div>;
    case 'memory':
      return <div className="text-ok">memory: {(e.lessons ?? []).map(l => `[${l.tier}] ${l.lesson}`).join(' | ')}</div>;
    case 'run_done':
      return <div className="text-ok font-semibold mt-1">Run complete{e.pr_url ? ` - ${e.pr_url}` : ''}</div>;
    case 'run_failed':
      return <div className="text-danger font-semibold mt-1">Run failed: {e.error}</div>;
    case 'run_canceled':
      return <div className="text-danger mt-1">Run canceled ({e.reason})</div>;
    case 'result':
      return <div className="text-faint">session finished (${Number(e.costUsd ?? 0).toFixed(4)})</div>;
    default:
      return null;
  }
}

// The run's diff moved to its own file (CLAUDE.md's 400-line rule); re-exported
// here so the Runs tab's existing import keeps working.
export { DiffView } from './DiffView';
