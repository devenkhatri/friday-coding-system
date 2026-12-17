import { useState } from 'react';
import { Ban, Check, ChevronDown, ChevronRight, Layers, ListChecks, ListTree } from 'lucide-react';
import { type DocBreakdownResult, type Task, type TaskDep } from '../../api';
import { Avatar, Badge, Button, formatTaskId, PriorityBadge, Spinner, StatusDot, toastError } from '../../ui';
import { AutopilotBadge } from '../../components/AutopilotBadge';
import { breakdownDoc } from '../docs/helpers';

// Product tasks plan, Phase 5b: a task with subtasks is an umbrella - its own
// status already mirrors theirs (done when every child is, running when one
// is, and so on: services/tasks.ts triggers), and starting it directly is
// refused server-side ("this task is an umbrella for its subtasks: start them
// instead"). So this card never offers Run; it shows the aggregate and, one
// click away, every child - without leaving the board to see which one to
// open next. Collapsed by default: most of the time the count alone answers
// the question, and this is local state, not remembered across a reload.

const dotStatus = (status: string): string =>
  status === 'done' ? 'done' : status === 'running' ? 'running' : status === 'waiting' ? 'waiting' : 'pending';

// The console zone's subtitle: which children Friday is actively working on,
// and which are stalled on a person - computed from the children's own
// statuses, since the umbrella never has a run of its own to read a line from.
function consoleLine(subtasks: Task[]): string {
  const running = subtasks.filter(c => c.status === 'running').map(c => c.title);
  const waiting = subtasks.filter(c => c.status === 'waiting').map(c => c.title);
  const parts: string[] = [];
  if (running.length) parts.push(`Running: ${running.join(', ')}`);
  if (waiting.length) parts.push(`Waiting on a person: ${waiting.join(', ')}`);
  return parts.join(' · ');
}

