import { one, insert, transaction } from '../../db.js';
import type { LabelRow, ProjectRow, TaskRow } from '../../db/rows.js';
import type { TaskImportPreview, TaskImportSuggestion, TaskImportResult } from '@friday/shared';
import * as docs from '../docs.js';
import * as spec from '../spec.js';
import { displayId, taskNumber } from '../tasks.js';
import { nowIso, errorMessage, HttpError } from '../../util.js';
import { assertTaskBundle, isRecord, str, taskOf, taskFieldsOf, repoNamesOf, originKeyOf } from './bundle.js';
import { omittedNote } from './limits.js';
import { importAttachments } from './attachments.js';

// What an import would create, without creating it. The UI shows this so the
// repo and workflow can be chosen before anything lands on the board.
export function describeTaskImport(projectId: number, payload: unknown): TaskImportPreview {
  const p = assertTaskBundle(payload);
  const t = taskOf(p);
  const repo = isRecord(t.repo) ? t.repo : {};
  const workflow = isRecord(t.workflow) ? t.workflow : {};

  const bundleDocs: unknown[] = Array.isArray(p.docs) ? p.docs : [];
  const docsCreate: string[] = [];
  const docsExisting: string[] = [];
  for (const rawItem of bundleDocs) {
    const slug = str(isRecord(rawItem) ? rawItem.slug : undefined);
    if (!slug) continue;
    (docs.bySlug(projectId, slug) ? docsExisting : docsCreate).push(slug);
  }

  return {
    title: str(t.title),
    description: str(t.description),
    priority: str(t.priority, 'P2'),
    repo_hint: repo.name ? str(repo.name) : null,
    repos_hint: repoNamesOf(t),
    workflow_hint: workflow.name ? str(workflow.name) : null,
    labels: Array.isArray(t.labels) ? t.labels.map((l: unknown) => (isRecord(l) ? str(l.name) : '')) : [],
    subtasks: Array.isArray(t.subtasks) ? t.subtasks.length : 0,
    plans: Array.isArray(p.plans) ? p.plans.length : 0,
    runs: Array.isArray(p.runs) ? p.runs.length : 0,
    attachments: Array.isArray(p.attachments) ? p.attachments.length : 0,
    docs: { create: docsCreate, existing: docsExisting },
    already_imported: alreadyImportedFor(projectId, originKeyOf(p)),
  };
}

// The display id (e.g. "FRI-42" or "#7") a task would show on the board, the
// same way the board itself computes it.
function taskDisplayId(projectId: number, taskId: number): string {
  const prefix = one<Pick<ProjectRow, 'prefix'>>('SELECT prefix FROM projects WHERE id = ?', projectId)?.prefix ?? null;
  return displayId(prefix, taskNumber(projectId, taskId));
}

// A task in this project whose `origin` matches this bundle's own origin block
// - the export has already landed here once. `describeTaskImport` shows it so
// the confirm dialog can offer a skip; `importTask` checks it again with
// `skip_if_imported` before writing anything.
function alreadyImportedFor(projectId: number, originKey: string | null): { task_id: number; display: string } | null {
  if (!originKey) return null;
  const existing = one<Pick<TaskRow, 'id'>>(
    'SELECT id FROM tasks WHERE project_id = ? AND origin = ? ORDER BY id DESC LIMIT 1',
    projectId,
    originKey,
  );
  if (!existing) return null;
  return { task_id: existing.id, display: taskDisplayId(projectId, existing.id) };
}

// Best guess at which of this project's repos or workflows the export meant, by
// name. Only a suggestion: the human confirms it before anything is created.
export function suggestMapping(projectId: number, payload: unknown): TaskImportSuggestion {
  const byName = (table: 'repos' | 'workflows', name: string | null): number | null => {
    if (!name) return null;
    const row = one<{ id: number }>(
      `SELECT id FROM ${table} WHERE project_id = ? AND lower(name) = lower(?)`,
      projectId,
      name,
    );
    return row?.id ?? null;
  };
  const t = isRecord(payload) ? taskOf(payload) : {};
  const workflow = isRecord(t.workflow) ? t.workflow : {};
  return {
    repos: repoNamesOf(t).map(name => ({ name, repo_id: byName('repos', name) })),
    workflow_id: byName('workflows', workflow.name ? str(workflow.name) : null),
  };
}

