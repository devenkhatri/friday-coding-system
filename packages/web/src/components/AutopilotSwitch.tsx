import { Zap } from 'lucide-react';
import type { AutopilotLevel } from '../api';

// A task's own Autopilot setting (task #122), as three chips: on, off, or
// follow - the task's feature (umbrella) and then the project decide. The same
// control on the new-task form and on the task rail (and on a feature's rail,
// where the value is the feature's flag its children inherit), so the thing a
// person flips after creating a ticket looks exactly like the thing they set
// while writing it. Off, Friday asks a person at every plan review, mid-run
// question and failed check; driving, the counter agent decides those in the
// person's place and only asks when it cannot decide safely.
//
// A plain controlled component: the form holds it in local state until Create,
// the rail saves it straight through the task update route.

export type AutopilotChoice = boolean | null;

const OPTIONS: { value: AutopilotChoice; label: string; title: string }[] = [
  { value: null, label: 'Follow', title: 'Use the feature’s setting, or the project’s when the task is on its own.' },
  { value: true, label: 'On', title: 'Autopilot drives this task whatever the feature or project says.' },
  {
    value: false,
    label: 'Off',
    title: 'A person confirms every hand-off of this task whatever the feature or project says.',
  },
];

const HINT_ON = 'Once running, Friday confirms every hand-off itself and only asks you when it cannot decide safely.';
const HINT_OFF =
  'Friday asks you at every plan review, question and failed check, even if the project is on Autopilot.';

const LEVEL_NAME: Record<AutopilotLevel, string> = { task: 'task', feature: 'feature', project: 'project' };

// What "Follow" means right now, said in words: which level is in force when the
// resolved answer is known, otherwise where the answer comes from.
function followHint(driving: boolean | undefined, by: AutopilotLevel | null | undefined, paused?: string | null) {
  if (paused) return `Autopilot is paused on this project: ${paused}`;
  if (driving === undefined) return 'Follows the feature’s Autopilot setting, or the project’s for a task on its own.';
  return driving
    ? `Following the ${LEVEL_NAME[by ?? 'project']}: Autopilot is driving this task.`
    : 'Following the feature or project: Autopilot is off, so Friday asks you at every plan review, question and failed check.';
}

// A feature never runs itself; its setting is inherited by every subtask that
// has not set its own.
function featureHint(value: AutopilotChoice, paused?: string | null): string {
  if (paused) return `Autopilot is paused on this project: ${paused}`;
  if (value === true) return 'Every subtask is driven by Autopilot unless it says otherwise itself.';
  if (value === false) return 'A person confirms every hand-off of every subtask, even if the project is on Autopilot.';
  return 'Subtasks follow the project’s Autopilot setting unless they say otherwise themselves.';
}

export function AutopilotSwitch({
  value,
  onChange,
  disabled,
  labelled = false,
  driving,
  drivingBy,
  pausedReason,
  feature = false,
}: {
  value: AutopilotChoice;
  onChange: (choice: AutopilotChoice) => void;
  disabled?: boolean;
  // An outer label already says "Autopilot" (the rail's property heading), so
  // the chips stand alone; without one (the new task dialog) a title carries
  // the word itself.
  labelled?: boolean;
  // The resolved answer for a task that already exists, with the level that
  // gave it, so "Follow" can say what it is following.
  driving?: boolean;
  drivingBy?: AutopilotLevel | null;
  pausedReason?: string | null;
  // The task is a feature (an umbrella): its setting is what its subtasks follow.
  feature?: boolean;
}) {
  const hint = feature
    ? featureHint(value, pausedReason)
    : value === null
      ? followHint(driving, drivingBy, pausedReason)
      : value
        ? HINT_ON
        : HINT_OFF;
  return (
    <div>
      <div className="flex items-center gap-2 flex-wrap pt-0.5">
        {!labelled && (
          <span className="text-[12.5px] font-medium text-ink inline-flex items-center gap-1 leading-snug">
            <Zap size={12} className={value === true ? 'text-accent' : 'text-faint'} />
            Autopilot
          </span>
        )}
        <div className="flex gap-1.5" role="group" aria-label="Autopilot">
          {OPTIONS.map(o => {
            const active = value === o.value;
            return (
              <button
                key={o.label}
                type="button"
                disabled={disabled}
                aria-pressed={active}
                title={o.title}
                onClick={() => onChange(o.value)}
                className={`inline-flex items-center px-2.5 h-7 rounded-md text-[12px] font-medium border transition-colors disabled:opacity-50 ${
                  active ? 'bg-accent text-accent-fg border-accent' : 'bg-panel2 text-muted border-bord hover:text-ink'
                }`}
              >
                {o.label}
              </button>
            );
          })}
        </div>
      </div>
      <div className="text-[11px] text-faint leading-relaxed mt-1.5">{hint}</div>
    </div>
  );
}
