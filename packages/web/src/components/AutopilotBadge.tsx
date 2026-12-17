import { Zap } from 'lucide-react';
import type { AutopilotLevel } from '../api';
import { Badge } from '../ui';

// Says when Autopilot is driving a task and which level's setting put it there
// (docs/autopilot-plan.md, Chunk B), so three switches that can disagree never
// leave anyone guessing. Renders nothing for a task nobody drives; a project
// the circuit breaker paused says so on the board control and the rail instead.

const WHY: Record<AutopilotLevel, string> = {
  task: 'set on this task',
  feature: 'set on its feature',
  project: 'set on the project',
};

export function AutopilotBadge({
  driving,
  by,
  className,
}: {
  driving: boolean | undefined;
  by: AutopilotLevel | null | undefined;
  className?: string;
}) {
  if (!driving || !by) return null;
  return (
    <Badge
      color="var(--accent)"
      soft
      className={className}
      title={`Autopilot is driving this: ${WHY[by]}. Friday confirms every hand-off and asks a person only when it cannot decide safely.`}
    >
      <Zap size={9} /> Autopilot · {by}
    </Badge>
  );
}
