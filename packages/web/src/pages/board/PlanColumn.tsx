import { ListTodo, Sparkles } from 'lucide-react';
import { type AiDraft, type LastRun, type NeedYou, type RunEvent, type Task, type TaskDep } from '../../api';
import { NeedYouLine } from './NeedYou';
import { PlanRow, DraftRow } from './rows';
import { UmbrellaCard } from './UmbrellaCard';

// The Plan zone: Board owns every bit of state this reads and writes (drag,
// drop hints, live draft events), this just renders it. Split out so Board.tsx
// does not keep growing - see docs/architecture.md's file-size guidance.
//
// data-assistant-scroll names the column for the assistant's scroll action: the
// board has no page scroll, so "scroll down" means one of the three zones, and
// Plan comes first because it is the list people mean by default.
export function PlanColumn({
  mobileZone,
  autoRun,
  ready,
  backlog,
  planItems,
  drafts,
  draftEvents,
  prefix,
  lastRunByTask,
  prsByTask,
  depsByTask,
  budgetHeldByTask,
  needYou,
  subtaskCounts,
  childrenByParent,
  labelById,
  memberById,
  busyId,
  dropHint,
  onDragStart,
  onDraftDragStart,
  onDragEnd,
  allowDrop,
  dropOn,
  dropOnPlan,
  onOpenTask,
  onRun,
  onOpenDraft,
  onDismissDraft,
}: {
  mobileZone: 'plan' | 'console' | 'review';
  autoRun: boolean;
  ready: Task[];
  backlog: Task[];
  planItems: Task[];
  drafts: AiDraft[];
  draftEvents: Record<number, RunEvent>;
  prefix: string | null;
  lastRunByTask: Record<string, LastRun>;
  prsByTask: Record<string, string[]>;
  depsByTask: Record<string, TaskDep[]>;
  budgetHeldByTask?: Record<string, string>;
  // The exceptions queue: a Plan card it names says why in one line under itself.
  needYou?: NeedYou;
  // Product tasks plan, Phase 5b: which tasks are umbrellas (have subtasks) and
  // what their children are, so a row can render the aggregate card instead of
  // the plain one without a second fetch.
  subtaskCounts: Record<string, { total: number; done: number }>;
  childrenByParent: Map<number, Task[]>;
  labelById: Map<number, { color: string; name: string }>;
  memberById: Map<number, { name: string; avatar_color: string }>;
  busyId: number | null;
  dropHint: string | null;
  onDragStart: (t: Task) => void;
  // Task #137: a finished draft is dragged out of Drafting the same way a card
  // is dragged out of Backlog; Board decides what letting go of one means.
  onDraftDragStart: (d: AiDraft) => void;
  onDragEnd: () => void;
  allowDrop: (hint: string) => (e: React.DragEvent) => void;
  dropOn: (status: 'backlog' | 'ready', beforeId: number | null) => (e: React.DragEvent) => void;
  dropOnPlan: (beforeId: number | null) => (e: React.DragEvent) => void;
  onOpenTask: (id: number) => void;
  onRun: (t: Task) => void;
  onOpenDraft: (d: AiDraft) => void;
  onDismissDraft: (d: AiDraft) => void;
}) {
  // Product tasks plan, Phase 5b: a task with subtasks is an umbrella - it never
  // offers Run, and shows the aggregate plus its children instead of the plain
  // row. subtaskCounts is only populated for a task that has at least one
  // subtask, so its presence with a positive total is the umbrella test itself.
  const renderRow = (t: Task, onRowDrop: (e: React.DragEvent) => void) => (
    <div key={t.id}>
      {renderCard(t, onRowDrop)}
      <NeedYouLine item={needYou?.tasks[t.id]} />
    </div>
  );
  const renderCard = (t: Task, onRowDrop: (e: React.DragEvent) => void) => {
    const counts = subtaskCounts[t.id];
    if (counts && counts.total > 0) {
      return (
        <UmbrellaCard
          t={t}
          prefix={prefix}
          counts={counts}
          subtasks={childrenByParent.get(t.id) ?? []}
          blockers={depsByTask[t.id]}
          labelById={labelById}
          memberById={memberById}
          highlight={dropHint === `before-${t.id}`}
          onDragStart={() => onDragStart(t)}
          onDragEnd={onDragEnd}
          onDragOver={allowDrop(`before-${t.id}`)}
          onDrop={onRowDrop}
          onOpen={() => onOpenTask(t.id)}
          onOpenChild={onOpenTask}
        />
      );
    }
    return (
      <PlanRow
        t={t}
        prefix={prefix}
        lastRun={lastRunByTask[t.id]}
        prUrls={prsByTask[t.id]}
        blockers={depsByTask[t.id]}
        budgetHold={budgetHeldByTask?.[t.id]}
        labelById={labelById}
        memberById={memberById}
        busy={busyId === t.id}
        highlight={dropHint === `before-${t.id}`}
        onDragStart={() => onDragStart(t)}
        onDragEnd={onDragEnd}
        onDragOver={allowDrop(`before-${t.id}`)}
        onDrop={onRowDrop}
        onOpen={() => onOpenTask(t.id)}
        onRun={() => onRun(t)}
      />
    );
  };

  return (
    <section
      data-assistant-scroll="Plan"
      className={`flex-col min-h-0 bg-panel border border-bord rounded-xl overflow-hidden ${mobileZone === 'plan' ? 'flex' : 'hidden'} xl:flex`}
    >
      <header className="shrink-0 flex items-center gap-2 px-3.5 h-10 border-b border-bord">
        <ListTodo size={13} className="text-accent" />
        <span className="font-display text-[11.5px] font-bold text-muted uppercase tracking-wider">Plan</span>
        <span className="flex-1" />
        <span className="text-[11px] text-faint">{ready.length + backlog.length + drafts.length}</span>
      </header>
      <div className="flex-1 min-h-0 overflow-y-auto p-2">
        {autoRun ? (
          <>
            <div
              className={`rounded-lg min-h-16 transition-colors ${dropHint === 'ready' ? 'bg-accent-soft' : ''}`}
              onDragOver={allowDrop('ready')}
              onDrop={dropOn('ready', null)}
            >
              <div className="px-1.5 pt-1 pb-1.5 font-display text-[10.5px] font-bold uppercase tracking-wider text-accent flex items-center gap-1.5">
                Up next
                {autoRun ? (
                  <span className="text-ok normal-case font-medium tracking-normal">· Friday pulls from here</span>
                ) : (
                  <span className="text-faint normal-case font-medium tracking-normal">· intake paused</span>
                )}
              </div>
              {ready.length === 0 && (
                <div className="px-1.5 pb-2 text-[12px] text-faint">Drag tasks here to queue them.</div>
              )}
              {ready.map(t => renderRow(t, dropOn('ready', t.id)))}
            </div>
            {/* The ready line is the boundary a person aims at when pulling a card
                up out of Backlog, so it belongs to the Up next drop target: a band
                with the line across its middle rather than a hairline sitting
                between two margins, which hit-tested as nothing and let a drop
                there fall silently on the floor. */}
            <div
              className="relative flex h-6 items-center"
              onDragOver={allowDrop('ready')}
              onDrop={dropOn('ready', null)}
            >
              <div className="flex-1 border-t border-dashed border-accent/50" />
              <span className="absolute right-1 top-1/2 -translate-y-1/2 bg-panel px-1.5 text-[8.5px] font-bold tracking-wider text-accent/80 uppercase">
                ready line
              </span>
            </div>
            <div
              className={`rounded-lg pb-6 min-h-16 transition-colors ${dropHint === 'backlog' ? 'bg-accent-soft' : ''}`}
              onDragOver={allowDrop('backlog')}
              onDrop={dropOn('backlog', null)}
            >
              <div className="px-1.5 pb-1.5 font-display text-[10.5px] font-bold uppercase tracking-wider text-faint">
                Backlog
              </div>
              {backlog.length === 0 && (
                <div className="px-1.5 text-[12px] text-faint">Nothing here. New ideas land in Backlog.</div>
              )}
              {backlog.map(t => renderRow(t, dropOn('backlog', t.id)))}
            </div>
          </>
        ) : (
          // Auto-run off: the Ready/Backlog split does nothing (nothing pulls from
          // Ready), so Plan is one list ordered by position alone; dropping a task
          // reorders it without moving it between statuses.
          <div
            className={`rounded-lg pb-6 min-h-16 transition-colors ${dropHint === 'plan' ? 'bg-accent-soft' : ''}`}
            onDragOver={allowDrop('plan')}
            onDrop={dropOnPlan(null)}
          >
            {planItems.length === 0 && (
              <div className="px-1.5 pb-2 text-[12px] text-faint">
                Nothing planned yet. Press New task and say what you want done.
              </div>
            )}
            {planItems.map(t => renderRow(t, dropOnPlan(t.id)))}
          </div>
        )}
        {/* Drafts the AI is still writing are not tickets yet, so they sit at the
            foot of the column, below everything real, until they are confirmed. */}
        {drafts.length > 0 && (
          <div className="mt-2">
            <div className="mb-2 border-t border-dashed border-accent/40" />
            <div className="px-1.5 pb-1.5 font-display text-[10.5px] font-bold uppercase tracking-wider text-accent flex items-center gap-1.5">
              <Sparkles size={10} /> Drafting
              <span className="text-faint normal-case font-medium tracking-normal">
                · written by AI, yours to confirm
              </span>
            </div>
            <div className="flex flex-col gap-2">
              {drafts.map(d => (
                <DraftRow
                  key={d.id}
                  d={d}
                  liveEvent={draftEvents[d.id] ?? d.last_event}
                  onDragStart={() => onDraftDragStart(d)}
                  onDragEnd={onDragEnd}
                  onOpen={() => onOpenDraft(d)}
                  onDismiss={() => onDismissDraft(d)}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
