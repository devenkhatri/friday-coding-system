import { Workflow, Bot, GitBranch, X, Layers, Clock, Check, GitPullRequest } from 'lucide-react';
import {
  type BoardLead,
  type BoardLeadRepo,
  type BoardQuestion,
  type BoardRun,
  type StageState,
  type Task,
} from '../../api';
import { formatTaskId, StatusDot } from '../../ui';
import { GateAnswers } from './GateAnswers';
import { AnswerBadge, QuestionBadge } from './QuestionBadge';
import { minutesSince } from './shared';

// One card for a product task's lead run and its repositories, replacing the
// pair (or trio, or more) of RunStrip.tsx strips the console used to show for
// one task - one per repository plus a parked lead saying "Waiting for the
// repositories" for no reason a reader could see. The header carries the
// lead's own state in words; the rows are the repositories the scope stage
// named, from the moment it names them, so nobody wonders where a repository
// went before its own run has started. See docs/product-tasks-plan.md and the
// approved mockup this mirrors.

function activeAgent(stage: StageState | undefined): string {
  return stage?.model ?? '';
}

// How many of the task's repositories the scope stage actually put to work -
// the same filter the header's "Working in N repositories" and "k of N done"
// both count against, so the two numbers never disagree with each other.
function activeRepos(repos: BoardLeadRepo[]): BoardLeadRepo[] {
  return repos.filter(r => r.state !== 'skipped');
}

function RepoDots({ run }: { run: BoardRun | undefined }) {
  if (!run) return null;
  return (
    <span className="flex items-center gap-1 shrink-0">
      {run.stages.map(s => (
        <StatusDot key={s.id} status={s.status} />
      ))}
    </span>
  );
}

function PendingDots({ count }: { count: number }) {
  return (
    <span className="flex items-center gap-1 shrink-0">
      {Array.from({ length: count }).map((_, i) => (
        <StatusDot key={i} status="pending" />
      ))}
    </span>
  );
}

