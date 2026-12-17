import { one, many, insert, run } from '../db.js';
import type { ProjectRow, TaskRow } from '../db/rows.js';
import { emitState } from '../sse.js';
import { nowIso, truncate } from '../util.js';
import * as push from './push.js';
import { displayId, taskNumberMap } from './tasks.js';
import { activity } from './runner/state.js';

// The feature-shipped summary and notification (docs/autopilot-plan.md, Chunk
// G5). A feature is an umbrella task and its status is derived from its children
// by trigger (db/migrations.ts 0044), so the moment "the last child is done" is
// the moment the umbrella reads done after a child was. Every place that sets a
// task done calls noteTaskDone; nothing else is watching.
//
// It fires once per feature, however many times the umbrella reaches done:
// tasks.shipped_at (0066) is claimed with a conditional UPDATE, so two children
// finishing in the same tick, or a reopened task finishing again, cannot post a
// second summary or send a second push. The per-task "Merged and done" push
// (pr-watch.ts) stays; this is the one push for the whole feature.

// Called after a task was set to done. Never throws into the caller: the merge
// or approval has already happened.
export function noteTaskDone(taskId: number): void {
  const task = one<Pick<TaskRow, 'parent_id'>>('SELECT parent_id FROM tasks WHERE id = ?', taskId);
  if (task?.parent_id == null) return;
  ship(task.parent_id);
}

function shippedHeadline(merged: number, withoutPr: number, into: string): string {
  const mergedText = `${merged} pull request${merged === 1 ? '' : 's'} merged into ${into}`;
  const approvedText = `${withoutPr} ${merged > 0 ? '' : `task${withoutPr === 1 ? '' : 's'} `}approved without a pull request`;
  if (withoutPr === 0) return mergedText;
  return merged > 0 ? `${mergedText}, ${approvedText}` : approvedText;
}

function ship(umbrellaId: number): void {
  const umbrella = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', umbrellaId);
  if (!umbrella || umbrella.parent_id != null || umbrella.status !== 'done' || umbrella.shipped_at) return;
  const kids = many<Pick<TaskRow, 'id' | 'title' | 'status'>>(
    'SELECT id, title, status FROM tasks WHERE parent_id = ? ORDER BY position, id',
    umbrellaId,
  );
  if (!kids.length || kids.some(k => k.status !== 'done')) return;
  // The claim: only the caller that flips shipped_at from null announces it.
  const now = nowIso();
  if (
    Number(run('UPDATE tasks SET shipped_at = ? WHERE id = ? AND shipped_at IS NULL', now, umbrellaId).changes) === 0
  ) {
    return;
  }

  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', umbrella.project_id);
  const numbers = taskNumberMap(umbrella.project_id);
  const ids = kids.map(k => k.id);
  const inKids = ids.map(() => '?').join(',');
  const prs = many<{ task_id: number; pr_url: string }>(
    `SELECT DISTINCT task_id, pr_url FROM runs WHERE task_id IN (${inKids}) AND pr_url IS NOT NULL ORDER BY id`,
    ...ids,
  );
  const bases = many<{ base_branch: string }>(
    `SELECT DISTINCT base_branch FROM runs WHERE task_id IN (${inKids}) AND base_branch IS NOT NULL AND pr_url IS NOT NULL`,
    ...ids,
  ).map(r => r.base_branch);
  const decisions = new Map(
    many<{ task_id: number; n: number }>(
      `SELECT task_id, COUNT(*) AS n FROM decisions WHERE task_id IN (${inKids}) AND verdict != 'pending' GROUP BY task_id`,
      ...ids,
    ).map(r => [r.task_id, r.n]),
  );

  const merged = new Set(prs.map(p => p.pr_url)).size;
  const into = bases.length ? bases.join(', ') : 'the base branch';
  // Worded from what happened: a task approved with no pull request merged
  // nothing, so it is counted on its own rather than as "0 pull requests".
  const withPr = new Set(prs.map(p => p.task_id));
  const withoutPr = kids.filter(k => !withPr.has(k.id)).length;
  const headline = shippedHeadline(merged, withoutPr, into);
  const lines = kids.map(k => {
    const ref = displayId(project?.prefix ?? null, numbers.get(k.id) ?? k.id);
    const urls = prs.filter(p => p.task_id === k.id).map(p => p.pr_url);
    const n = decisions.get(k.id) ?? 0;
    return `- ${ref} ${k.title}${urls.length ? ` - ${urls.join(', ')}` : ''}${n ? ` - ${n} Autopilot decision${n === 1 ? '' : 's'}` : ''}`;
  });
  insert('comments', {
    task_id: umbrellaId,
    kind: 'friday',
    user_id: null,
    body: `This feature shipped: ${headline}.\n\n${lines.join('\n')}`,
    created_at: now,
  });
  activity(umbrellaId, null, 'feature_shipped', { pull_requests: merged, without_pull_request: withoutPr, base: into });
  push.notifyProject(umbrella.project_id, {
    title: `Feature ${truncate(umbrella.title, 60)} shipped`,
    body: headline,
    url: `/projects/${umbrella.project_id}/board?task=${umbrellaId}`,
    tag: `feature-${umbrellaId}`,
  });
  emitState({ project_id: umbrella.project_id, task_id: umbrellaId });
}

// The words of a "needs you" push for a task that belongs to a feature: "Feature
// X needs you: task Y parked because Z", so the person reads which feature is
// stuck rather than an anonymous task number. Null for a task with no feature,
// which keeps the ordinary wording of the park notification that already exists.
// Parks were already notified once each (a counter-agent park, a merge park, a
// proposal park); this changes the words for a feature's children, it adds no
// second push.
export function featureParkNotice(taskId: number, reason: string): { title: string; body: string } | null {
  const task = one<Pick<TaskRow, 'id' | 'title' | 'parent_id'>>(
    'SELECT id, title, parent_id FROM tasks WHERE id = ?',
    taskId,
  );
  if (task?.parent_id == null) return null;
  const umbrella = one<Pick<TaskRow, 'title'>>('SELECT title FROM tasks WHERE id = ?', task.parent_id);
  if (!umbrella) return null;
  return {
    title: `Feature ${truncate(umbrella.title, 50)} needs you`,
    body: `Task #${task.id} ${truncate(task.title, 60)} parked because ${truncate(reason, 200)}`,
  };
}
