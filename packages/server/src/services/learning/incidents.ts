import path from 'node:path';
import { one, many, insert, update, run as dbRun } from '../../db.js';
import type { IncidentRow as DbIncidentRow, ProjectRow, TaskRow } from '../../db/rows.js';
import * as spec from '../spec.js';
import { ROOT } from '../../env.js';
import { emitState } from '../../sse.js';
import { nowIso, truncate } from '../../util.js';
import { demote } from './reinforcement.js';
import { ESCALATION_THRESHOLD, KIND_WEIGHT, fingerprint } from './types.js';
import type { IncidentKind, IncidentRow, LessonRow, RunLike } from './types.js';

// ---------- incidents ----------

export function recordIncident(
  run: RunLike,
  stageId: string | null,
  kind: IncidentKind,
  attempt: number,
  symptom: string,
): IncidentRow {
  const text = truncate(String(symptom ?? '').trim() || kind, 1500);
  const fp = fingerprint(stageId, kind, text);
  const id = insert('incidents', {
    project_id: run.project_id,
    task_id: run.task_id,
    run_id: run.id,
    stage_id: stageId,
    workflow_name: run.workflow_name,
    kind,
    attempt,
    symptom: text,
    fingerprint: fp,
    resolution: null,
    resolved_run_id: null,
    resolved_at: null,
    reflected: 0,
    lesson_id: null,
    escalated_task_id: null,
    created_at: nowIso(),
  });
  const row = one<IncidentRow>('SELECT * FROM incidents WHERE id = ?', id)!;
  onRecurrence(row);
  return row;
}

// Weighted count of this fingerprint across distinct runs in the project.
export function recurrenceScore(projectId: number, fp: string): { score: number; runs: number[] } {
  const rows = many<{ run_id: number; kind: IncidentKind }>(
    `SELECT run_id, kind FROM incidents WHERE project_id = ? AND fingerprint = ? ORDER BY id`,
    projectId,
    fp,
  );
  const seen = new Map<number, number>();
  for (const r of rows) seen.set(r.run_id, Math.max(seen.get(r.run_id) ?? 0, KIND_WEIGHT[r.kind] ?? 1));
  return { score: [...seen.values()].reduce((a, b) => a + b, 0), runs: [...seen.keys()] };
}

// A failure that comes back while a lesson about it is active means the lesson
// did not work: it loses confidence and the next post-mortem rewrites it. Past
// the threshold, the loop stops trusting prompts and files a ticket instead.
function onRecurrence(inc: IncidentRow): void {
  const { score, runs } = recurrenceScore(inc.project_id, inc.fingerprint);
  if (runs.length < 2) return;
  const lesson = activeLessonFor(inc.project_id, inc.fingerprint);
  if (lesson && !runs.slice(0, -1).every(r => r === inc.run_id)) demote(lesson, inc.run_id);
  if (score >= ESCALATION_THRESHOLD) escalate(inc, runs);
}

function activeLessonFor(projectId: number, fp: string): LessonRow | null {
  return one<LessonRow>(
    `SELECT * FROM lessons WHERE fingerprint = ? AND status = 'active' AND (project_id = ? OR project_id IS NULL) ORDER BY confidence DESC LIMIT 1`,
    fp,
    projectId,
  );
}

// Pair every open incident on this task and stage with what finally worked.
export function pairResolution(run: RunLike, stageId: string | null, resolution: string): number {
  const rows = many<IncidentRow>(
    `SELECT * FROM incidents WHERE task_id = ? AND resolution IS NULL AND (stage_id = ? OR ? IS NULL) ORDER BY id`,
    run.task_id,
    stageId,
    stageId,
  );
  const text = truncate(String(resolution ?? '').trim(), 1500);
  for (const r of rows)
    update('incidents', r.id, {
      resolution: text || 'succeeded on a later attempt',
      resolved_run_id: run.id,
      resolved_at: nowIso(),
    });
  return rows.length;
}

export function unreflectedIncidents(runId: number): IncidentRow[] {
  return many<IncidentRow>(`SELECT * FROM incidents WHERE run_id = ? AND reflected = 0 ORDER BY id`, runId);
}

export function listIncidents(
  projectId: number,
  limit = 60,
): (IncidentRow & { task_title: string; task_number: number | null; escalated_task_number: number | null })[] {
  return many<IncidentRow & { task_title: string; task_number: number | null; escalated_task_number: number | null }>(
    `SELECT i.*, t.title AS task_title,
       (SELECT COUNT(*) FROM tasks t2 WHERE t2.project_id = i.project_id AND t2.id <= t.id) AS task_number,
       (SELECT COUNT(*) FROM tasks t3 WHERE t3.project_id = i.project_id AND t3.id <= i.escalated_task_id) AS escalated_task_number
     FROM incidents i LEFT JOIN tasks t ON t.id = i.task_id
     WHERE i.project_id = ? ORDER BY i.id DESC LIMIT ?`,
    projectId,
    limit,
  );
}