export interface TaskImportMapping {
  repos?: Array<{ name: string; repo_id: number | null }>;
  workflow_id?: number | null;
  // When true and a task with this bundle's origin already exists in the
  // project, importTask writes nothing and returns that task instead.
  skip_if_imported?: boolean;
  // When false, importTask skips the referenced-docs loop entirely: a project
  // import already wrote every document the project bundle carries before it
  // gets to any task, so every task's own copy of those same docs (bundled so
  // a single-task export still stands on its own) would otherwise report a
  // spurious "already exists" note once per task. Defaults to true.
  import_docs?: boolean;
}

// What one import actually wrote, as opposed to what the bundle described.
// Zero across the board for a skipped result - nothing was written.
type TaskImportCreated = TaskImportResult['created'];

function emptyCreated(): TaskImportCreated {
  return { subtasks: 0, comments: 0, attachments: 0, docs: 0, labels: 0 };
}

// The confirmed repo and workflow choices, resolved once and threaded through
// every task and subtask a bundle carries. `repoMap` is keyed by lowercase repo
// name; `''` is the sentinel for "the export named no repo at all, but the
// confirm dialog's single fallback select still let a person attach one".
interface ResolvedMapping {
  repoMap: Map<string, number | null>;
  workflowId: number | null | undefined;
}

function resolvedMappingOf(mapping: TaskImportMapping): ResolvedMapping {
  const repoMap = new Map<string, number | null>();
  for (const r of mapping.repos ?? []) repoMap.set(r.name.toLowerCase(), r.repo_id);
  return { repoMap, workflowId: mapping.workflow_id };
}

// A repo name the confirm dialog never showed (any subtask's own repo, or any
// repo beyond the ones the top task listed) is matched by name here the same
// way suggestMapping would, rather than left to guesswork.
function resolveRepoId(projectId: number, name: string, mapping: ResolvedMapping): number | null {
  const key = name.toLowerCase();
  if (mapping.repoMap.has(key)) return mapping.repoMap.get(key) ?? null;
  return (
    one<{ id: number }>('SELECT id FROM repos WHERE project_id = ? AND lower(name) = lower(?)', projectId, name)?.id ??
    null
  );
}

// The confirm dialog's answer wins, including "decide when it runs" (null): a
// person who saw the workflow select and left it empty meant that. Only when no
// choice was made at all (`undefined`, never sent by the route) is the exported
// name matched here the way suggestMapping would have.
function resolveWorkflowId(projectId: number, name: string | null, mapping: ResolvedMapping): number | null {
  if (mapping.workflowId !== undefined) return mapping.workflowId;
  if (!name) return null;
  return (
    one<{ id: number }>('SELECT id FROM workflows WHERE project_id = ? AND lower(name) = lower(?)', projectId, name)
      ?.id ?? null
  );
}

