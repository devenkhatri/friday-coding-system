import { one, many, insert, run } from '../db.js';
import { PRODUCT_REPO_WHERE } from './repos.js';
import * as attachments from './attachments.js';
import * as runner from './runner.js';
import * as spec from './spec.js';
import { HttpError, nowIso } from '../util.js';
import { enumOf, idList, nonEmptyString, optionalDate, optionalId, parseBody, trimmedString, z } from '../validate.js';
import { bus, emitState } from '../sse.js';
import { EFFORT_LEVELS } from '@friday/shared';
import { asEffortLevel } from './effortLevel.js';
import { drivingOf } from './autopilot.js';
import type { TaskRow, TaskLabelRow, TaskRepoRow, WorkflowRow, RepoRow, ProjectRow } from '../db/rows.js';

// Task domain helpers shared by the tasks route and the services (assistant,
// discussion, the runner) that need to read or create a task without going
// through HTTP. Kept together because they all touch the same handful of
// tables (tasks, task_labels, task_repos) and the per-project numbering that
// sits on top of them.

const PRIORITIES = ['P0', 'P1', 'P2', 'P3'] as const;

// What a new task looks like, whether it came from the New Task dialog, one row of
// a whiteboard breakdown, or the assistant confirming a draft by voice.
const taskCreateBody = z.object({
  title: nonEmptyString(),
  description: z.string().default(''),
  parent_id: optionalId,
  priority: enumOf(PRIORITIES).default('P2'),
  assignee_id: optionalId,
  workflow_id: optionalId,
  // How much thinking this task is worth. Absent means standard, which resolves
  // every stage's rung exactly as the project's ladder wrote it.
  effort_level: enumOf(EFFORT_LEVELS).default('standard'),
  // Task #122: true is explicit on, false explicit off, and null (the default)
  // follows the task's feature and then the project. When driving, the counter
  // agent decides every human checkpoint of this task's runs in a person's
  // place (services/runner/autopilot.ts).
  autopilot: z.boolean().nullable().default(null),
  due_date: optionalDate,
  // Accept repo_ids (array) or legacy repo_id (scalar) for backward compat.
  repo_ids: idList.nullish(),
  repo_id: optionalId,
  label_ids: idList.nullish(),
  attachment_bucket: trimmedString(200).nullish(),
});

function taskLabels(taskId: number): number[] {
  return many<Pick<TaskLabelRow, 'label_id'>>('SELECT label_id FROM task_labels WHERE task_id = ?', taskId).map(
    r => r.label_id,
  );
}

function setTaskLabels(taskId: number, labelIds: number[], projectId: number): void {
  run('DELETE FROM task_labels WHERE task_id = ?', taskId);
  for (const id of [...new Set(labelIds)]) {
    if (one('SELECT id FROM labels WHERE id = ? AND project_id = ?', id, projectId)) {
      insert('task_labels', { task_id: taskId, label_id: id });
    }
  }
}

export function taskRepos(taskId: number): number[] {
  return many<Pick<TaskRepoRow, 'repo_id'>>('SELECT repo_id FROM task_repos WHERE task_id = ?', taskId).map(
    r => r.repo_id,
  );
}

// The count an 'auto'-scope stage resolves against (workflow-schema.ts's
// resolveWorkflowScopes) and resolveStartRepos below share this threshold: a
// reference repository has no worktree of its own and the video workspace is
// not part of the product, so neither counts.
export function productRepoCount(projectId: number): number {
  const row = one<{ n: number }>(
    `SELECT COUNT(*) AS n FROM repos WHERE project_id = ? AND ${PRODUCT_REPO_WHERE}`,
    projectId,
  );
  return row?.n ?? 0;
}

export function setTaskRepos(taskId: number, repoIds: number[], projectId: number): void {
  run('DELETE FROM task_repos WHERE task_id = ?', taskId);
  for (const id of [...new Set(repoIds)]) {
    if (one('SELECT id FROM repos WHERE id = ? AND project_id = ?', id, projectId)) {
      insert('task_repos', { task_id: taskId, repo_id: id });
    }
  }
}

// Points a task at exactly these repos. A schema can say the ids are numbers; only
// the database can say they belong to this project, which is what this adds.
function assignTaskRepos(taskId: number, projectId: number, repoIds: number[]): void {
  for (const rid of repoIds) {
    if (!one('SELECT id FROM repos WHERE id = ? AND project_id = ?', rid, projectId))
      throw new HttpError(400, 'repo not found in this project');
  }
  setTaskRepos(taskId, repoIds, projectId);
}