function RepoRow({
  repo,
  child,
  liveLine,
  question,
  leadStageCount,
  busy,
  onOpenPlan,
  onOpenComposer,
  onAnswer,
  onOpen,
}: {
  repo: BoardLeadRepo;
  child: BoardRun | undefined;
  liveLine: string;
  question: BoardQuestion | undefined;
  leadStageCount: number;
  busy: boolean;
  onOpenPlan: () => void;
  onOpenComposer: () => void;
  onAnswer: (text: string) => void;
  onOpen: () => void;
}) {
  const stop = (e: React.MouseEvent) => e.stopPropagation();

  if (repo.state === 'running') {
    const stage = child?.stages[child.stage_index];
    const agent = activeAgent(stage);
    return (
      <div className="grid grid-cols-[18px_minmax(0,1fr)_auto] gap-x-2 items-center px-3.5 py-2">
        <GitBranch size={12} className="text-faint justify-self-center" />
        <span className="flex items-center gap-1.5 min-w-0 text-[12px]">
          <span className="font-semibold text-ink whitespace-nowrap">{repo.repo_name}</span>
          {stage && (
            <>
              <span className="text-faint">·</span>
              <span className="text-muted truncate" title={`Stage: ${stage.title}`}>
                {stage.title}
              </span>
            </>
          )}
          {agent && (
            <>
              <Bot size={10} className="text-faint shrink-0" />
              <span className="text-muted truncate" title={`Agent: ${agent}`}>
                {agent}
              </span>
            </>
          )}
        </span>
        <RepoDots run={child} />
        {liveLine && (
          <button
            onClick={e => {
              stop(e);
              onOpenComposer();
            }}
            title="Open the composer to steer this run"
            className="col-start-2 col-span-2 mt-1 text-left text-[11px] font-mono text-muted truncate hover:text-accent transition-colors"
          >
            {liveLine}
          </button>
        )}
      </div>
    );
  }

  if (repo.state === 'waiting') {
    const tint = question?.deciding ? 'bg-accent-soft' : 'bg-warn-soft';
    return (
      <div className={`px-3.5 py-2 ${tint}`}>
        <div className="grid grid-cols-[18px_minmax(0,1fr)_auto] gap-x-2 items-center">
          <Clock size={12} className="text-warn justify-self-center" />
          <span className="flex items-center gap-1.5 min-w-0 text-[12px]">
            <span className="font-semibold text-ink whitespace-nowrap">{repo.repo_name}</span>
            {question ? (
              <>
                <span className="text-faint">·</span>
                <AnswerBadge question={question} />
              </>
            ) : (
              <span className="text-muted">· Waiting</span>
            )}
          </span>
          <RepoDots run={child} />
        </div>
        {question && (
          <div className="mt-1">
            <GateAnswers question={question} busy={busy} onOpenPlan={onOpenPlan} onAnswer={onAnswer} onOpen={onOpen} />
          </div>
        )}
      </div>
    );
  }

  if (repo.state === 'queued') {
    return (
      <div className="grid grid-cols-[18px_minmax(0,1fr)_auto] gap-x-2 items-center px-3.5 py-2">
        <Clock size={12} className="text-faint justify-self-center" />
        <span className="text-[12px] min-w-0">
          <span className="font-semibold text-ink whitespace-nowrap mr-1.5">{repo.repo_name}</span>
          {repo.waiting_on.length > 0 ? (
            <span className="text-warn">Waiting on {repo.waiting_on.join(', ')}</span>
          ) : (
            <span className="text-muted">Up next</span>
          )}
        </span>
        <PendingDots count={leadStageCount} />
      </div>
    );
  }

  if (repo.state === 'done') {
    const prNumber = repo.pr_url ? repo.pr_url.split('/').filter(Boolean).at(-1) : null;
    return (
      <div className="grid grid-cols-[18px_minmax(0,1fr)_auto] gap-x-2 items-center px-3.5 py-2">
        <Check size={12} className="text-ok justify-self-center" />
        <span className="flex items-center gap-1.5 min-w-0 text-[12px]">
          <span className="font-semibold text-ink whitespace-nowrap">{repo.repo_name}</span>
          <span className="text-faint">·</span>
          <span className="text-muted">Done</span>
          {repo.pr_url && (
            <>
              <span className="text-faint">·</span>
              <a
                href={repo.pr_url}
                target="_blank"
                rel="noreferrer"
                title={repo.pr_url}
                onClick={stop}
                className="inline-flex items-center gap-1 text-accent font-semibold hover:underline"
              >
                <GitPullRequest size={11} /> PR #{prNumber}
              </a>
            </>
          )}
        </span>
      </div>
    );
  }

  if (repo.state === 'failed' || repo.state === 'canceled') {
    return (
      <div className="grid grid-cols-[18px_minmax(0,1fr)_auto] gap-x-2 items-center px-3.5 py-2">
        <X size={12} className="text-danger justify-self-center" />
        <span className="text-[12px]">
          <span className="font-semibold text-ink whitespace-nowrap mr-1.5">{repo.repo_name}</span>
          <span className="text-danger">{repo.state === 'failed' ? 'Failed' : 'Canceled'}</span>
        </span>
      </div>
    );
  }

  // skipped
  return (
    <div className="grid grid-cols-[18px_minmax(0,1fr)_auto] gap-x-2 items-center px-3.5 py-2">
      <Check size={12} className="text-faint justify-self-center" />
      <span className="text-[12px]">
        <span className="font-medium text-muted whitespace-nowrap mr-1.5">{repo.repo_name}</span>
        <span className="text-faint">No changes needed</span>
      </span>
    </div>
  );
}

