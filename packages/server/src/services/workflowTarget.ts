import { one, parseJson } from '../db.js';
import type { RunRow, TaskRow, WorkflowRow } from '../db/rows.js';
import type { WorkflowTarget } from '@friday/shared';

// What a workflow's runs work on, read in one place: 'code' (the project's
// product repositories) unless the definition says 'video' (the project's
// hidden video workspace) - docs/video-plan.md, Sub-project 2.

export function targetOf(def: { target?: unknown } | null | undefined): WorkflowTarget {
  return def?.target === 'video' ? 'video' : 'code';
}

// A task's target: its own workflow's definition, or its latest run's when it
// has no workflow (a Dynamic task, or a workflow deleted since) - the run's
// copy is what actually ran, so a follow-up on it inherits the same target.
export function taskTarget(taskId: number): WorkflowTarget {
  const task = one<Pick<TaskRow, 'workflow_id'>>('SELECT workflow_id FROM tasks WHERE id = ?', taskId);
  if (task?.workflow_id != null) {
    const row = one<Pick<WorkflowRow, 'definition'>>('SELECT definition FROM workflows WHERE id = ?', task.workflow_id);
    if (row) return targetOf(parseJson<{ target?: unknown } | null>(row.definition, null));
  }
  const last = one<Pick<RunRow, 'workflow_def'>>(
    'SELECT workflow_def FROM runs WHERE task_id = ? ORDER BY id DESC LIMIT 1',
    taskId,
  );
  return targetOf(parseJson<{ target?: unknown } | null>(last?.workflow_def ?? null, null));
}