// One task or subtask, written under `parentId`. Shared by the top-level
// import and by every subtask, which travels through the same bundle shape and
// is written the same way, recursively, with its own `parent_id`. The legacy
// four-field subtask shape (no nested "task" key) is a subset of this one, so
// `taskFieldsOf` reading it as the task itself, and every array field below
// defaulting to empty, is enough to import it unchanged.
function importTaskBody(
  projectId: number,
  body: Record<string, unknown>,
  mapping: ResolvedMapping,
  userId: number,
  parentId: number | null,
  // The bundle's origin key, written onto the top-level task only - a second
  // import of the same export is recognised by its top-level task, never by a
  // subtask, which has no origin of its own and always gets null.
  origin: string | null,
  notes: string[],
  // What this task and every subtask under it actually wrote, accumulated by
  // reference across the whole recursion.
  created: TaskImportCreated,
): number {
  const t = taskFieldsOf(body);
  const title = str(t.title).trim();
  if (!title) throw new HttpError(400, 'the export has no task title');

  const workflow = isRecord(t.workflow) ? t.workflow : {};
  const workflowName = workflow.name ? str(workflow.name) : null;
  const workflowId = resolveWorkflowId(projectId, workflowName, mapping);
  if (workflowName && !workflowId) notes.push(`it used the workflow "${workflowName}", which is not in this project`);

  const repoNames = repoNamesOf(t);
  const repoIds: number[] = [];
  for (const name of repoNames) {
    const id = resolveRepoId(projectId, name, mapping);
    if (id) repoIds.push(id);
    else notes.push(`it came from the repo "${name}", which is not in this project; no repo was set`);
  }
  // The export named no repo at all, but the confirm dialog's fallback select
  // still let a person attach one - the only case a mapping entry is used
  // without a matching exported name.
  if (!repoNames.length && mapping.repoMap.has('')) {
    const id = mapping.repoMap.get('');
    if (id) repoIds.push(id);
  }

  const maxPos = one<{ p: number }>(
    'SELECT COALESCE(MAX(position), 0) p FROM tasks WHERE project_id = ?',
    projectId,
  )!.p;
  const description = str(t.description);
  const dueDate = str(t.due_date);
  const now = nowIso();
  // A `done` task has no live branch to lie about, so it keeps its status;
  // every other status belonged to a branch, worktree and pull request that
  // live on the instance it came from, so it starts over in Backlog.
  const status = str(t.status) === 'done' ? 'done' : 'backlog';
  const taskId = insert('tasks', {
    project_id: projectId,
    parent_id: parentId,
    title,
    description,
    status,
    priority: ['P0', 'P1', 'P2', 'P3'].includes(str(t.priority)) ? str(t.priority) : 'P2',
    assignee_id: null,
    workflow_id: workflowId,
    due_date: /^\d{4}-\d{2}-\d{2}$/.test(dueDate) ? dueDate : null,
    position: maxPos + 1000,
    created_by: userId,
    created_at: now,
    updated_at: null,
    origin,
  });
  for (const repoId of repoIds) insert('task_repos', { task_id: taskId, repo_id: repoId });

  // An export carrying its own version history (see the task_spec_versions loop
  // below) replaces this v1 rather than sitting alongside it; only a foreign or
  // older export with no history gets the single reviewed version this call writes.
  const importedVersions: unknown[] = Array.isArray(body.task_spec_versions) ? body.task_spec_versions : [];
  if (!importedVersions.length) {
    spec.recordCreated(taskId, { title, description }, { source: 'import', userId, createdAt: now });
  }

  // Labels are created in this project if it does not have them, because a label
  // is just a name and a colour and dropping them loses the ticket's shape.
  const labelsArr: unknown[] = Array.isArray(t.labels) ? t.labels : [];
  for (const rawItem of labelsArr) {
    const raw = isRecord(rawItem) ? rawItem : {};
    const name = str(raw.name).trim().slice(0, 24);
    if (!name) continue;
    let label = one<Pick<LabelRow, 'id'>>('SELECT id FROM labels WHERE project_id = ? AND name = ?', projectId, name);
    if (!label) {
      const color = /^#[0-9a-fA-F]{6}$/.test(str(raw.color)) ? str(raw.color) : '#6e8bff';
      label = { id: insert('labels', { project_id: projectId, name, color }) };
      created.labels++;
    }
    insert('task_labels', { task_id: taskId, label_id: label.id });
  }

  // The plans and the history land as comments: this instance never ran these, so
  // inventing run rows for it would put phantom branches on the board.
  const plansArr: unknown[] = Array.isArray(body.plans) ? body.plans : [];
  for (const planItem of plansArr) {
    const plan = isRecord(planItem) ? planItem : {};
    if (!plan.full_text) continue;
    insert('comments', {
      task_id: taskId,
      kind: 'friday',
      user_id: null,
      author_name: null,
      body: `**Imported plan** (stage "${str(plan.stage_id, 'plan')}")\n\n${str(plan.full_text)}`,
      created_at: typeof plan.created_at === 'string' && plan.created_at ? plan.created_at : nowIso(),
    });
    created.comments++;
  }
  // A comment keeps its original kind, author and timestamp - it is history, not
  // something invented by the import - except a kind this instance does not know
  // about, which reads as a Friday comment rather than being dropped.
  const commentsArr: unknown[] = Array.isArray(body.comments) ? body.comments : [];
  for (const commentItem of commentsArr) {
    const c = isRecord(commentItem) ? commentItem : {};
    const commentBody = str(c.body).trim();
    if (!commentBody) continue;
    const kind: 'user' | 'friday' | 'assistant' =
      c.kind === 'user' || c.kind === 'friday' || c.kind === 'assistant' ? c.kind : 'friday';
    const author = typeof c.author === 'string' ? c.author : '';
    insert('comments', {
      task_id: taskId,
      kind,
      user_id: null,
      author_name: kind === 'user' && author ? author : null,
      body: commentBody,
      created_at: typeof c.created_at === 'string' && c.created_at ? c.created_at : nowIso(),
    });
    created.comments++;
  }

  const runsArr: unknown[] = Array.isArray(body.runs) ? body.runs : [];
  if (runsArr.length) {
    const lines = runsArr.map(runItem => {
      const r = isRecord(runItem) ? runItem : {};
      return `- ${str(r.workflow_name, 'run')} (${str(r.status, '?')})${r.pr_url ? ` - ${str(r.pr_url)}` : ''}${r.diff_stat ? ` - ${str(r.diff_stat)}` : ''}`;
    });
    insert('comments', {
      task_id: taskId,
      kind: 'friday',
      user_id: null,
      author_name: null,
      body: `**Imported history.** This ticket ran ${runsArr.length} time(s) elsewhere. Nothing here ran on this machine.\n${lines.join('\n')}`,
      created_at: nowIso(),
    });
    created.comments++;
  }

  const files = importAttachments(body.attachments, taskId, userId, notes);
  if (files) notes.push(`${files} file(s) came with it`);
  created.attachments += files;

  // Versions first, since folded_into_version is a plain number rather than a
  // foreign key - order between the two loops does not matter, but reads better
  // in the order a human built them: the spec, then what was asked of it since.
  for (const versionItem of importedVersions) {
    const v = isRecord(versionItem) ? versionItem : {};
    const versionDescription = str(v.description);
    const version = Number(v.version);
    if (!versionDescription || !Number.isFinite(version)) continue;
    insert('task_spec_versions', {
      task_id: taskId,
      version,
      title: v.title ? str(v.title) : title,
      description: versionDescription,
      source: str(v.source, 'edit'),
      reason: v.reason ? str(v.reason) : '',
      created_by: null,
      created_at: str(v.created_at, nowIso()),
    });
  }
  const taskUpdatesArr: unknown[] = Array.isArray(body.task_updates) ? body.task_updates : [];
  for (const updateItem of taskUpdatesArr) {
    const u = isRecord(updateItem) ? updateItem : {};
    const updateBody = str(u.body).trim();
    if (!updateBody) continue;
    const foldedVersion = Number(u.folded_into_version);
    insert('task_updates', {
      task_id: taskId,
      body: updateBody,
      status: u.status === 'folded' ? 'folded' : 'open',
      folded_into_version: u.folded_into_version != null && Number.isFinite(foldedVersion) ? foldedVersion : null,
      created_by: null,
      created_at: str(u.created_at, nowIso()),
    });
  }

  // Subtasks travel through the same shape and are written the same way,
  // recursively, capped so one export cannot flood the board. A subtask that
  // fails to import fails the whole import - importTask runs the lot inside one
  // transaction, so a half-imported ticket never lands.
  const subtasksArr: unknown[] = Array.isArray(t.subtasks) ? t.subtasks.slice(0, 50) : [];
  for (const subItem of subtasksArr) {
    if (!isRecord(subItem)) continue;
    created.subtasks++;
    importTaskBody(projectId, subItem, mapping, userId, taskId, null, notes, created);
  }

  return taskId;
}

