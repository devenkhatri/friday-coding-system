import {
  ListTree,
  Ban,
  AlertTriangle,
  GitBranch,
  Play,
  MessageSquare,
  ExternalLink,
  Check,
  RotateCcw,
  Sparkles,
  X,
} from 'lucide-react';
import { type AiDraft, type LastRun, type RunEvent, type Task, type TaskDep } from '../../api';
import { Avatar, formatTaskId, PriorityBadge, Spinner } from '../../ui';
import { FixConflictsButton } from './FixConflictsButton';
import { draftLine, elapsedLabel, firstLine } from './shared';

// ---------- plan row ----------

export function PlanRow({
  t,
  prefix,
  lastRun,
  prUrls,
  blockers,
  budgetHold,
  labelById,
  memberById,
  busy,
  highlight,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
  onOpen,
  onRun,
}: {
  t: Task;
  prefix: string | null;
  lastRun?: LastRun;
  prUrls?: string[];
  blockers?: TaskDep[];
  // Why the scheduler will not start this task by itself: its feature has used up
  // its Autopilot turn or hour cap. Starting it by hand still works.
  budgetHold?: string;
  labelById: Map<number, { color: string; name: string }>;
  memberById: Map<number, { name: string; avatar_color: string }>;
  busy: boolean;
  highlight: boolean;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDragOver: (e: React.DragEvent) => void;
  onDrop: (e: React.DragEvent) => void;
  onOpen: () => void;
  onRun: () => void;
}) {
  const failed = lastRun && ['failed', 'canceled'].includes(lastRun.status);
  const labels = t.label_ids.map(id => labelById.get(id)).filter(Boolean) as { color: string; name: string }[];
  const assignee = t.assignee_id ? memberById.get(t.assignee_id) : null;
  const overdue = t.due_date && new Date(t.due_date + 'T23:59:59') < new Date();
  return (
    <div
      draggable
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onClick={onOpen}
      className={`group relative flex items-center gap-2 px-2 py-1.5 rounded-lg cursor-pointer border transition-colors ${
        highlight ? 'border-accent bg-accent-soft' : 'border-transparent hover:bg-panel2 hover:border-bord'
      }`}
    >
      <PriorityBadge p={t.priority} />
      <span className="text-[10.5px] text-faint font-medium shrink-0">{formatTaskId(prefix, t.task_number, t.id)}</span>
      <span className="text-[12.5px] text-ink line-clamp-2 flex-1 leading-snug">
        {t.parent_id && <ListTree size={10} className="inline mr-1 text-faint" />}
        {t.title}
      </span>
      {/* Task #79: why a Ready card the scheduler is not starting is not starting -
          it is waiting on an unfinished sibling from the same whiteboard breakdown
          (services/scheduler.ts gates on the same task_deps rows). */}
      {blockers && blockers.length > 0 && (
        <span
          title={`Waits for ${blockers.map(b => b.title).join(', ')}`}
          className="shrink-0 px-1.5 h-4.5 rounded-full bg-panel2 border border-bord text-[10px] font-medium text-faint inline-flex items-center gap-1"
        >
          <Ban size={9} /> Blocked by {formatTaskId(prefix, blockers[0].task_number, blockers[0].id)}
          {blockers.length > 1 ? ` +${blockers.length - 1}` : ''}
        </span>
      )}
      {budgetHold && (
        <span
          title={budgetHold}
          className="shrink-0 px-1.5 h-4.5 rounded-full bg-panel2 border border-bord text-[10px] font-medium text-faint inline-flex items-center gap-1"
        >
          <Ban size={9} /> Feature budget used
        </span>
      )}
      {failed && <AlertTriangle size={11} className="text-danger shrink-0" />}
      {prUrls?.map(url => (
        <a
          key={url}
          href={url}
          target="_blank"
          rel="noreferrer"
          onClick={e => e.stopPropagation()}
          title="Open pull request"
          className="text-accent hover:brightness-125 shrink-0"
        >
          <GitBranch size={11} />
        </a>
      ))}
      {t.due_date && (
        <span
          className={`text-[10px] font-medium shrink-0 ${overdue ? 'text-danger' : 'text-faint'}`}
          title={`Due ${t.due_date}`}
        >
          {new Date(t.due_date + 'T12:00:00').toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}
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
      <button
        onClick={e => {
          e.stopPropagation();
          onRun();
        }}
        disabled={busy}
        title="Run now"
        className="hover-reveal absolute right-1.5 w-5.5 h-5.5 rounded-md bg-accent text-accent-fg items-center justify-center hover:brightness-110 disabled:opacity-50"
      >
        <Play size={10} fill="currentColor" />
      </button>
    </div>
  );
}

// A failed draft's error is a raw exception message, not a sentence written for
// a person, so it needs the nudge to retry appended - without doubling up the
// full stop when the error already ends with one.
function failedLine(error: string | null): string {
  const text = (error ?? '').trim();
  const stop = text.endsWith('.') ? '' : '.';
  return `${text}${stop} Open it to try again.`;
}

// ---------- draft row ----------

// One press of Generate/Improve with AI, from the moment it starts to the moment the
// human takes the finished ticket into the review. A running row narrates the agent's
// live steps; every row opens the dialog, which shows the same draft at whatever stage
// it has reached.
export function DraftRow({
  d,
  liveEvent,
  onDragStart,
  onDragEnd,
  onOpen,
  onDismiss,
}: {
  d: AiDraft;
  liveEvent: RunEvent | null | undefined;
  onDragStart: () => void;
  onDragEnd: () => void;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const running = d.status === 'running';
  const failed = d.status === 'error';
  // Task #137: a finished draft is a whole ticket, so it can be dragged into
  // Plan to be created there and then instead of being opened first. One still
  // being written has no ticket yet and a failed one never got that far, so
  // neither picks up - the only way on with those is the dialog.
  const confirmable = !running && !failed;
  const heading = d.draft?.title || d.input?.title || firstLine(d.input?.description) || 'New ticket';
  const step = running ? draftLine(liveEvent ?? { type: '' }) || 'Waking the agent up' : '';
  return (
    <div
      draggable={confirmable}
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onClick={onOpen}
      className={`group relative px-2 py-1.5 rounded-lg border transition-colors cursor-pointer ${
        running
          ? 'border-accent/40 bg-accent-soft/40 hover:border-accent'
          : failed
            ? 'border-danger/50 bg-danger-soft hover:border-danger'
            : 'border-accent/60 bg-accent-soft hover:border-accent'
      }`}
    >
      <div className="flex items-center gap-2">
        {running ? (
          <Spinner className="shrink-0" />
        ) : failed ? (
          <AlertTriangle size={12} className="text-danger shrink-0" />
        ) : (
          <Sparkles size={12} className="text-accent shrink-0" />
        )}
        <span className="text-[12.5px] text-ink truncate flex-1 leading-snug" title={heading}>
          {heading}
        </span>
        <span className="text-[10px] text-faint shrink-0">{elapsedLabel(d.created_at)}</span>
        <button
          onClick={e => {
            e.stopPropagation();
            onDismiss();
          }}
          title={running ? 'Stop writing this ticket' : 'Discard this draft'}
          className="text-faint hover:text-danger transition-colors shrink-0"
        >
          <X size={12} />
        </button>
      </div>
      {running && (
        <div className="mt-1 text-[11px] font-mono text-muted truncate" title={step}>
          {step}
        </div>
      )}
      {!running && (
        <div className={`mt-1 text-[11px] leading-snug line-clamp-2 ${failed ? 'text-danger' : 'text-muted'}`}>
          {/* Task #137: a drag creates the ticket without anyone reading it, so
              the row has to say so - otherwise the only way to find out is to
              have done it by accident. */}
          {failed ? failedLine(d.error) : 'Ready for you - open it to check it, or drag it up into Plan to create it.'}
        </div>
      )}
    </div>
  );
}

// ---------- review row ----------

export function ReviewRow({
  t,
  prefix,
  lastRun,
  prUrls,
  openUpdateCount,
  busy,
  onOpen,
  onFinish,
  onFixConflicts,
  onFold,
}: {
  t: Task;
  prefix: string | null;
  lastRun?: LastRun;
  prUrls?: string[];
  openUpdateCount?: number;
  busy: boolean;
  onOpen: () => void;
  onFinish: (action: 'approve' | 'reopen') => void;
  onFixConflicts: () => void;
  onFold: () => void;
}) {
  const stop = (e: React.MouseEvent) => e.stopPropagation();
  const prs = prUrls?.length ? prUrls : lastRun?.pr_url ? [lastRun.pr_url] : [];
  return (
    <div
      onClick={onOpen}
      className="rounded-[10px] border border-bord bg-panel2 px-3 py-2.5 cursor-pointer hover:border-ok/60 transition-colors"
    >
      <div className="flex items-center gap-2 mb-1">
        <span className="text-[10.5px] text-faint font-medium">{formatTaskId(prefix, t.task_number, t.id)}</span>
        <span className="text-[12.5px] font-medium text-ink truncate flex-1 leading-snug">{t.title}</span>
        <MessageSquare size={11} className="text-faint shrink-0" />
      </div>
      {(lastRun?.diff_stat || prs.length > 0) && (
        <div className="text-[10.5px] font-mono text-muted mb-2 truncate flex items-center gap-2">
          {lastRun?.diff_stat && <span className="truncate">{lastRun.diff_stat}</span>}
          {prs.map((pr, i) => (
            <a
              key={pr}
              href={pr}
              target="_blank"
              rel="noreferrer"
              onClick={stop}
              className="inline-flex items-center gap-0.5 text-accent hover:underline shrink-0"
            >
              {prs.length > 1 ? `PR ${i + 1}` : 'PR'} <ExternalLink size={9} />
            </a>
          ))}
        </div>
      )}
      {!!openUpdateCount && (
        // A nudge, not a gate: approving works exactly the same whether or not
        // this is ever clicked.
        <div className="text-[10.5px] text-faint mb-1.5 flex items-center gap-1.5" onClick={stop}>
          <span>
            {openUpdateCount} update{openUpdateCount === 1 ? '' : 's'} not in the spec yet
          </span>
          <button onClick={onFold} className="text-accent hover:underline font-medium">
            Fold
          </button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5" onClick={stop}>
        <button
          disabled={busy}
          onClick={() => onFinish('approve')}
          className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 h-6.5 text-[11px] font-semibold px-1.5 rounded-md bg-ok-soft text-ok hover:brightness-110 disabled:opacity-50"
        >
          <Check size={11} /> Approve
        </button>
        <button
          disabled={busy}
          onClick={() => onFinish('reopen')}
          className="inline-flex items-center gap-1 whitespace-nowrap shrink-0 h-6.5 text-[11px] font-semibold px-1.5 rounded-md bg-panel3 text-muted hover:text-ink disabled:opacity-50"
        >
          <RotateCcw size={11} /> Reopen
        </button>
        {prs.length > 0 && <FixConflictsButton disabled={busy} onClick={onFixConflicts} />}
      </div>
    </div>
  );
}