export function resolveWorkflowId(projectId: number, id: unknown): number | null {
  if (id === undefined || id === null || id === '') return null;
  const wf = one<Pick<WorkflowRow, 'id'>>(
    'SELECT id FROM workflows WHERE id = ? AND project_id = ?',
    Number(id),
    projectId,
  );
  if (!wf) throw new HttpError(400, 'workflow not found in this project');
  return wf.id;
}

// null on the column means "Friday picks": a project's own choice wins while it
// still has that workflow, otherwise fall back to its Feature workflow, then
// whichever sorts first by name - so only a project with zero workflows ever
// hands back null.
export function defaultWorkflowId(projectId: number): number | null {
  const project = one<Pick<ProjectRow, 'default_workflow_id'>>(
    'SELECT default_workflow_id FROM projects WHERE id = ?',
    projectId,
  );
  if (project?.default_workflow_id != null) {
    const chosen = one<Pick<WorkflowRow, 'id'>>(
      'SELECT id FROM workflows WHERE id = ? AND project_id = ?',
      project.default_workflow_id,
      projectId,
    );
    if (chosen) return chosen.id;
  }
  const feature = one<Pick<WorkflowRow, 'id'>>(
    `SELECT id FROM workflows WHERE project_id = ? AND name = 'Feature' ORDER BY id LIMIT 1`,
    projectId,
  );
  if (feature) return feature.id;
  return (
    one<Pick<WorkflowRow, 'id'>>('SELECT id FROM workflows WHERE project_id = ? ORDER BY name LIMIT 1', projectId)
      ?.id ?? null
  );
}

export function resolveRepoId(projectId: number, id: unknown): number | null {
  if (id === undefined || id === null || id === '') return null;
  const repo = one<Pick<RepoRow, 'id'>>('SELECT id FROM repos WHERE id = ? AND project_id = ?', Number(id), projectId);
  if (!repo) throw new HttpError(400, 'repo not found in this project');
  return repo.id;
}

export const taskPublic = (t: TaskRow) => {
  const driving = drivingOf(t);
  return {
    ...t,
    // The column is plain TEXT with a default, so it is narrowed here rather than
    // trusted: a row written by an older release, or by hand, reads as standard.
    effort_level: asEffortLevel(t.effort_level),
    // The task's own setting (true on, false off, null follows its feature and
    // then its project) and the resolved answer with the level that gave it.
    autopilot: t.autopilot_mode === 'on' ? true : t.autopilot_mode === 'off' ? false : null,
    driving: driving.driving,
    driving_by: driving.by,
    label_ids: taskLabels(t.id),
    repo_ids: taskRepos(t.id),
  };
};

// Tasks share one global AUTOINCREMENT id across every project, so the raw id makes a
// poor display number once two projects interleave activity (gaps appear as soon as
// another project creates a task in between). Rank by id within the project instead,
// the same fix already applied to runs as run_number. Prefixed display ids (e.g.
// "FRI-1") are built from this per-project number.
export function taskNumberMap(projectId: number): Map<number, number> {
  const map = new Map<number, number>();
  many<Pick<TaskRow, 'id'>>('SELECT id FROM tasks WHERE project_id = ? ORDER BY id', projectId).forEach((r, i) =>
    map.set(r.id, i + 1),
  );
  return map;
}

export function taskNumber(projectId: number, taskId: number): number {
  return one<{ c: number }>('SELECT COUNT(*) c FROM tasks WHERE project_id = ? AND id <= ?', projectId, taskId)!.c;
}

// Prefixed display id for a task number (e.g. "FRI-2"), matching the board.
// Projects without a configured prefix show the plain "#N" id they always had.
export function displayId(prefix: string | null | undefined, num: number): string {
  return prefix ? `${prefix}-${num}` : `#${num}`;
}

// The inverse of taskNumber: the raw id behind a per-project display number, or
// null if that project has no task at that number.
export function taskIdByNumber(projectId: number, num: number): number | null {
  return (
    one<Pick<TaskRow, 'id'>>(
      'SELECT id FROM tasks WHERE project_id = ? ORDER BY id LIMIT 1 OFFSET ?',
      projectId,
      num - 1,
    )?.id ?? null
  );
}

