import { Pause, Zap } from 'lucide-react';
import type { ProjectDetail } from '../../api';
import { autopilotPausedReason, runModeOf, type RunMode } from './runMode';

// The board toolbar's run control (docs/autopilot-plan.md, Chunk B): the old
// Paused / Auto-run pair grown a third position. Autopilot implies auto-run -
// it pulls from Ready like Auto-run does, and confirms the hand-offs a person
// would otherwise - so the three read as a ladder, not as independent switches.
//
// A project whose circuit breaker paused Autopilot keeps its Autopilot position
// but says why on the button; pressing it clears the pause and resumes.

const SEGMENT =
  'inline-flex items-center justify-center gap-1.5 h-5.5 px-2 rounded-md text-[12.5px] font-medium transition-colors select-none';

export function AutopilotControl({
  project,
  onChange,
}: {
  project: ProjectDetail['project'];
  onChange: (mode: RunMode) => void;
}) {
  const mode = runModeOf(project);
  const breaker = autopilotPausedReason(project);
  const options: { mode: RunMode; label: string; icon: React.ReactNode; title: string; active: string }[] = [
    {
      mode: 'paused',
      label: 'Paused',
      icon: <Pause size={13} />,
      title: 'Intake paused: Ready tasks start only by hand.',
      active: 'bg-panel3 text-ink',
    },
    {
      mode: 'auto',
      label: 'Auto-run',
      icon: <Zap size={13} />,
      title: 'Friday pulls tasks from the Ready queue automatically; a person confirms every hand-off.',
      active: 'bg-panel3 text-ok',
    },
    {
      mode: 'autopilot',
      label: breaker ? 'Autopilot paused' : 'Autopilot',
      icon: <Zap size={13} fill="currentColor" />,
      title: breaker
        ? `Autopilot paused itself: ${breaker} Press to clear the pause and resume.`
        : 'Auto-run, and Friday also confirms every hand-off itself, asking a person only when it cannot decide safely.',
      active: breaker ? 'bg-panel3 text-warn' : 'bg-accent-soft text-accent',
    },
  ];
  return (
    <div
      role="radiogroup"
      aria-label="Run mode"
      className="inline-flex items-center gap-0.5 h-7 p-0.5 rounded-lg bg-panel2 border border-bord2"
    >
      {options.map(o => {
        const on = o.mode === mode;
        return (
          <button
            key={o.mode}
            type="button"
            role="radio"
            aria-checked={on}
            title={o.title}
            // The selected Autopilot position is pressable only to clear a breaker pause.
            onClick={() => (!on || (o.mode === 'autopilot' && breaker) ? onChange(o.mode) : undefined)}
            className={`${SEGMENT} ${on ? o.active : 'text-muted hover:text-ink'}`}
          >
            {o.icon}
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
