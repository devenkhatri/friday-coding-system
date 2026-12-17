import { many, one, parseJson } from '../db.js';
import type { QuestionRow, RunRow, TaskRow, WorkflowRow } from '../db/rows.js';
import { HttpError } from '../util.js';
import { OPEN_QUESTION_SQL } from './runner/questions.js';
import { titleFromAsk } from './runner/planTitle.js';
import * as evidence from './evidence.js';
import { startPreconditions, startTask } from './startTask.js';
import { createTask, taskNumberMap } from './tasks.js';
import { targetOf, taskTarget } from './workflowTarget.js';
import type { VideoCard, VideoCreated, VideoStatus } from '@friday/shared';

// The Videos tab's server side (docs/video-plan.md, Sub-project 3): starting a
// video from one ask, and the cards for the videos a project already has. A video
// is an ordinary task on a workflow whose target is video, so nothing here owns a
// table - the cards are derived from the task, its latest run and its open gate.

const STATUS_LABELS: Record<VideoStatus, string> = {
  storyboarding: 'Storyboarding',
  storyboard_ready: 'Storyboard ready for you',
  producing: 'Producing',
  cut_ready: 'Cut ready for you',
  done: 'Done',
  failed: 'Failed',
};

// The project's Video workflow: the one named Video when it still targets video,
// else the first workflow that does (the builtin may have been renamed or deleted).
function videoWorkflowId(projectId: number): number | null {
  const rows = many<Pick<WorkflowRow, 'id' | 'name' | 'definition'>>(
    'SELECT id, name, definition FROM workflows WHERE project_id = ? ORDER BY id',
    projectId,
  ).filter(w => targetOf(parseJson<{ target?: unknown } | null>(w.definition, null)) === 'video');
  return (rows.find(w => w.name === 'Video') ?? rows[0])?.id ?? null;
}

// Creates a task from the ask on the Video workflow and starts it. Autopilot is
// off and never offered here: a storyboard and a cut are human gates by design.
export async function createAndStart(projectId: number, userId: number, text: string, bucket: string | null) {
  const workflowId = videoWorkflowId(projectId);
  if (workflowId == null) throw new HttpError(400, 'this project has no Video workflow');
  startPreconditions(projectId, workflowId);
  const task = createTask(
    projectId,
    userId,
    {
      title: titleFromAsk(text) || 'New video',
      description: text,
      workflow_id: workflowId,
      autopilot: false,
      attachment_bucket: bucket,
    },
    'videos',
  );
  const runs = await startTask(task.id, userId, {});
  const created: VideoCreated = { task_id: task.id, task_number: task.task_number, run_ids: runs.map(r => r.id) };
  return created;
}

type GateRow = Pick<QuestionRow, 'kind' | 'stage_index'>;

// One status word from the task, its latest run and the gate it is parked on.
export function statusWord(
  task: Pick<TaskRow, 'status'>,
  run: Pick<RunRow, 'status' | 'stage_index'> | null,
  gate: GateRow | null,
): VideoStatus {
  if (run?.status === 'failed' || run?.status === 'canceled') return 'failed';
  if (gate?.kind === 'gate') return gate.stage_index === 0 ? 'storyboard_ready' : 'cut_ready';
  if (task.status === 'done' || run?.status === 'done') return 'done';
  return run && run.stage_index > 0 ? 'producing' : 'storyboarding';
}

// Tasks whose workflow targets video. The LIKE narrows the rows worth loading
// (definitions are stored as compact JSON); taskTarget decides.
export function videoTaskIds(projectId: number): number[] {
  return many<Pick<TaskRow, 'id'>>(
    `SELECT t.id FROM tasks t
       WHERE t.project_id = ? AND (
         t.workflow_id IN (SELECT id FROM workflows WHERE definition LIKE '%"target":"video"%')
         OR (t.workflow_id IS NULL AND EXISTS (
           SELECT 1 FROM runs r WHERE r.task_id = t.id AND r.workflow_def LIKE '%"target":"video"%')))`,
    projectId,
  )
    .map(t => t.id)
    .filter(id => taskTarget(id) === 'video');
}

// The first still of the task's latest cut, or null before a cut exists.
function stillOf(taskId: number): number | null {
  const set = one<{ id: number }>('SELECT id FROM evidence_sets WHERE task_id = ? ORDER BY id DESC LIMIT 1', taskId);
  const steps = set ? (evidence.get(set.id)?.steps ?? []) : [];
  return steps.find(s => s.attachment_id != null)?.attachment_id ?? null;
}

// Newest first.
export function cards(projectId: number): VideoCard[] {
  const ids = new Set(videoTaskIds(projectId));
  if (!ids.size) return [];
  const numbers = taskNumberMap(projectId);
  const tasks = many<TaskRow>('SELECT * FROM tasks WHERE project_id = ? ORDER BY id DESC', projectId).filter(t =>
    ids.has(t.id),
  );
  return tasks.map(t => {
    const run = one<Pick<RunRow, 'id' | 'status' | 'stage_index'>>(
      'SELECT id, status, stage_index FROM runs WHERE task_id = ? ORDER BY id DESC LIMIT 1',
      t.id,
    );
    const gate = run
      ? one<GateRow>(
          `SELECT q.kind, q.stage_index FROM questions q WHERE q.run_id = ? AND ${OPEN_QUESTION_SQL} ORDER BY q.id DESC LIMIT 1`,
          run.id,
        )
      : null;
    const status = statusWord(t, run ?? null, gate ?? null);
    return {
      task_id: t.id,
      task_number: numbers.get(t.id) ?? 0,
      title: t.title,
      status,
      status_label: STATUS_LABELS[status],
      still_attachment_id: stillOf(t.id),
      created_at: t.created_at,
      updated_at: t.updated_at,
    };
  });
}
