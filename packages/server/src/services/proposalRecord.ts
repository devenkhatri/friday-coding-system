import { insert, one, run, update, transaction } from '../db.js';
import type { RunRow, TaskProposalRow, TaskRow } from '../db/rows.js';
import { emitState } from '../sse.js';
import { HttpError, nowIso } from '../util.js';
import { createTask } from './tasks.js';
import { getRow, type ProposalDraft, type StoredDep } from './proposals.js';

// Writing proposals down (docs/autopilot-plan.md, Chunk E1): a stage's list as
// pending rows under the source task's umbrella, and the tasks a lead or a
// finished stage already produced as accepted rows. Split from proposals.ts,
// which re-exports everything here, to keep each file under the house limit.

export function comment(taskId: number, body: string): void {
  insert('comments', { task_id: taskId, kind: 'friday', user_id: null, body, created_at: nowIso() });
}

// The umbrella a task's proposals land under: its own parent, itself when it
// already is one (a lead that spawned subtasks), or - for a plain task on its
// first proposal - a new umbrella created around it, which then holds the task
// and every task proposed. Never a second level: a proposal from a child always
// lands beside it. The new umbrella keeps the task's own Autopilot setting so
// the siblings follow whatever drove the task.
export function resolveUmbrella(sourceTaskId: number): number {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', sourceTaskId);
  if (!task) throw new HttpError(404, 'task not found');
  if (task.parent_id) return task.parent_id;
  if (one('SELECT 1 FROM tasks WHERE parent_id = ?', task.id)) return task.id;
  return transaction(() => {
    const umbrella = createTask(
      task.project_id,
      null,
      {
        title: task.title,
        description: `A feature made around #${task.id} when it proposed more tasks.`,
        priority: task.priority,
        autopilot: task.autopilot_mode === 'on' ? true : task.autopilot_mode === 'off' ? false : null,
      },
      'proposal',
    );
    update('tasks', task.id, { parent_id: umbrella.id });
    // The umbrella's status is derived by a trigger on a child's status change
    // or insert; writing the parent id alone fires neither.
    run('UPDATE tasks SET status = status WHERE id = ?', task.id);
    comment(umbrella.id, `Friday made this feature around #${task.id} "${task.title}" when it proposed more tasks.`);
    return umbrella.id;
  });
}

interface SourceRun {
  id: number;
  project_id: number;
  task_id: number;
}

/**
 * Records a stage's proposals as pending rows under the source task's umbrella.
 * Rows come back in the order they were named. Posts one comment on the umbrella.
 */
export function record(
  source: Pick<RunRow, 'id' | 'project_id' | 'task_id'>,
  stageId: string,
  drafts: ProposalDraft[],
): TaskProposalRow[] {
  const r: SourceRun = source;
  const umbrellaId = resolveUmbrella(r.task_id);
  const now = nowIso();
  const rows = transaction(() => {
    const ids: number[] = [];
    return drafts.map((d, i) => {
      const deps: StoredDep[] = [];
      for (const ref of d.depends_on) {
        if ('index' in ref) {
          if (ids[ref.index] != null) deps.push(`proposal:${ids[ref.index]}`);
        } else if (!deps.includes(ref.task)) deps.push(ref.task);
      }
      const id = insert('task_proposals', {
        project_id: r.project_id,
        umbrella_id: umbrellaId,
        source_task_id: r.task_id,
        source_run_id: r.id,
        source_stage_id: stageId,
        source: 'stage',
        title: d.title,
        description: d.description,
        depends_on: JSON.stringify(deps),
        blocks_me: d.blocks_me ? 1 : 0,
        status: 'pending',
        created_task_id: null,
        merged_into_task_id: null,
        decided_by: null,
        decided_via: null,
        reason: '',
        decision_id: null,
        created_at: now,
        decided_at: null,
      });
      ids[i] = id;
      return getRow(id)!;
    });
  });
  const lines = rows.map(p => `- ${p.title}${p.blocks_me ? ' (blocks #' + r.task_id + ')' : ''}`);
  comment(
    umbrellaId,
    `Stage "${stageId}" of #${r.task_id} proposed ${rows.length} task${rows.length === 1 ? '' : 's'}:\n${lines.join('\n')}`,
  );
  emitState({ project_id: r.project_id, task_id: umbrellaId });
  return rows;
}

/** Records tasks a lead created itself (leadSpawn) as already accepted rows. */
export function recordCreated(
  lead: Pick<RunRow, 'id' | 'project_id' | 'task_id'>,
  stageId: string,
  created: { id: number; title: string; description: string; depends_on: number[] }[],
): void {
  const now = nowIso();
  for (const c of created) {
    insert('task_proposals', {
      project_id: lead.project_id,
      umbrella_id: lead.task_id,
      source_task_id: lead.task_id,
      source_run_id: lead.id,
      source_stage_id: stageId,
      source: 'lead_spawn',
      title: c.title,
      description: c.description,
      depends_on: JSON.stringify(c.depends_on),
      blocks_me: 0,
      status: 'accepted',
      created_task_id: c.id,
      merged_into_task_id: null,
      decided_by: null,
      decided_via: null,
      reason: 'Created by the lead when it handed its task to subtasks.',
      decision_id: null,
      created_at: now,
      decided_at: now,
    });
  }
}

/**
 * Records a finished stage's single recommended follow-up. It stays a card a
 * person files (nothing creates it here), so the row is accepted with no task
 * yet; a rerun of the stage replaces what the last attempt left.
 */
export function recordFollowUp(
  source: Pick<RunRow, 'id' | 'project_id' | 'task_id'>,
  stageId: string,
  proposal: { title: string; description: string } | null,
): void {
  run(
    `DELETE FROM task_proposals WHERE source = 'follow_up' AND source_run_id = ? AND source_stage_id = ?`,
    source.id,
    stageId,
  );
  if (!proposal) return;
  const now = nowIso();
  insert('task_proposals', {
    project_id: source.project_id,
    umbrella_id:
      one<Pick<TaskRow, 'parent_id'>>('SELECT parent_id FROM tasks WHERE id = ?', source.task_id)?.parent_id ?? null,
    source_task_id: source.task_id,
    source_run_id: source.id,
    source_stage_id: stageId,
    source: 'follow_up',
    title: proposal.title,
    description: proposal.description,
    depends_on: '[]',
    blocks_me: 0,
    status: 'accepted',
    created_task_id: null,
    merged_into_task_id: null,
    decided_by: null,
    decided_via: null,
    reason: 'Offered on the review card for a person to file.',
    decision_id: null,
    created_at: now,
    decided_at: now,
  });
}
