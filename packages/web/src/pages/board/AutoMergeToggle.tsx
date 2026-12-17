import { GitMerge } from 'lucide-react';
import type { ProjectDetail } from '../../api';

// The board toolbar's auto-merge switch (docs/autopilot-plan.md, Chunk C): its
// own on/off button beside the run-mode control, not a fourth position on it.
// Auto-merge is independent of Autopilot - it acts on any task that reaches
// Review, whoever drove it - so it sits apart, in the same pill styling.

export function AutoMergeToggle({
  project,
  onChange,
}: {
  project: ProjectDetail['project'];
  onChange: (on: boolean) => void;
}) {
  const on = !!project.auto_merge;
  return (
    <div className="inline-flex items-center h-7 p-0.5 rounded-lg bg-panel2 border border-bord2">
      <button
        type="button"
        role="switch"
        aria-checked={on}
        title={
          on
            ? 'Auto-merge is on: when a task reaches Review with its checks and evidence in, Friday merges its pull request after a second look, and leaves it for a person when unsure. Press to turn off.'
            : 'Auto-merge is off: a person merges every pull request. Turn on to let Friday merge a finished task itself after a second look.'
        }
        onClick={() => onChange(!on)}
        className={`inline-flex items-center justify-center gap-1.5 h-5.5 px-2 rounded-md text-[12.5px] font-medium transition-colors select-none ${
          on ? 'bg-accent-soft text-accent' : 'text-muted hover:text-ink'
        }`}
      >
        <GitMerge size={13} />
        Auto-merge
      </button>
    </div>
  );
}
