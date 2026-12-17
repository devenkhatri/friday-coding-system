import { Workflow, Bot, GitBranch, X } from 'lucide-react';
import { type BoardQuestion, type BoardRun, type StageState, type Task } from '../../api';
import { formatTaskId, StatusDot } from '../../ui';
import { GateAnswers } from './GateAnswers';
import { QuestionBadge } from './QuestionBadge';
import { minutesSince } from './shared';

// ---------- run strip ----------

// Who is at the keyboard right now: one agent per stage, and the model it runs
// on is the only name it has.
function activeAgent(stage: StageState | undefined): string {
  return stage?.model ?? '';
}

export function RunStrip({
  run,
  task,
  prefix,
  question,
  liveLine,
  busy,
  onOpen,
  onOpenPlan,
  onOpenComposer,
  onAnswer,
  onCancel,
}: {
  run: BoardRun;
  task?: Task;
  prefix: string | null;
  question?: BoardQuestion;
  liveLine: string;
  busy: boolean;
  onOpen: () => void;
  onOpenPlan: () => void;
  onOpenComposer: () => void;
  onAnswer: (text: string) => void;
  onCancel: () => void;
}) {
  const stage = run.stages[run.stage_index];
  // A parked lead (run.parked) has no agent running for it right now - its
  // stage and model would otherwise read as if one were, which is the bug
  // this guards against (see BoardRun.parked, @friday/shared).
  const agent = run.parked ? '' : activeAgent(stage);
  const deciding = !!question?.deciding;
  const qAge = question ? minutesSince(question.created_at) : 0;
  const stop = (e: React.MouseEvent) => e.stopPropagation();
  return (
    <div
      onClick={onOpen}
      className={`rounded-[10px] border px-3.5 py-2.5 cursor-pointer transition-colors ${
        question
          ? deciding
            ? 'border-accent/60 bg-accent-soft'
            : qAge >= 60
              ? 'border-danger bg-danger-soft'
              : 'border-warn bg-warn-soft'
          : 'border-bord bg-panel2 hover:border-accent/60'
      }`}
    >
      <div className="flex items-center gap-2.5">
        <QuestionBadge run={run} question={question} />
        <span className="text-[13px] font-semibold text-ink truncate flex-1">
          {task ? (
            <>
              <span className="text-faint font-medium mr-1.5">{formatTaskId(prefix, task.task_number, task.id)}</span>
              {task.title}
            </>
          ) : (
            run.workflow_name
          )}
        </span>
        <span className="flex items-center gap-1 shrink-0">
          {run.stages.map(s => (
            <StatusDot key={s.id} status={s.status} />
          ))}
        </span>
        <button
          onClick={e => {
            stop(e);
            onCancel();
          }}
          title="Cancel run"
          className="text-faint hover:text-danger transition-colors shrink-0"
        >
          <X size={13} />
        </button>
      </div>

      {/* Which workflow, which stage of it, and who is running that stage - the three
          things the strip was silent about, at a glance and without opening the ticket.
          The badge above carries the elapsed time, so the stage title lives here where
          it reads as part of the workflow rather than as a second label for the run. */}
      <div className="mt-1 flex items-center gap-1.5 text-[11px] text-faint">
        <Workflow size={10} className="shrink-0" />
        <span className="truncate" title={`Workflow: ${run.workflow_name}`}>
          {run.workflow_name}
        </span>
        {run.parked ? (
          <span className="text-muted truncate" title="The lead is waiting on its children to finish this block">
            · Waiting for the repositories
          </span>
        ) : (
          stage && (
            <span className="text-muted truncate" title={`Stage: ${stage.title}`}>
              · {stage.title}
            </span>
          )
        )}
        {agent && (
          <>
            <Bot size={10} className="shrink-0 ml-0.5" />
            <span className="truncate" title={`Agent: ${agent}`}>
              {agent}
            </span>
          </>
        )}
        {/* A project-scope run works across the whole task's workspace rather than
            one repository, so it says "project" no matter how many repositories the
            task has - it is never one of the per-repo strips below, so there is
            nothing for it to be confused with. */}
        {run.scope === 'project' ? (
          <>
            <GitBranch size={10} className="shrink-0 ml-0.5" />
            <span className="truncate" title="Runs once for the whole task, in a workspace with every repository">
              project
            </span>
          </>
        ) : (
          // A multi-repo task runs one strip per repo; without this the two strips
          // are identical apart from stage/agent, which reads as an accidental
          // duplicate. Single-repo tasks have nothing to disambiguate, so stay quiet.
          task &&
          task.repo_ids.length > 1 &&
          run.repo_name && (
            <>
              <GitBranch size={10} className="shrink-0 ml-0.5" />
              <span className="truncate" title={`Repo: ${run.repo_name}`}>
                {run.repo_name}
              </span>
            </>
          )
        )}
      </div>

      {/* The strip's one input: not a second box to type into here, but a door to
          the box at the bottom of the task. */}
      {!question && liveLine && (
        <button
          onClick={e => {
            stop(e);
            onOpenComposer();
          }}
          title="Open the composer to steer this run"
          className="mt-1.5 block w-full text-left text-[11px] font-mono text-muted truncate hover:text-accent transition-colors"
        >
          {liveLine}
        </button>
      )}

      {question && (
        <GateAnswers question={question} busy={busy} onOpenPlan={onOpenPlan} onAnswer={onAnswer} onOpen={onOpen} />
      )}
    </div>
  );
}
