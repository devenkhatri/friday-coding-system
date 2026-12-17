import { one, many, parseJson } from '../../db.js';
import type {
  TaskRow,
  ProjectRow,
  RepoRow,
  WorkflowRow,
  LabelRow,
  QuestionRow,
  CommentRow,
  TaskSpecVersionRow,
  TaskUpdateRow,
  TaskDepRow,
  RunRow,
} from '../../db/rows.js';
import * as docs from '../docs.js';
import { nowIso, HttpError } from '../../util.js';
import { FORMAT, instanceId } from './bundle.js';
import { exportAttachments, type ExportedAttachment } from './attachments.js';
import { FileBudget } from './limits.js';
import { taskFilename } from './filename.js';

// The stage fields worth carrying into an export - id, title, status, summary -
// out of the run's full StageState (services/runner/state.ts), which also
// carries session ids and worktree paths that must never travel.
export interface StoredStage {
  id: string;
  title: string;
  status: string;
  summary: string;
}

// Everything a task body carries below the envelope - shared by the top-level
// export and by every subtask, which travels through the same shape (Phase 1a:
// "subtasks travel whole"). `key`/`depends_on` are the source ids task_deps
// resolution (a later step) needs; a single-task import ignores them.
export interface TaskBodyExport {
  key: string;
  task: Record<string, unknown>;
  depends_on: Array<{ key: string; reason: string }>;
  plans: unknown[];
  runs: unknown[];
  comments: unknown[];
  attachments: ExportedAttachment[];
  task_spec_versions: unknown[];
  task_updates: unknown[];
}

// Everything below the envelope for one task, plus the free text this task and
// every one of its subtasks might reference a document from - bubbled up so the
// caller can resolve documents once, across the whole family, rather than
// nesting a docs list inside every subtask.
function exportTaskBody(taskId: number, budget: FileBudget): { body: TaskBodyExport; refTexts: string[] } {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) throw new HttpError(404, 'task not found');

  const repos = many<Pick<RepoRow, 'name' | 'full_name'>>(
    `SELECT r.name, r.full_name FROM task_repos tr JOIN repos r ON r.id = tr.repo_id
     WHERE tr.task_id = ? ORDER BY r.name`,
    taskId,
  ).map(r => ({ name: r.name, full_name: r.full_name ?? null }));

  const workflow = task.workflow_id
    ? one<Pick<WorkflowRow, 'name'>>('SELECT name FROM workflows WHERE id = ?', task.workflow_id)
    : null;

  const specVersions = many<
    Pick<TaskSpecVersionRow, 'version' | 'title' | 'description' | 'source' | 'reason' | 'created_at'>
  >(
    `SELECT version, title, description, source, reason, created_at FROM task_spec_versions
     WHERE task_id = ? ORDER BY version`,
    taskId,
  );
  const updates = many<Pick<TaskUpdateRow, 'body' | 'status' | 'folded_into_version' | 'created_at'>>(
    `SELECT body, status, folded_into_version, created_at FROM task_updates WHERE task_id = ? ORDER BY id`,
    taskId,
  );
  const comments = many<Pick<CommentRow, 'kind' | 'body' | 'created_at'> & { author: string | null }>(
    `SELECT c.kind, c.body, c.created_at, u.name AS author FROM comments c
     LEFT JOIN users u ON u.id = c.user_id WHERE c.task_id = ? ORDER BY c.id`,
    taskId,
  );

  // Tasks are one level deep, so a subtask's own children are never expected,
  // but the exporter does not assume that - it just recurses through the same
  // function, which happens to bottom out immediately in the normal case.
  const childIds = many<Pick<TaskRow, 'id'>>('SELECT id FROM tasks WHERE parent_id = ? ORDER BY id', taskId);
  const subtaskRefTexts: string[] = [];
  const subtasks = childIds.map(c => {
    const child = exportTaskBody(c.id, budget);
    subtaskRefTexts.push(...child.refTexts);
    return child.body;
  });

  const dependsOn = many<Pick<TaskDepRow, 'depends_on_id' | 'reason'>>(
    'SELECT depends_on_id, reason FROM task_deps WHERE task_id = ? ORDER BY rowid',
    taskId,
  ).map(d => ({ key: String(d.depends_on_id), reason: d.reason }));

  const body: TaskBodyExport = {
    key: String(taskId),
    task: {
      title: task.title,
      description: task.description,
      priority: task.priority,
      status: task.status,
      due_date: task.due_date ?? null,
      created_at: task.created_at,
      // By name, because an id from another instance is meaningless. `repo` is
      // the first of `repos` (by name), kept so a 1.0 reader still resolves
      // something even though every repo now travels.
      repo: repos[0] ?? null,
      repos,
      workflow: workflow ? { name: workflow.name } : null,
      labels: many<Pick<LabelRow, 'name' | 'color'>>(
        'SELECT l.name, l.color FROM task_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.task_id = ?',
        taskId,
      ),
      subtasks,
    },
    depends_on: dependsOn,
    // Every plan the task's runs produced, in order: the record of what was decided.
    plans: many<Pick<QuestionRow, 'stage_id' | 'question' | 'full_text' | 'answer' | 'created_at'>>(
      `SELECT stage_id, question, full_text, answer, created_at FROM questions
       WHERE task_id = ? AND full_text IS NOT NULL ORDER BY id`,
      taskId,
    ),
    // What happened, not how it was said. Transcripts stay behind.
    runs: many<RunRow>('SELECT * FROM runs WHERE task_id = ? ORDER BY id', taskId).map(r => ({
      workflow_name: r.workflow_name,
      status: r.status,
      branch: r.branch,
      base_branch: r.base_branch,
      pr_url: r.pr_url,
      diff_stat: r.diff_stat ?? null,
      cost_usd: r.cost_usd,
      started_at: r.started_at,
      finished_at: r.finished_at,
      stages: parseJson<StoredStage[]>(r.stages, []).map(s => ({
        id: s.id,
        title: s.title,
        status: s.status,
        summary: s.summary,
      })),
    })),
    // The human thread. Friday's own run summaries come too, because they are the
    // history; the discussion agent's answers do as well.
    comments,
    attachments: exportAttachments(taskId, budget),
    task_spec_versions: specVersions,
    task_updates: updates,
  };

  const refTexts = [
    task.description,
    ...specVersions.map(v => v.description),
    ...updates.map(u => u.body),
    ...comments.map(c => c.body),
    ...subtaskRefTexts,
  ];

  return { body, refTexts };
}

