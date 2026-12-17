import { TASK_EFFORT_LEVELS, type EffortLevel, type WorkflowTarget } from '../api';

// How much thinking a task is worth, as three chips
// (docs/workflow-simplification-plan.md, Phase 3). The same control on the
// new-task form and on the task rail, so the thing a person changes after
// creating a ticket looks exactly like the thing they set while writing it.
//
// It is a plain controlled component: the form holds it in local state until
// Create, the rail saves it straight through the task update route.

// Not exported: this file is a component module, and a second export would cost
// the fast-refresh boundary for a string nothing else needs.
const EFFORT_HINTS: Record<EffortLevel, string> = {
  light: 'A copy change or a one-line fix - runs a step down the model ladder.',
  standard: 'Ordinary work in one place - runs the ladder as the project set it.',
  deep: 'Spans subsystems or carries real risk - runs a step up the model ladder.',
};

// A video task's levels are about the cut, not about a code change.
const VIDEO_EFFORT_HINTS: Record<EffortLevel, string> = {
  light: 'A short, simple cut - runs a step down the model ladder.',
  standard: 'An ordinary cut - runs the ladder as the project set it.',
  deep: 'A long or complex cut - runs a step up the model ladder.',
};

export function EffortChips({
  value,
  onChange,
  // The one line whoever proposed this level gave for it - the draft agent, or
  // an approved plan. Shown under the chips, not as a tooltip alone, since it is
  // the whole of why the level is what it is.
  reason,
  disabled,
  target = 'code',
}: {
  value: EffortLevel;
  onChange: (level: EffortLevel) => void;
  reason?: string;
  disabled?: boolean;
  target?: WorkflowTarget;
}) {
  const hints = target === 'video' ? VIDEO_EFFORT_HINTS : EFFORT_HINTS;
  return (
    <div>
      <div className="flex flex-wrap gap-1.5 pt-0.5" role="group" aria-label="Effort level">
        {TASK_EFFORT_LEVELS.map(level => {
          const active = value === level;
          return (
            <button
              key={level}
              type="button"
              disabled={disabled}
              aria-pressed={active}
              title={hints[level]}
              onClick={() => onChange(level)}
              className={`inline-flex items-center px-2.5 h-7 rounded-md text-[12px] font-medium border capitalize transition-colors disabled:opacity-50 ${
                active ? 'bg-accent text-accent-fg border-accent' : 'bg-panel2 text-muted border-bord hover:text-ink'
              }`}
            >
              {level}
            </button>
          );
        })}
      </div>
      <div className="text-[11px] text-faint leading-relaxed mt-1.5">{reason?.trim() || hints[value]}</div>
    </div>
  );
}
