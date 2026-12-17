import { one } from '../db.js';
import type { DocRow, TaskRow } from '../db/rows.js';
import type { DocPlanState, DocUmbrella } from '@friday/shared';

// The badge a plan document shows in the Docs tab, worked out from the rows
// every time it is read rather than stored as a flag - a stored flag would go
// stale the moment somebody finished a ticket, deleted the umbrella or edited
// the document. See docs/workflow-simplification-plan.md, Phase 4.
//
// It lives beside services/docs.ts rather than inside it because a document's
// own module has no business knowing about tasks and plan sessions; this one
// reads a plain document row and hands back the three derived fields.

export interface DerivedPlan {
  plan_state: DocPlanState;
  umbrella: DocUmbrella | null;
  breaking_session_id: number | null;
}

const NOT_A_PLAN: DerivedPlan = { plan_state: 'not_broken_down', umbrella: null, breaking_session_id: null };

// What a document row has to carry for this to work; everything else about it
// (its file, its slug) says nothing about where the plan stands.
export type PlanDocInput = Pick<DocRow, 'id' | 'kind' | 'umbrella_task_id' | 'updated_at'>;

// The per-project display number, counted here rather than imported from
// services/tasks.ts: docs.ts imports this module and tasks.ts reaches the
// runner, which imports docs.ts back - one COUNT is cheaper than that cycle.
function taskNumberOf(projectId: number, taskId: number): number {
  return one<{ c: number }>('SELECT COUNT(*) c FROM tasks WHERE project_id = ? AND id <= ?', projectId, taskId)!.c;
}

function umbrellaOf(taskId: number): { umbrella: DocUmbrella; created_at: string } | null {
  const task = one<Pick<TaskRow, 'id' | 'project_id' | 'title' | 'status' | 'created_at'>>(
    'SELECT id, project_id, title, status, created_at FROM tasks WHERE id = ?',
    taskId,
  );
  if (!task) return null;
  const counts = one<{ total: number; done: number }>(
    `SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END) AS done
       FROM tasks WHERE parent_id = ?`,
    taskId,
  );
  return {
    created_at: task.created_at,
    umbrella: {
      id: task.id,
      task_number: taskNumberOf(task.project_id, task.id),
      title: task.title,
      status: task.status,
      children_total: Number(counts?.total ?? 0),
      children_done: Number(counts?.done ?? 0),
    },
  };
}

export function derivePlan(doc: PlanDocInput): DerivedPlan {
  if (doc.kind !== 'plan') return NOT_A_PLAN;
  const running = one<{ id: number }>(
    `SELECT id FROM plan_sessions WHERE doc_id = ? AND status = 'running' ORDER BY id DESC LIMIT 1`,
    doc.id,
  );
  const breaking_session_id = running?.id ?? null;
  const found = doc.umbrella_task_id != null ? umbrellaOf(doc.umbrella_task_id) : null;
  const umbrella = found?.umbrella ?? null;
  // A turn in flight wins over everything else, a finished umbrella included:
  // "Next wave" is a breakdown running against a plan whose current tickets are
  // all done, and the row should say what is happening while it runs.
  if (breaking_session_id != null) return { plan_state: 'breaking_down', umbrella, breaking_session_id };
  if (!found) return { plan_state: 'not_broken_down', umbrella: null, breaking_session_id: null };
  // The umbrella's own status is derived from its children by the triggers in
  // db/migrations.ts, so 'done' here means every ticket this plan made is done.
  if (found.umbrella.status === 'done') return { plan_state: 'done', umbrella, breaking_session_id: null };
  // A document edited after its umbrella was created may hold work nobody has a
  // ticket for yet; the row offers "Break down the changes" rather than
  // claiming the whole plan is already on the board.
  const plan_state: DocPlanState = doc.updated_at > found.created_at ? 'changed' : 'converted';
  return { plan_state, umbrella, breaking_session_id: null };
}
