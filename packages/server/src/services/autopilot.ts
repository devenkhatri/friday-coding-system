import { one } from '../db.js';
import type { ProjectRow, TaskRow } from '../db/rows.js';
import type { AutopilotLevel } from '@friday/shared';
import { taskTarget } from './workflowTarget.js';

// docs/autopilot-plan.md, Chunk B: the one place that decides whether Autopilot
// is driving a task. Three levels can say so, and they can disagree:
//
//   1. the task's own explicit setting (autopilot_mode 'on' | 'off'),
//   2. else its feature's - the umbrella parent's explicit setting,
//   3. else the project's switch.
//
// The most specific explicit setting wins; null at a level means follow the next
// one up. A project whose circuit breaker paused Autopilot is not driving any
// task, whatever those levels say, until a person clears the pause.
//
// A video task is never driven, at any level (docs/video-plan.md): its storyboard and
// its cut are human gates by design, and it has no pull request to merge.
//
// Nothing else reads tasks.autopilot_mode, projects.autopilot or the pause
// reason to answer "is Autopilot on for this task" - they call isDriving.

export type AutopilotMode = 'on' | 'off';

/** A stored column value read back as a mode; anything unrecognised follows. */
export function toAutopilotMode(value: unknown): AutopilotMode | null {
  return value === 'on' || value === 'off' ? value : null;
}

export interface DrivingInput {
  taskMode: AutopilotMode | null;
  /** The umbrella parent's own mode; null for a task with no umbrella. */
  umbrellaMode: AutopilotMode | null;
  projectOn: boolean;
  /** The circuit breaker's pause reason, or null when not paused. */
  pausedReason: string | null;
}

export interface Driving {
  driving: boolean;
  /** The level whose setting decided it; null when not driving. */
  by: AutopilotLevel | null;
}

/** The precedence rule as a pure function, so a table test can cover every case. */
export function resolveDriving(input: DrivingInput): Driving {
  if (input.pausedReason) return { driving: false, by: null };
  if (input.taskMode) return input.taskMode === 'on' ? { driving: true, by: 'task' } : { driving: false, by: null };
  if (input.umbrellaMode) {
    return input.umbrellaMode === 'on' ? { driving: true, by: 'feature' } : { driving: false, by: null };
  }
  return input.projectOn ? { driving: true, by: 'project' } : { driving: false, by: null };
}

type TaskScope = Pick<TaskRow, 'project_id' | 'parent_id' | 'autopilot_mode'> & Partial<Pick<TaskRow, 'id'>>;
type ProjectScope = Pick<ProjectRow, 'autopilot' | 'autopilot_paused_reason'>;

/** Resolve a task against its umbrella and project, reading whatever the caller did not pass. */
export function drivingOf(task: TaskScope, project?: ProjectScope | null): Driving {
  const proj =
    project ??
    one<ProjectScope>('SELECT autopilot, autopilot_paused_reason FROM projects WHERE id = ?', task.project_id);
  const umbrella =
    task.parent_id == null
      ? null
      : one<Pick<TaskRow, 'autopilot_mode'>>('SELECT autopilot_mode FROM tasks WHERE id = ?', task.parent_id);
  const result = resolveDriving({
    taskMode: toAutopilotMode(task.autopilot_mode),
    umbrellaMode: toAutopilotMode(umbrella?.autopilot_mode),
    projectOn: !!proj?.autopilot,
    pausedReason: proj?.autopilot_paused_reason ?? null,
  });
  // Asked last and only when it would matter: the target costs a workflow read.
  if (result.driving && task.id != null && taskTarget(task.id) === 'video') return { driving: false, by: null };
  return result;
}

/** Whether Autopilot drives this task: a task row, or its id. */
export function isDriving(task: TaskScope | number): boolean {
  if (typeof task === 'number') {
    const row = one<TaskScope>('SELECT id, project_id, parent_id, autopilot_mode FROM tasks WHERE id = ?', task);
    return row ? drivingOf(row).driving : false;
  }
  return drivingOf(task).driving;
}
