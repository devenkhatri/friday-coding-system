import { useEffect, useState } from 'react';
import {
  X,
  Pencil,
  Play,
  Ban,
  ListTree,
  Check,
  ClipboardCheck,
  RotateCcw,
  ExternalLink,
  MessageSquareReply,
} from 'lucide-react';
import { type ProjectDetail, type TaskDetail } from '../../../api';
import { Button, formatTaskId, Input, StatusDot, timeAgo } from '../../../ui';
import { scrollToKey, useGenerateEvidence, useNow } from '../hooks';
import { AutopilotBadge } from '../../../components/AutopilotBadge';
import { HeaderMenu } from './HeaderMenu';
import { deleteBlockedReason, headerState, isReviewLabel, useStopRun, type HeaderState } from './state';

// The header says three things and no more (docs/task-page-plan.md, "Header"):
// which ticket this is, where the work stands in one plain sentence, and the one
// thing a person is most likely to do about it. Everything else - the fields, the
// export, the delete - is behind the overflow menu or on the rail beside the tabs.

export function Header({
  data,
  project,
  patch,
  start,
  starting,
  finish,
  onClose,
  onOpenTask,
  onDelete,
}: {
  data: TaskDetail;
  project: ProjectDetail;
  patch: (b: Record<string, unknown>) => Promise<void>;
  start: () => Promise<void>;
  starting: boolean;
  finish: (action: 'approve' | 'reopen') => Promise<void>;
  onClose: () => void;
  onOpenTask: (id: number) => void;
  onDelete?: () => Promise<void>;
}) {
  const { task, parent } = data;
  const [editingTitle, setEditingTitle] = useState(false);
  const [title, setTitle] = useState(task.title);
  useEffect(() => setTitle(task.title), [task.title]);

  const saveTitle = () => {
    setEditingTitle(false);
    if (title.trim() && title !== task.title) void patch({ title });
    else setTitle(task.title);
  };

  const creator = task.created_by ? project.members.find(m => m.id === task.created_by) : null;
  const state = headerState(data);
  // Product tasks plan, Phase 5a and 5b: a task with subtasks is an umbrella -
  // it never runs itself (services/startTask.ts refuses with "this task is an
  // umbrella for its subtasks: start them instead"), so every run control a
  // plain task's primary action shows (Start working, Stop, Run again) makes no
  // sense on one and is replaced by the one true fact about it.
  const isUmbrella = data.subtasks.length > 0;
  // The elapsed minutes in "Friday is working · ... · 12 min" is read fresh on
  // every render, but nothing here re-renders on its own between refetches - so
  // tick every 30 seconds while there is an elapsed count to age.
  useNow(state.id === 'working' ? 30_000 : null);
  const stop = useStopRun(data.activeRun?.id ?? null);
  const evidence = useGenerateEvidence(task.id);

  // Same eligibility Start has always had: a repository to run against, and a
  // workflow to run on it.
  const workflow =
    project.workflows.find(w => w.id === task.workflow_id) ??
    project.workflows.find(w => w.id === project.project.default_workflow_id) ??
    project.workflows[0];
  const canStart = project.repos.length > 0 && !!workflow;

  return (
    <div className="px-6 pt-4 pb-3 border-b border-bord shrink-0">
      {parent && (
        <button
          onClick={() => onOpenTask(parent.id)}
          className="text-[12px] text-muted hover:text-accent transition-colors inline-flex items-center gap-1 mb-1"
        >
          <ListTree size={12} /> Part of {formatTaskId(project.project.prefix, parent.task_number, parent.id)}{' '}
          {parent.title}
        </button>
      )}
      {/* At phone width the title takes a full row of its own (id and actions above it),
          so a long title is never squeezed to a word a line beside the buttons. */}
      <div data-testid="header-top" className="flex flex-wrap items-start gap-x-3 gap-y-1 sm:flex-nowrap">
        <span className="text-[14px] text-faint font-semibold mt-1.5 max-sm:mr-auto">
          {formatTaskId(project.project.prefix, task.task_number, task.id)}
        </span>
        {editingTitle ? (
          <Input
            autoFocus
            value={title}
            onChange={e => setTitle(e.target.value)}
            onBlur={saveTitle}
            onKeyDown={e => {
              if (e.key === 'Enter') saveTitle();
            }}
            className="text-[18px] font-semibold h-10! max-sm:order-last max-sm:basis-full"
          />
        ) : (
          <h2 className="text-[20px] font-semibold text-ink-strong leading-snug flex-1 min-w-0 group text-balance max-sm:order-last max-sm:basis-full">
            {task.title}
            <button
              onClick={() => setEditingTitle(true)}
              className="hover-fade ml-2 text-faint hover:text-ink align-middle"
            >
              <Pencil size={14} />
            </button>
          </h2>
        )}
        <PrimaryAction
          state={state}
          isUmbrella={isUmbrella}
          canStart={canStart}
          starting={starting}
          stopping={stop.busy}
          onStart={() => void start()}
          onStop={() => void stop.run()}
          onApprove={() => void finish('approve')}
        />
        <HeaderMenu
          state={state}
          isUmbrella={isUmbrella}
          onStop={() => void stop.run()}
          onSendBack={() => void finish('reopen')}
          onRunAgain={() => void start()}
          onGenerateEvidence={() => void evidence.run()}
          taskId={task.id}
          taskTitle={task.title}
          onDelete={onDelete}
          deleteBlocked={deleteBlockedReason(data)}
        />
        <Button variant="ghost" size="sm" onClick={onClose} aria-label="Close">
          <X size={16} />
        </Button>
      </div>
      <div className="mt-2 flex items-center gap-2 flex-wrap">
        {/* One unit: at phone width the row wraps, and the dot must go with its label. */}
        <span data-testid="header-status" className="inline-flex items-center gap-2 min-w-0">
          <StatusDot status={state.dot} />
          <span className="text-[13.5px] text-ink leading-snug">{state.line}</span>
        </span>
        <AutopilotBadge driving={task.driving} by={task.driving_by} />
        {state.pr && (
          <a
            href={state.pr.url}
            target="_blank"
            rel="noreferrer"
            className="text-[13px] text-accent hover:underline inline-flex items-center gap-1"
          >
            · {state.pr.label} <ExternalLink size={11} className="shrink-0" />
          </a>
        )}
        {state.id === 'review' && <span className="text-[11px] text-faint">shortcuts: a approve · r reopen</span>}
      </div>
      <div className="text-[12px] text-muted mt-1">
        Opened {timeAgo(task.created_at)}
        {creator ? (
          <>
            {' '}
            by <b className="text-ink font-medium">{creator.name}</b>
          </>
        ) : (
          ''
        )}
        {task.updated_at && <> · updated {timeAgo(task.updated_at)}</>}
      </div>
    </div>
  );
}

