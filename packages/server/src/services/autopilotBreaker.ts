import { one, update, parseJson } from '../db.js';
import type { ProjectRow, TaskRow } from '../db/rows.js';
import { emitState } from '../sse.js';
import { log } from '../log.js';
import { truncate } from '../util.js';
import * as push from './push.js';
import { activity } from './runner/state.js';
import { isDriving } from './autopilot.js';
import { taskTarget } from './workflowTarget.js';

// The circuit breaker and the budgets (docs/autopilot-plan.md, Chunk D).
//
// Autopilot pauses itself before it makes things worse. Two things stop it:
//
//   - the breaker: three tasks in a row on one project that failed or were left
//     for a person, or one merge that could not be resolved, set
//     projects.autopilot_paused_reason. isDriving() reads that, so every task of
//     the project stops being driven at once - runs already going finish, and
//     only a person pressing the board's control clears it (the PATCH route
//     writes the pause away with any autopilot value).
//   - the budgets: a feature (umbrella) that has used its cap of agent turns or
//     wall-clock hours gets no further automatic decisions, each parked with the
//     reason on its decisions row.
//
// Outcomes are counted where they happen: a run's failure in lifecycle.ts's
// markRunFailed, a success in finalize.ts's concludeTask, a counter-agent park
// in runner/autopilot.ts, and an unresolvable merge in autoMerge.ts.

export const STREAK_LIMIT = 3;

export type Outcome = 'success' | 'failed' | 'parked';

type Streak = Pick<ProjectRow, 'autopilot' | 'autopilot_paused_reason' | 'autopilot_streak'>;

const STREAK_SQL = 'SELECT autopilot, autopilot_paused_reason, autopilot_streak FROM projects WHERE id = ?';

function readStreak(raw: string | null | undefined): number[] {
  const ids = parseJson<unknown>(raw ?? '[]', []);
  return Array.isArray(ids) ? ids.filter((x): x is number => typeof x === 'number') : [];
}

// Pauses Autopilot on the project: the reason is what the board's control shows,
// and the streak starts over for whoever resumes it.
export function pauseProject(projectId: number, reason: string, taskId?: number): void {
  const p = one<Streak>(STREAK_SQL, projectId);
  if (!p || p.autopilot_paused_reason) return;
  update('projects', projectId, { autopilot_paused_reason: reason, autopilot_streak: '[]' });
  log.warn(`Autopilot paused on project ${projectId}: ${reason}`);
  if (taskId != null) activity(taskId, null, 'autopilot_paused', { reason: truncate(reason, 400) });
  push.notifyProject(projectId, {
    title: 'Friday paused Autopilot',
    body: truncate(reason, 200),
    url: `/projects/${projectId}/board`,
    tag: `autopilot-paused-${projectId}`,
  });
  emitState({ project_id: projectId });
}

// One task's outcome. A success ends the streak. A failure or a park adds the task
// to it - once, however often the same task parks - and the third distinct task
// pauses the project. Only tasks Autopilot was driving count, or any task once the
// project's own switch is on: a person's manual run failing is not the breaker's
// business. A project that is already paused counts nothing.
export function noteOutcome(taskId: number, outcome: Outcome): void {
  const task = one<Pick<TaskRow, 'id' | 'project_id' | 'parent_id' | 'autopilot_mode'>>(
    'SELECT id, project_id, parent_id, autopilot_mode FROM tasks WHERE id = ?',
    taskId,
  );
  // A video task is never driven and its gates are human by design, so its parks are
  // not evidence that Autopilot is misbehaving (docs/video-plan.md).
  if (!task || taskTarget(taskId) === 'video') return;
  const p = one<Streak>(STREAK_SQL, task.project_id);
  if (!p) return;
  const streak = readStreak(p.autopilot_streak);
  if (outcome === 'success') {
    if (streak.length) update('projects', task.project_id, { autopilot_streak: '[]' });
    return;
  }
  if (p.autopilot_paused_reason || !(p.autopilot || isDriving(task))) return;
  if (!streak.includes(taskId)) streak.push(taskId);
  if (streak.length >= STREAK_LIMIT) {
    const names = streak.map(id => `#${id}`).join(', ');
    pauseProject(
      task.project_id,
      `${streak.length} tasks in a row failed or were left for a person (${names}). Autopilot is paused on this project until you turn it back on.`,
      taskId,
    );
    return;
  }
  update('projects', task.project_id, { autopilot_streak: JSON.stringify(streak) });
}