// The one way a task lands on the board, whether a human pressed Create in the
// New Task dialog or the assistant confirmed a draft by voice. `via` records how,
// on the task's own activity trail.
export function createTask(
  projectId: number,
  // null only for a subtask a project-scope stage's own "subtasks" result
  // proposed (docs/product-tasks-plan.md, Phase 5c, runner/leadSpawn.ts) on a
  // task an auto-run started, which has nobody to credit as the creator;
  // every human-triggered path (the route, the assistant, the whiteboard
  // batch route) still passes a real id.
  userId: number | null,
  body: unknown,
  via?: string,
  specSource: spec.SpecSource = 'create',
): ReturnType<typeof taskPublic> & { task_number: number; spec_version: number } {
  const input = parseBody(taskCreateBody, body);
  const { title, description } = input;
  let parentId: number | null = null;
  if (input.parent_id !== null) {
    const parent = one<TaskRow>('SELECT * FROM tasks WHERE id = ? AND project_id = ?', input.parent_id, projectId);
    if (!parent) throw new HttpError(400, 'parent task not found in this project');
    if (parent.parent_id) throw new HttpError(400, 'subtasks cannot be nested further');
    parentId = parent.id;
  }
  const maxPos = one<{ p: number }>(
    'SELECT COALESCE(MAX(position), 0) p FROM tasks WHERE project_id = ?',
    projectId,
  )!.p;
  const now = nowIso();
  const taskId = insert('tasks', {
    project_id: projectId,
    parent_id: parentId,
    title,
    description,
    status: 'backlog',
    priority: input.priority,
    assignee_id: input.assignee_id,
    workflow_id: resolveWorkflowId(projectId, input.workflow_id),
    effort_level: input.effort_level,
    autopilot_mode: input.autopilot === null ? null : input.autopilot ? 'on' : 'off',
    due_date: input.due_date,
    position: maxPos + 1000,
    created_by: userId,
    created_at: now,
    updated_at: null,
  });
  spec.recordCreated(taskId, { title, description }, { source: specSource, userId, createdAt: now });
  const repoIds = input.repo_ids ?? (input.repo_id === null ? [] : [input.repo_id]);
  if (repoIds.length) assignTaskRepos(taskId, projectId, repoIds);
  if (input.label_ids) setTaskLabels(taskId, input.label_ids, projectId);
  // Files were uploaded against a token before this task existed; they belong to it now,
  // and they went out with the ask itself - the thread shows them on it, and the box on
  // the task's Chat tab is for whatever the person attaches next, not for these.
  if (input.attachment_bucket) {
    attachments.adopt(input.attachment_bucket, 'task', taskId);
    attachments.markSent('task', taskId);
  }
  runner.activity(taskId, userId, 'created', via ? { via } : {});
  emitState();
  return {
    ...taskPublic(one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId)!),
    task_number: taskNumber(projectId, taskId),
    spec_version: spec.currentVersion(taskId),
  };
}

// "Create and start" on a breakdown (docs/workflow-simplification-plan.md,
// Phase 4): every ticket just created goes to Ready, which is the machine's own
// queue (services/scheduler.ts), and the project's auto-run goes on if it was
// off - otherwise Ready would be a queue nothing pulls from. The wake-up is the
// 'slots' event rather than a direct scheduler.kick, because the scheduler
// reaches startTask, which reaches this module.
export function startBatch(projectId: number, taskIds: number[]): void {
  if (!taskIds.length) return;
  const now = nowIso();
  for (const id of taskIds) {
    // An umbrella's own status is derived from its children by trigger, so only
    // tasks that have none are moved by hand here.
    if (one('SELECT 1 FROM tasks WHERE parent_id = ?', id)) continue;
    run(`UPDATE tasks SET status = 'ready', updated_at = ? WHERE id = ? AND project_id = ?`, now, id, projectId);
  }
  const project = one<Pick<ProjectRow, 'auto_run'>>('SELECT auto_run FROM projects WHERE id = ?', projectId);
  if (project && !project.auto_run) run('UPDATE projects SET auto_run = 1 WHERE id = ?', projectId);
  emitState({ project_id: projectId });
  bus.emit('slots', { project_id: projectId });
}

export { PRIORITIES, taskCreateBody, setTaskLabels, assignTaskRepos };
