import { Ban, ListTree, Plus } from 'lucide-react';
import type { ProjectDetail, Task, TaskDep, TaskDetail } from '../../../../api';
import { formatTaskId, PriorityBadge, StatusDot } from '../../../../ui';
import { SectionTitle } from './parts';

// Subtasks and ticket order describe what the task is, so they moved here from
// the Details sheet rather than the rail (docs/task-tabs-plan.md, "The rail").
// The row and "waits for" chip logic is copied from DetailsSheet.tsx - that file
// is deleted alongside the sheet it belonged to - rather than imported from it.

// How a task's status reads as a dot in a list of tickets.
function dotStatus(status: string | undefined): string {
  if (status === 'done') return 'done';
  if (status === 'running') return 'running';
  if (status === 'waiting') return 'waiting';
  return 'pending';
}

// One ticket in a list: a subtask, or a sibling this one waits on or blocks.
function TaskRow({
  row,
  prefix,
  lead,
  trailing,
  onOpen,
}: {
  row: { id: number; task_number?: number; title: string; status?: string };
  prefix: string | null;
  lead?: string;
  trailing?: React.ReactNode;
  onOpen: () => void;
}) {
  return (
    <button
      onClick={onOpen}
      className="flex items-center gap-2 w-full px-3 h-9 bg-panel2 border border-bord rounded-lg hover:border-accent/60 transition-colors text-left"
    >
      <StatusDot status={dotStatus(row.status)} />
      {lead && <span className="text-[10.5px] text-faint uppercase tracking-wide shrink-0">{lead}</span>}
      <span className="text-[11.5px] text-faint shrink-0">{formatTaskId(prefix, row.task_number, row.id)}</span>
      <span
        className={`text-[12.5px] flex-1 truncate ${row.status === 'done' ? 'line-through text-muted' : 'text-ink'}`}
      >
        {row.title}
      </span>
      {trailing}
    </button>
  );
}

export function Subtasks({
  data,
  project,
  onOpenTask,
  onNewSubtask,
  depsByTask,
}: {
  data: TaskDetail;
  project: ProjectDetail;
  onOpenTask: (id: number) => void;
  onNewSubtask: () => void;
  depsByTask?: Record<string, TaskDep[]>;
}) {
  const { task, subtasks } = data;
  const prefix = project.project.prefix;
  const subDone = subtasks.filter(s => s.status === 'done').length;
  const deps: { key: string; lead: string; row: TaskDep }[] = [
    ...data.blockers.map(b => ({ key: `blocker-${b.id}`, lead: 'Waits for', row: b })),
    ...data.blocking.map(b => ({ key: `blocking-${b.id}`, lead: 'Blocks', row: b })),
  ];

  // A subtask of a subtask does not exist yet (docs/product-tasks-plan.md), so a
  // task that already has a parent never shows its own Subtasks section - it
  // matches DetailsSheet.tsx, which hid the section the same way.
  if (task.parent_id)
    return deps.length > 0 ? <TicketOrder deps={deps} prefix={prefix} onOpenTask={onOpenTask} /> : null;

  return (
    <>
      <section className="mb-6">
        <SectionTitle
          icon={<ListTree size={12} />}
          right={
            <button
              onClick={onNewSubtask}
              className="text-faint hover:text-ink transition-colors inline-flex items-center gap-1 text-[12px]"
            >
              <Plus size={12} /> New subtask
            </button>
          }
        >
          Subtasks
          {subtasks.length > 0 && (
            <span className="text-faint normal-case tracking-normal font-medium">
              {' '}
              · {subDone}/{subtasks.length} done
            </span>
          )}
        </SectionTitle>
        {subtasks.length === 0 ? (
          <div className="text-[13px] text-faint">None yet. Break bigger work into independently runnable pieces.</div>
        ) : (
          <div className="space-y-1">
            {subtasks.map((s: Task) => {
              // Only a blocker that is itself one of these subtasks counts as
              // "among its siblings" (docs/product-tasks-plan.md, Phase 5b).
              const waitsFor = (depsByTask?.[s.id] ?? []).filter(b => subtasks.some(x => x.id === b.id));
              return (
                <TaskRow
                  key={s.id}
                  row={s}
                  prefix={prefix}
                  trailing={
                    <>
                      {waitsFor.length > 0 && (
                        <div className="flex items-center gap-1 flex-wrap justify-end max-w-[55%]">
                          {waitsFor.map(b => (
                            <span
                              key={b.id}
                              title={`Waits for ${b.title}`}
                              className="px-1.5 h-4.5 rounded-full bg-panel border border-bord text-[10px] font-medium text-faint inline-flex items-center gap-1 shrink-0"
                            >
                              <Ban size={9} /> {formatTaskId(prefix, b.task_number, b.id)}
                            </span>
                          ))}
                        </div>
                      )}
                      <PriorityBadge p={s.priority} />
                    </>
                  }
                  onOpen={() => onOpenTask(s.id)}
                />
              );
            })}
          </div>
        )}
      </section>

      {deps.length > 0 && <TicketOrder deps={deps} prefix={prefix} onOpenTask={onOpenTask} />}
    </>
  );
}

// Which siblings this ticket waits on, and which wait on it - the other side of
// a whiteboard breakdown's ordering.
function TicketOrder({
  deps,
  prefix,
  onOpenTask,
}: {
  deps: { key: string; lead: string; row: TaskDep }[];
  prefix: string | null;
  onOpenTask: (id: number) => void;
}) {
  return (
    <section className="mb-6">
      <SectionTitle icon={<Ban size={12} />}>Ticket order</SectionTitle>
      <div className="space-y-1">
        {deps.map(d => (
          <TaskRow key={d.key} row={d.row} prefix={prefix} lead={d.lead} onOpen={() => onOpenTask(d.row.id)} />
        ))}
      </div>
    </section>
  );
}