export function LeadCard({
  lead,
  run,
  task,
  prefix,
  children,
  questionByRun,
  liveLines,
  busy,
  onOpen,
  onOpenPlan,
  onOpenComposer,
  onAnswer,
  onCancel,
}: {
  lead: BoardLead;
  run: BoardRun;
  task?: Task;
  prefix: string | null;
  children: BoardRun[];
  questionByRun: Map<number, BoardQuestion>;
  liveLines: Record<number, string>;
  busy: boolean;
  onOpen: () => void;
  onOpenPlan: () => void;
  onOpenComposer: () => void;
  onAnswer: (question: BoardQuestion, text: string) => void;
  onCancel: () => void;
}) {
  const leadQuestion = questionByRun.get(run.id);
  const stage = run.stages[run.stage_index];
  const agent = run.parked ? '' : activeAgent(stage);
  const deciding = !!leadQuestion?.deciding;
  const qAge = leadQuestion ? minutesSince(leadQuestion.created_at) : 0;
  const stop = (e: React.MouseEvent) => e.stopPropagation();

  const active = activeRepos(lead.repos);
  const doneCount = lead.repos.filter(r => r.state === 'done').length;
  const childByRunId = new Map(children.map(c => [c.id, c]));
  const leadLine = liveLines[run.id] ?? run.last_line;

  return (
    <div
      onClick={onOpen}
      className={`rounded-[10px] border cursor-pointer transition-colors overflow-hidden ${
        leadQuestion
          ? deciding
            ? 'border-accent/60 bg-accent-soft'
            : qAge >= 60
              ? 'border-danger bg-danger-soft'
              : 'border-warn bg-warn-soft'
          : 'border-bord bg-panel2 hover:border-accent/60'
      }`}
    >
      <div className="px-3.5 pt-2.5 pb-2">
        <div className="flex items-center gap-2.5">
          <QuestionBadge run={run} question={leadQuestion} />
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
            title="Cancel task run"
            className="text-faint hover:text-danger transition-colors shrink-0"
          >
            <X size={13} />
          </button>
        </div>

        <div className="mt-1 flex items-center gap-1.5 text-[11px] text-faint">
          <Workflow size={10} className="shrink-0" />
          <span className="truncate" title={`Workflow: ${run.workflow_name}`}>
            {run.workflow_name}
          </span>
          {run.parked ? (
            <span className="text-muted truncate">
              · Working in {active.length} {active.length === 1 ? 'repository' : 'repositories'}
            </span>
          ) : (
            <>
              {stage && (
                <span className="text-muted truncate" title={`Stage: ${stage.title}`}>
                  · {stage.title}
                </span>
              )}
              {agent && (
                <>
                  <Bot size={10} className="shrink-0 ml-0.5" />
                  <span className="truncate" title={`Agent: ${agent}`}>
                    {agent}
                  </span>
                </>
              )}
            </>
          )}
          {lead.repos.length > 0 && (
            <>
              <Layers size={10} className="shrink-0 ml-0.5" />
              <span className="truncate">
                {doneCount} of {active.length} done
              </span>
            </>
          )}
        </div>

        {!run.parked && !leadQuestion && leadLine && (
          <button
            onClick={e => {
              stop(e);
              onOpenComposer();
            }}
            title="Open the composer to steer this run"
            className="mt-1.5 block w-full text-left text-[11px] font-mono text-muted truncate hover:text-accent transition-colors"
          >
            {leadLine}
          </button>
        )}

        {leadQuestion && (
          <GateAnswers
            question={leadQuestion}
            busy={busy}
            onOpenPlan={onOpenPlan}
            onAnswer={text => onAnswer(leadQuestion, text)}
            onOpen={onOpen}
          />
        )}
      </div>

      {lead.repos.length > 0 && (
        <div className="border-t border-bord flex flex-col">
          {lead.repos.map((repo, i) => {
            const child = repo.run_id != null ? childByRunId.get(repo.run_id) : undefined;
            const question = repo.run_id != null ? questionByRun.get(repo.run_id) : undefined;
            const liveLine = child ? (liveLines[child.id] ?? child.last_line) : '';
            return (
              <div key={repo.repo_id} className={i > 0 ? 'border-t border-bord/60' : ''}>
                <RepoRow
                  repo={repo}
                  child={child}
                  liveLine={liveLine}
                  question={question}
                  leadStageCount={run.stages.length}
                  busy={busy}
                  onOpenPlan={onOpenPlan}
                  onOpenComposer={onOpenComposer}
                  onAnswer={text => {
                    if (question) onAnswer(question, text);
                  }}
                  onOpen={onOpen}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