// One button, named for the one thing this state is waiting on. Done has none:
// there is nothing left to press, and Run again lives in the menu.
function PrimaryAction({
  state,
  isUmbrella,
  canStart,
  starting,
  stopping,
  onStart,
  onStop,
  onApprove,
}: {
  state: HeaderState;
  isUmbrella: boolean;
  canStart: boolean;
  starting: boolean;
  stopping: boolean;
  onStart: () => void;
  onStop: () => void;
  onApprove: () => void;
}) {
  const cls = 'shrink-0 mt-0.5';
  // An umbrella never runs itself, so Start working, Stop and Run again would
  // all be a lie here - the one thing worth saying instead is where the work
  // actually happens.
  if (isUmbrella)
    return (
      <span className={`text-[12px] text-muted inline-flex items-center gap-1.5 max-sm:hidden ${cls}`}>
        <ListTree size={13} /> This task runs through its subtasks.
      </span>
    );
  if (state.id === 'working')
    return (
      <Button variant="danger" size="sm" onClick={onStop} disabled={stopping} className={cls}>
        <Ban size={13} /> Stop
      </Button>
    );
  // Both land on the same card - the step the question is parked on - but a
  // plan gate is asking to be read, not replied to, so it says what it is.
  if (state.id === 'needsYou') {
    const plan = isReviewLabel(state.answerLabel);
    return (
      <Button
        variant="primary"
        size="sm"
        onClick={() => state.answerKey && scrollToKey(state.answerKey)}
        className={cls}
      >
        {plan ? <ClipboardCheck size={13} /> : <MessageSquareReply size={13} />} {state.answerLabel ?? 'Answer'}
      </Button>
    );
  }
  if (state.id === 'review')
    return (
      <Button variant="primary" size="sm" onClick={onApprove} className={cls}>
        <Check size={13} /> Approve
      </Button>
    );
  if (state.id === 'failed')
    return (
      <Button variant="primary" size="sm" onClick={onStart} disabled={starting || !canStart} className={cls}>
        <RotateCcw size={13} /> Try again
      </Button>
    );
  if (state.id === 'notStarted' || state.id === 'stopped')
    return canStart ? (
      <Button variant="primary" size="sm" onClick={onStart} disabled={starting} className={cls}>
        <Play size={13} /> Start working
      </Button>
    ) : null;
  return null;
}
