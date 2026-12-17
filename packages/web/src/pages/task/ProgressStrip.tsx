import { Check, GitBranch } from 'lucide-react';
import { type ProjectDetail } from '../../api';
import { StatusDot } from '../../ui';
import { scrollToKey } from './hooks';
import type { ProgressRow, ProgressStep } from './thread/types';

// Where the work has got to, in one line per repository: a dot per step of the
// run, named, the one in flight pulsing (docs/task-page-plan.md, "Progress
// strip"). Pressing a step scrolls the thread to that step's card, so the strip
// doubles as the page's table of contents. Under lg there is no room for the
// dots, so it collapses to the one fact that matters: which step, out of how
// many.

// Exported for the Chat tab's stage strip (StageStrip.tsx), which reuses this
// exact tick treatment so a stage's dot reads the same wherever it appears.
export function StepMark({ status }: { status: string }) {
  // A finished step is a tick rather than a green dot: at a glance the row reads
  // as "these are behind us, this one is happening, these have not started".
  if (status === 'done') return <Check size={12} strokeWidth={3} className="text-ok shrink-0" />;
  return <StatusDot status={status} />;
}

function Step({ step, runId }: { step: ProgressStep; runId: number }) {
  // A pending step has no card in the thread yet - it has not happened - so it
  // is drawn, but there is nowhere to send anyone.
  const linked = step.status !== 'pending';
  const label = (
    <>
      <StepMark status={step.status} />
      <span
        className={`text-[12px] truncate ${
          step.current ? 'text-ink font-medium' : step.status === 'pending' ? 'text-faint' : 'text-muted'
        } ${step.status === 'failed' ? 'text-danger' : ''}`}
      >
        {step.title}
      </span>
    </>
  );
  if (!linked)
    return <span className="inline-flex items-center gap-1.5 px-1.5 h-6 rounded-md max-w-[160px]">{label}</span>;
  return (
    <button
      type="button"
      onClick={() => scrollToKey(`stage-${runId}-${step.id}`)}
      title={`Go to ${step.title}`}
      className="inline-flex items-center gap-1.5 px-1.5 h-6 rounded-md max-w-[160px] hover:bg-panel2 transition-colors"
    >
      {label}
    </button>
  );
}

function currentOf(steps: ProgressStep[]): { step: ProgressStep; index: number } | null {
  const index = steps.findIndex(s => s.current);
  if (index >= 0) return { step: steps[index], index };
  const last = steps.map((s, i) => ({ s, i })).filter(x => x.s.status !== 'pending' && x.s.status !== 'done');
  const fallback = last.at(-1);
  return fallback ? { step: fallback.s, index: fallback.i } : null;
}

export function ProgressStrip({ rows, project }: { rows: ProgressRow[]; project: ProjectDetail }) {
  if (rows.length === 0) return null;
  // One task, two repositories: two runs that started together, and the only
  // thing that tells the rows apart is which repository each is working in.
  const named = rows.length > 1;

  return (
    <div className="shrink-0 border-b border-bord px-6 py-2" aria-label="Progress">
      {rows.map(({ run, steps }) => {
        const current = currentOf(steps);
        const repo = project.repos.find(r => r.id === run.repo_id);
        return (
          <div key={run.id} className="flex items-center gap-1 min-w-0">
            {named && (
              <span
                className="inline-flex items-center gap-1 text-[11.5px] text-faint shrink-0 mr-1 max-w-[120px]"
                title={repo?.name ?? `repo #${run.repo_id}`}
              >
                <GitBranch size={10} className="shrink-0" />
                <span className="truncate">{repo?.name ?? `repo #${run.repo_id}`}</span>
              </span>
            )}
            <div className="max-lg:hidden flex items-center gap-0.5 min-w-0 overflow-x-auto">
              {steps.map((step, i) => (
                <span key={step.key} className="inline-flex items-center gap-0.5 min-w-0">
                  {i > 0 && <span className="w-3 h-px bg-bord shrink-0" />}
                  <Step step={step} runId={run.id} />
                </span>
              ))}
            </div>
            <div className="lg:hidden text-[12px] text-muted truncate">
              {current ? (
                <>
                  Step {current.index + 1} of {steps.length} · <span className="text-ink">{current.step.title}</span>
                </>
              ) : (
                <>{steps.length} steps</>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}