// Workflow simplification plan, Phase 4, "Long plans": a plan document with
// phases proposes one wave of tickets at a time, and offers the next wave
// once every ticket the current one made is done. The button lives here,
// not in the card's caller, because it owns its own request and its own
// busy state - exactly like PlanBadge's own "Break down" button
// (pages/docs/PlanBadge.tsx) does for a document that has not been broken
// down at all. Exported so a done umbrella shown outside this card's own
// zones (the Done archive) can offer the same action without a second copy
// of the request.
export function NextWaveButton({
  projectId,
  docId,
  onOpened,
}: {
  projectId: string;
  docId: number;
  onOpened: (result: DocBreakdownResult) => void;
}) {
  const [busy, setBusy] = useState(false);
  const run = async (e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    setBusy(true);
    try {
      onOpened(await breakdownDoc(projectId, docId));
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button size="sm" variant="primary" onClick={e => void run(e)} disabled={busy}>
      {busy ? <Spinner /> : <ListChecks size={12} />} Next wave
    </Button>
  );
}

export function UmbrellaCard({
  t,
  prefix,
  counts,
  subtasks,
  blockers,
  labelById,
  memberById,
  highlight = false,
  zone = 'plan',
  busy,
  // Workflow simplification plan, Phase 4: set when this umbrella was made from
  // a plan document's breakdown (the doc whose umbrella_task_id is this task's
  // id - see BoardData.planDocByTask). Next wave shows only once every current
  // child is done, whatever zone the card happens to be rendered in - which in
  // practice is only ever the Done archive, since the umbrella's own status
  // reaches 'done' at the same moment its last child does (db/migrations.ts's
  // umbrella status triggers check "every child done" first).
  projectId,
  planDocId,
  onNextWave,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
  onOpen,
  onOpenChild,
  onFinish,
}: {
  t: Task;
  prefix: string | null;
  counts: { total: number; done: number };
  subtasks: Task[];
  blockers?: TaskDep[];
  labelById: Map<number, { color: string; name: string }>;
  memberById: Map<number, { name: string; avatar_color: string }>;
  highlight?: boolean;
  // Plan: the ordinary card, draggable between Ready and Backlog. Console: adds
  // the "who's running" line, no run strip or cancel button. Review: adds the
  // review line and, when a handler is given, a Mark done action.
  zone?: 'plan' | 'console' | 'review';
  busy?: boolean;
  projectId?: string;
  planDocId?: number | null;
  onNextWave?: (result: DocBreakdownResult) => void;
  onDragStart?: () => void;
  onDragEnd?: () => void;
  onDragOver?: (e: React.DragEvent) => void;
  onDrop?: (e: React.DragEvent) => void;
  onOpen: () => void;
  onOpenChild: (id: number) => void;
  onFinish?: (action: 'approve' | 'reopen') => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const labels = t.label_ids.map(id => labelById.get(id)).filter(Boolean) as { color: string; name: string }[];
  const assignee = t.assignee_id ? memberById.get(t.assignee_id) : null;
  const pct = counts.total > 0 ? Math.round((counts.done / counts.total) * 100) : 0;
  const draggable = zone === 'plan';

  return (
    <div
      draggable={draggable}
      onDragStart={draggable ? onDragStart : undefined}
      onDragEnd={draggable ? onDragEnd : undefined}
      onDragOver={draggable ? onDragOver : undefined}
      onDrop={draggable ? onDrop : undefined}
      className={`rounded-lg border transition-colors ${
        highlight ? 'border-accent bg-accent-soft' : 'border-transparent hover:border-bord hover:bg-panel2'
      }`}
    >
      <div
        onClick={onOpen}
        data-testid="umbrella-row"
        className="flex flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1.5 cursor-pointer"
      >
        <PriorityBadge p={t.priority} />
        <span className="text-[10.5px] text-faint font-medium shrink-0">
          {formatTaskId(prefix, t.task_number, t.id)}
        </span>
        <span className="text-[12.5px] text-ink line-clamp-2 flex-1 min-w-36 leading-snug">
          <ListTree size={10} className="inline mr-1 text-faint" />
          {t.title}
        </span>
        {/* The chips travel as one group, so when the card is narrow they drop below the
            title together instead of squeezing it to a few letters. */}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          {blockers && blockers.length > 0 && (
            <span
              title={`Waits for ${blockers.map(b => b.title).join(', ')}`}
              className="shrink-0 px-1.5 h-4.5 rounded-full bg-panel2 border border-bord text-[10px] font-medium text-faint inline-flex items-center gap-1"
            >
              <Ban size={9} /> Blocked by {formatTaskId(prefix, blockers[0].task_number, blockers[0].id)}
              {blockers.length > 1 ? ` +${blockers.length - 1}` : ''}
            </span>
          )}
          {labels.slice(0, 1).map(l => (
            <span
              key={l.name}
              className="w-2 h-2 rounded-full shrink-0"
              style={{ backgroundColor: l.color }}
              title={l.name}
            />
          ))}
          {assignee && <Avatar name={assignee.name} color={assignee.avatar_color} size={16} />}
          <AutopilotBadge driving={t.driving} by={t.driving_by} className="shrink-0" />
          <Badge title="Runs through its subtasks" className="shrink-0">
            <Layers size={9} /> Umbrella
          </Badge>
          <button
            onClick={e => {
              e.stopPropagation();
              setExpanded(x => !x);
            }}
            title={expanded ? 'Collapse subtasks' : 'Expand subtasks'}
            className="shrink-0 text-faint hover:text-ink transition-colors"
          >
            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          </button>
        </div>
      </div>
      <div className="px-2 pb-1.5 flex items-center gap-2">
        <div className="flex-1 h-1 rounded-full bg-panel3 overflow-hidden">
          <div className="h-full bg-accent" style={{ width: `${pct}%` }} />
        </div>
        <span className="text-[10.5px] text-faint shrink-0">
          {counts.done} of {counts.total} done
        </span>
      </div>
      {projectId != null && planDocId != null && onNextWave && counts.total > 0 && counts.done === counts.total && (
        <div className="px-2 pb-1.5" onClick={e => e.stopPropagation()}>
          <NextWaveButton projectId={projectId} docId={planDocId} onOpened={onNextWave} />
        </div>
      )}
      {zone === 'console' && consoleLine(subtasks) && (
        <div className="px-2 pb-1.5 text-[10.5px] text-faint truncate" title={consoleLine(subtasks)}>
          {consoleLine(subtasks)}
        </div>
      )}
      {zone === 'review' && (
        <div className="px-2 pb-1.5 flex items-center gap-2">
          <span className="text-[10.5px] text-faint flex-1">All subtasks are in review or done</span>
          {onFinish && (
            <button
              disabled={busy}
              onClick={e => {
                e.stopPropagation();
                onFinish('approve');
              }}
              title="Mark this task done"
              className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 h-6.5 text-[11px] font-semibold px-1.5 rounded-md bg-ok-soft text-ok hover:brightness-110 disabled:opacity-50"
            >
              <Check size={11} /> Mark done
            </button>
          )}
        </div>
      )}
      {expanded && (
        <div className="px-2 pb-2 space-y-0.5">
          {subtasks.map(c => (
            <button
              key={c.id}
              onClick={e => {
                e.stopPropagation();
                onOpenChild(c.id);
              }}
              className="flex items-center gap-2 w-full px-2 h-6.5 rounded-md hover:bg-panel3 transition-colors text-left"
            >
              <StatusDot status={dotStatus(c.status)} />
              <span className="text-[10.5px] text-faint shrink-0">{formatTaskId(prefix, c.task_number, c.id)}</span>
              <span
                className={`text-[12px] flex-1 truncate ${c.status === 'done' ? 'line-through text-muted' : 'text-ink'}`}
              >
                {c.title}
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