export function importTask(
  projectId: number,
  payload: unknown,
  mapping: TaskImportMapping,
  userId: number,
): TaskImportResult {
  const bundle = assertTaskBundle(payload);
  const originKey = originKeyOf(bundle);

  // Nothing is written for a task this project already has under the same
  // origin: the confirm dialog offered a skip, and the person took it. The
  // result still carries the existing task's own title/display/status so the
  // result dialog has something to say without a note spelling it out.
  if (mapping.skip_if_imported) {
    const already = alreadyImportedFor(projectId, originKey);
    if (already) {
      const existing = one<Pick<TaskRow, 'title' | 'status'>>(
        'SELECT title, status FROM tasks WHERE id = ?',
        already.task_id,
      )!;
      return {
        task_id: already.task_id,
        notes: [],
        key: bundle.key != null ? str(bundle.key) : null,
        skipped: true,
        title: existing.title,
        display: already.display,
        status: existing.status === 'done' ? 'done' : 'backlog',
        created: emptyCreated(),
      };
    }
  }

  return transaction(() => {
    const notes: string[] = [];
    const created = emptyCreated();
    const taskId = importTaskBody(
      projectId,
      bundle,
      resolvedMappingOf(mapping),
      userId,
      null,
      originKey,
      notes,
      created,
    );

    // Documents this task (or a subtask) referenced by @doc:<slug> come with it;
    // a slug the target project already has is left alone rather than duplicated.
    // A project import already wrote every document its own bundle carries
    // before any task lands, so it turns this loop off entirely - otherwise
    // every task bundling the same project docs (so a single-task export still
    // stands on its own) would report the same "already exists" note once per task.
    if (mapping.import_docs !== false) {
      const bundleDocs: unknown[] = Array.isArray(bundle.docs) ? bundle.docs : [];
      for (const rawItem of bundleDocs) {
        const raw = isRecord(rawItem) ? rawItem : {};
        const slug = str(raw.slug);
        try {
          if (slug && docs.bySlug(projectId, slug)) {
            notes.push(`document @doc:${slug} already exists here; kept the existing one`);
            continue;
          }
          const data = Buffer.from(str(raw.data_base64), 'base64');
          if (!data.length) {
            const note = omittedNote('document', str(raw.title, slug || '?'), raw);
            if (note) notes.push(note);
            continue;
          }
          docs.create(projectId, {
            title: str(raw.title, slug || 'Document'),
            description: str(raw.description),
            data,
            filename: str(raw.filename, 'file'),
            mediaType: str(raw.media_type),
            userId,
            slug: slug || undefined,
          });
          created.docs++;
        } catch (err) {
          notes.push(`document "${str(raw.title, slug || '?')}" could not be imported: ${errorMessage(err)}`);
        }
      }
    }

    // A single-task import has no sibling tasks to point at, so an edge here is
    // just noted; a project import resolves these once every task is in.
    const dependsOn: unknown[] = Array.isArray(bundle.depends_on) ? bundle.depends_on : [];
    if (dependsOn.length) {
      notes.push(`its ${dependsOn.length} dependency link(s) point at tasks that are not in this file`);
    }

    const key = bundle.key != null ? str(bundle.key) : null;
    const landed = one<Pick<TaskRow, 'title' | 'status'>>('SELECT title, status FROM tasks WHERE id = ?', taskId)!;
    return {
      task_id: taskId,
      notes,
      key,
      title: landed.title,
      display: taskDisplayId(projectId, taskId),
      status: landed.status === 'done' ? 'done' : 'backlog',
      created,
    };
  });
}