// ---------- escalation ----------

// The project whose repo is Friday itself, if this instance has one; that is
// where a change to Friday's workflows belongs. Otherwise the failing project.
function fridayProjectId(fallback: number): number {
  const root = path.resolve(ROOT).toLowerCase();
  const repos = many<{ project_id: number; path: string }>('SELECT project_id, path FROM repos');
  const own = repos.find(r => path.resolve(r.path).toLowerCase() === root);
  return own?.project_id ?? fallback;
}

function escalate(inc: IncidentRow, runIds: number[]): void {
  const already = one<Pick<DbIncidentRow, 'escalated_task_id'>>(
    `SELECT escalated_task_id FROM incidents WHERE project_id = ? AND fingerprint = ? AND escalated_task_id IS NOT NULL LIMIT 1`,
    inc.project_id,
    inc.fingerprint,
  );
  if (already) {
    const t = one<Pick<TaskRow, 'status'>>('SELECT status FROM tasks WHERE id = ?', already.escalated_task_id);
    // Reopen the conversation only once the previous ticket is closed.
    if (t && t.status !== 'done') {
      update('incidents', inc.id, { escalated_task_id: already.escalated_task_id });
      return;
    }
  }
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', inc.project_id);
  const lesson = activeLessonFor(inc.project_id, inc.fingerprint);
  const target = fridayProjectId(inc.project_id);
  const where = inc.stage_id
    ? `the "${inc.stage_id}" stage of workflow "${inc.workflow_name}"`
    : `workflow "${inc.workflow_name}"`;
  const title = `Recurring failure: ${truncate(inc.symptom.replace(/\s+/g, ' '), 70)}`;
  const description = [
    `Friday's learning loop has seen the same failure ${runIds.length} times in project "${project?.name ?? inc.project_id}", in ${where}, and a memory lesson has not stopped it. Prompting is not enough; change the workflow, the tooling, or Friday itself so this cannot happen again.`,
    '',
    '## Symptom',
    inc.symptom,
    '',
    '## Occurrences',
    ...runIds.map(id => `- run ${id}`),
    '',
    lesson
      ? `## Lesson that did not hold\nWhen ${lesson.situation}\nRule: ${lesson.rule}\n(confidence ${Math.round(lesson.confidence * 100)}%, failed ${lesson.times_failed}x)\n`
      : '',
    '## What to deliver',
    `- Find the root cause across the runs above (their transcripts are in data/runs/).`,
    `- Change the workflow stage, its prompt, its tool allowlist, or the runner so the failure is prevented or detected before the stage ends.`,
    `- Retire or rewrite the lesson once the real fix is in.`,
    '',
    `Fingerprint: ${inc.fingerprint}`,
  ]
    .filter(l => l !== undefined)
    .join('\n');
  const pos =
    one<{ p: number }>('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM tasks WHERE project_id = ?', target)?.p ?? 1;
  const escalatedAt = nowIso();
  const taskId = insert('tasks', {
    project_id: target,
    parent_id: null,
    title,
    description,
    status: 'backlog',
    priority: 'P1',
    assignee_id: null,
    workflow_id: null,
    position: pos,
    created_by: null,
    created_at: escalatedAt,
    updated_at: escalatedAt,
  });
  spec.recordCreated(taskId, { title, description }, { source: 'create', userId: null, createdAt: escalatedAt });
  dbRun(
    'UPDATE incidents SET escalated_task_id = ? WHERE project_id = ? AND fingerprint = ?',
    taskId,
    inc.project_id,
    inc.fingerprint,
  );
  insert('task_activity', {
    task_id: taskId,
    user_id: null,
    type: 'escalated',
    data: JSON.stringify({ fingerprint: inc.fingerprint, from_task: inc.task_id, runs: runIds }),
    created_at: nowIso(),
  });
  insert('comments', {
    task_id: inc.task_id,
    kind: 'friday',
    user_id: null,
    body: `This failure has now recurred ${runIds.length} times. Friday opened task #${taskId} to fix the cause instead of retrying.`,
    created_at: nowIso(),
  });
  // Two projects can be touched here: the escalation task lands in the Friday project
  // for this instance, while the comment goes on the ticket that kept failing.
  emitState({ project_id: target, task_id: taskId });
  if (inc.project_id !== target) emitState({ project_id: inc.project_id, task_id: inc.task_id });
}
