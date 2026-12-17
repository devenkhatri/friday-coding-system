import { one, many } from '../db.js';
import type { DecisionRow, ProjectRow, TaskRow } from '../db/rows.js';
import type {
  Decision,
  DecisionKind,
  DecisionVerdict,
  FeatureChild,
  FeatureDecision,
  FeatureDetail,
} from '@friday/shared';
import { HttpError } from '../util.js';
import * as docs from './docs.js';
import * as handoffs from './handoffs.js';
import { isDriving } from './autopilot.js';
import { featureSpend } from './autopilotBreaker.js';
import { reopenable } from './autopilotReopen.js';
import { taskNumberMap } from './tasks.js';

// The feature page (docs/autopilot-plan.md, Chunk G2): what a person reads when
// they come back to a feature they walked away from - its plan and how many
// handoffs it holds, each task with its pull requests in the order they run,
// every decision Autopilot made along the way, and what the feature has spent
// against the caps. A feature is an umbrella task, so this is read from the
// umbrella's own rows and its children's; nothing here is stored twice.

const MAX_DECISIONS = 200;

// Children in the order they can run: a task after everything it waits for, and
// otherwise as the board orders them. Kahn's algorithm over the task_deps edges
// that stay inside the feature; an edge that leaves it never blocks the order.
function inDependencyOrder(children: TaskRow[]): TaskRow[] {
  const ids = new Set(children.map(c => c.id));
  const waits = new Map<number, Set<number>>();
  for (const c of children) waits.set(c.id, new Set());
  for (const d of many<{ task_id: number; depends_on_id: number }>(
    `SELECT task_id, depends_on_id FROM task_deps WHERE task_id IN (${children.map(() => '?').join(',') || 'NULL'})`,
    ...children.map(c => c.id),
  )) {
    if (ids.has(d.depends_on_id)) waits.get(d.task_id)?.add(d.depends_on_id);
  }
  const ordered: TaskRow[] = [];
  const remaining = [...children].sort((a, b) => a.position - b.position || a.id - b.id);
  while (remaining.length) {
    const at = remaining.findIndex(c => [...(waits.get(c.id) ?? [])].every(w => ordered.some(o => o.id === w)));
    // A cycle cannot come out of the breakdown (edges only point backward), but
    // never loop on one: what is left goes in board order.
    const [next] = remaining.splice(at < 0 ? 0 : at, 1);
    ordered.push(next);
  }
  return ordered;
}

export function featureDetail(umbrellaId: number): FeatureDetail {
  const umbrella = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', umbrellaId);
  if (!umbrella) throw new HttpError(404, 'task not found');
  const kids = many<TaskRow>('SELECT * FROM tasks WHERE parent_id = ?', umbrellaId);
  if (!kids.length) throw new HttpError(400, 'this task is not a feature: it has no tasks under it');
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', umbrella.project_id)!;
  const numbers = taskNumberMap(umbrella.project_id);
  const ordered = inDependencyOrder(kids);
  const kidIds = ordered.map(c => c.id);
  const family = [umbrellaId, ...kidIds];
  const inFamily = family.map(() => '?').join(',');

  const blockers = many<{ task_id: number; depends_on_id: number }>(
    `SELECT d.task_id, d.depends_on_id FROM task_deps d JOIN tasks b ON b.id = d.depends_on_id
      WHERE d.task_id IN (${inFamily}) AND b.status != 'done'`,
    ...family,
  );
  const prs = many<{ task_id: number; pr_url: string }>(
    `SELECT DISTINCT task_id, pr_url FROM runs WHERE task_id IN (${inFamily}) AND pr_url IS NOT NULL ORDER BY id`,
    ...family,
  );
  const counts = new Map(
    many<{ task_id: number; n: number }>(
      `SELECT task_id, COUNT(*) AS n FROM decisions WHERE task_id IN (${inFamily}) AND verdict != 'pending' GROUP BY task_id`,
      ...family,
    ).map(r => [r.task_id, r.n]),
  );

  const children: FeatureChild[] = ordered.map(c => ({
    id: c.id,
    task_number: numbers.get(c.id),
    title: c.title,
    status: c.status,
    pr_urls: prs.filter(p => p.task_id === c.id).map(p => p.pr_url),
    waits_for: blockers.filter(b => b.task_id === c.id).map(b => b.depends_on_id),
    decision_count: counts.get(c.id) ?? 0,
  }));

  const titleOf = new Map<number, string>([
    [umbrella.id, umbrella.title],
    ...ordered.map(c => [c.id, c.title] as const),
  ]);
  const decisions: FeatureDecision[] = many<DecisionRow>(
    `SELECT * FROM decisions WHERE task_id IN (${inFamily}) AND verdict != 'pending' ORDER BY id DESC LIMIT ${MAX_DECISIONS}`,
    ...family,
  ).map(d => ({
    ...toDecision(d),
    task_number: numbers.get(d.task_id),
    task_title: titleOf.get(d.task_id) ?? '',
  }));

  const plan = docs.plansForUmbrella(umbrellaId)[0] ?? null;
  const planHandoffs = plan?.editable ? (handoffs.splitHandoffs(docs.readText(plan))?.entries.length ?? 0) : 0;
  const spend = featureSpend(umbrellaId);

  return {
    umbrella_id: umbrellaId,
    driving: isDriving(umbrella),
    plan_doc: plan ? { id: plan.id, title: plan.title, slug: plan.slug, handoffs: planHandoffs } : null,
    children,
    decisions,
    spend: {
      turns: spend.turns,
      hours: Math.round(spend.hours * 10) / 10,
      max_turns: project.autopilot_max_turns,
      max_hours: project.autopilot_max_hours,
    },
    shipped_at: umbrella.shipped_at,
  };
}

// A decision row as the API states it, with whether a person may reopen it now.
export function toDecision(d: DecisionRow): Decision {
  return {
    id: d.id,
    task_id: d.task_id,
    run_id: d.run_id,
    question_id: d.question_id,
    stage_id: d.stage_id,
    kind: d.kind as DecisionKind,
    verdict: d.verdict as DecisionVerdict,
    answer: d.answer,
    reasoning: d.reasoning,
    cost_usd: d.cost_usd,
    created_at: d.created_at,
    decided_at: d.decided_at,
    reopened_at: d.reopened_at,
    reopenable: reopenable(d),
    run_active:
      d.run_id != null &&
      one<{ status: string }>('SELECT status FROM runs WHERE id = ?', d.run_id)?.status === 'running',
  };
}