export interface TaskExportResult {
  payload: Record<string, unknown>;
  filename: string;
}

// `budget` is shared when a project export calls this once per task, so the
// whole bundle stays inside one allowance; `skipDocs` is for that same caller,
// whose import ignores a task's own docs because the project carries them once.
export function exportTask(taskId: number, opts: { budget?: FileBudget; skipDocs?: boolean } = {}): TaskExportResult {
  const budget = opts.budget ?? new FileBudget();
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) throw new HttpError(404, 'task not found');
  const project = one<Pick<ProjectRow, 'name' | 'prefix'>>(
    'SELECT name, prefix FROM projects WHERE id = ?',
    task.project_id,
  )!;

  const { body, refTexts } = exportTaskBody(taskId, budget);

  // Every document this task or one of its subtasks refers to by @doc:<slug>,
  // travelling whole so the reference still resolves after import.
  // The task's own plan documents travel too, the handoffs appended to them
  // included (they are the document's content).
  const exportedDocs = opts.skipDocs ? [] : [...docs.resolve(task.project_id, refTexts)];
  if (!opts.skipDocs)
    for (const plan of docs.plansForUmbrella(taskId))
      if (!exportedDocs.some(d => d.id === plan.id)) exportedDocs.push(plan);
  const bundleDocs = exportedDocs.map(d => ({
    slug: d.slug,
    title: d.title,
    description: d.description,
    filename: d.filename,
    media_type: d.media_type,
    ...budget.inline(`document @doc:${d.slug}`, docs.byteSize(d), () => docs.readBytes(d)),
  }));

  const payload: Record<string, unknown> = {
    format: FORMAT,
    exported_at: nowIso(),
    // Who this came from and what it was there, so an import can recognise a
    // second copy of the same export - see describeTaskImport's
    // already_imported. Only the top-level envelope carries it: a subtask's
    // own body has no origin of its own, it travels as part of its parent's.
    origin: { instance: instanceId(), id: taskId, exported_at: nowIso() },
    from: { project: project.name, prefix: project.prefix ?? null },
    ...body,
    docs: bundleDocs,
  };
  if (!opts.budget && budget.warnings.length) payload.warnings = budget.warnings;
  return { payload, filename: taskFilename(task.title) };
}