// A merge Friday could not get through - a conflict its agent could not resolve,
// or a second conflict after it did. One is enough to pause Autopilot: a base
// branch that will not take the work is not something to retry into.
export function noteMergeFailed(taskId: number, why: string): void {
  const task = one<Pick<TaskRow, 'project_id'>>('SELECT project_id FROM tasks WHERE id = ?', taskId);
  if (!task || taskTarget(taskId) === 'video') return;
  const p = one<Pick<ProjectRow, 'autopilot'>>('SELECT autopilot FROM projects WHERE id = ?', task.project_id);
  if (!p?.autopilot && !isDriving(taskId)) return;
  pauseProject(task.project_id, `A merge could not be completed (task #${taskId}): ${truncate(why, 240)}`, taskId);
}

export interface FeatureSpend {
  turns: number;
  hours: number;
}

// What a feature has used: the agent turns of every run of the umbrella and its
// children, and the wall-clock since the first of those runs started.
export function featureSpend(umbrellaId: number): FeatureSpend {
  const row = one<{ turns: number | null; first: string | null }>(
    `SELECT SUM(r.turns) AS turns, MIN(r.started_at) AS first
       FROM runs r JOIN tasks t ON t.id = r.task_id
      WHERE t.id = ? OR t.parent_id = ?`,
    umbrellaId,
    umbrellaId,
  );
  const started = row?.first ? Date.parse(row.first) : NaN;
  return {
    turns: Number(row?.turns ?? 0),
    hours: Number.isFinite(started) ? Math.max(0, (Date.now() - started) / 3_600_000) : 0,
  };
}

// The reason a task's feature has reached a cap, or null when it has room (or no
// feature, or no cap): what a parked decision row says.
export function budgetHit(taskId: number): string | null {
  const task = one<Pick<TaskRow, 'project_id' | 'parent_id'>>(
    'SELECT project_id, parent_id FROM tasks WHERE id = ?',
    taskId,
  );
  if (!task?.parent_id) return null;
  const caps = one<Pick<ProjectRow, 'autopilot_max_turns' | 'autopilot_max_hours'>>(
    'SELECT autopilot_max_turns, autopilot_max_hours FROM projects WHERE id = ?',
    task.project_id,
  );
  if (!caps || (caps.autopilot_max_turns == null && caps.autopilot_max_hours == null)) return null;
  const spend = featureSpend(task.parent_id);
  const tail =
    "so Autopilot makes no further decisions on it. Raise the cap in the project's Runs settings, or decide this yourself.";
  if (caps.autopilot_max_turns != null && spend.turns >= caps.autopilot_max_turns) {
    return `This feature has used ${spend.turns} of its ${caps.autopilot_max_turns} agent turns, ${tail}`;
  }
  if (caps.autopilot_max_hours != null && spend.hours >= caps.autopilot_max_hours) {
    return `This feature has been running for ${spend.hours.toFixed(1)} of its ${caps.autopilot_max_hours} hours, ${tail}`;
  }
  return null;
}

// Why the scheduler must not start this task by itself, or null: Autopilot drives
// it and its feature has hit a cap, so a fresh child would keep spending. Only the
// machine's own queue is held - a person can still start the task by hand.
export function autoStartHold(taskId: number): string | null {
  return isDriving(taskId) ? budgetHit(taskId) : null;
}

// The holds of a project's tasks, keyed by task id, for the board: only Ready
// children of a capped feature that Autopilot drives, one budget lookup per feature.
export function autoStartHolds(tasks: Pick<TaskRow, 'id' | 'status' | 'parent_id'>[]): Record<string, string> {
  const out: Record<string, string> = {};
  const byFeature = new Map<number, string | null>();
  for (const t of tasks) {
    if (t.status !== 'ready' || t.parent_id == null) continue;
    if (!byFeature.has(t.parent_id)) byFeature.set(t.parent_id, budgetHit(t.id));
    const why = byFeature.get(t.parent_id);
    if (why && isDriving(t.id)) out[String(t.id)] = why;
  }
  return out;
}
