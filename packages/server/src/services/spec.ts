import { diffLines } from 'diff';
import { one, many, insert, update } from '../db.js';
import type { TaskSpecVersionRow } from '../db/rows.js';
import { nowIso } from '../util.js';
import type { SpecVersion as SharedSpecVersion } from '@friday/shared';

// The only writer of tasks.title and tasks.description, so every change to a task's
// spec is captured. record() is for a task that already exists (a PATCH, an accepted
// intervention, a restore); recordCreated() is for the single version a brand new task
// starts with. Both just add a row here and let the caller's own insert/record own the
// tasks table write for description/title/updated_at.

export type SpecSource = 'create' | 'edit' | 'improve' | 'fold' | 'restore' | 'import';

// Same shape as @friday/shared's SpecVersion, except `source` is widened to a
// plain string here: this is read straight off the DB row before any
// narrowing, and every value it can hold is one of SpecSource below (which is
// what the shared type names). Callers that need the narrow shared type cast
// explicitly (see routes/tasks.ts's GET .../spec-versions).
export interface SpecVersion extends Omit<SharedSpecVersion, 'source'> {
  source: string;
}

type SpecVersionRow = TaskSpecVersionRow;

function taskRow(taskId: number) {
  return one<{ title: string; description: string; created_by: number | null; created_at: string }>(
    'SELECT title, description, created_by, created_at FROM tasks WHERE id = ?',
    taskId,
  );
}

function maxVersion(taskId: number): number {
  return one<{ v: number }>('SELECT COALESCE(MAX(version), 0) v FROM task_spec_versions WHERE task_id = ?', taskId)!.v;
}

function insertVersion(
  taskId: number,
  version: number,
  title: string,
  description: string,
  reason: string | undefined,
  source: string,
  userId: number | null,
  createdAt: string,
): void {
  insert('task_spec_versions', {
    task_id: taskId,
    version,
    title,
    description,
    reason: reason ?? '',
    source,
    created_by: userId,
    created_at: createdAt,
  });
}

// Records a new version for a task that may or may not already have history, writing
// tasks.title/description/updated_at itself. Returns the new version number, or null
// (writing nothing) when neither title nor description actually changed.
export function record(
  taskId: number,
  change: { title?: string; description?: string },
  meta: { reason?: string; source: SpecSource; userId: number | null },
): number | null {
  const current = taskRow(taskId);
  if (!current) return null;
  const newTitle = change.title ?? current.title;
  const newDescription = change.description ?? current.description;
  if (newTitle === current.title && newDescription === current.description) return null;

  const now = nowIso();
  let version = maxVersion(taskId);
  if (version === 0) {
    // First change this task has ever had since the versions table existed: back-date
    // its pre-change text as v1, truthfully, at the task's own creation time.
    insertVersion(taskId, 1, current.title, current.description, '', 'create', current.created_by, current.created_at);
    version = 1;
  }
  version += 1;
  insertVersion(taskId, version, newTitle, newDescription, meta.reason, meta.source, meta.userId, now);

  const patch: Record<string, unknown> = { description: newDescription, updated_at: now };
  if (change.title !== undefined) patch.title = newTitle;
  update('tasks', taskId, patch);
  return version;
}

// The one version a brand new task starts with. Called right after the task's own row
// is inserted; does not touch the tasks table, since the caller already wrote it there.
export function recordCreated(
  taskId: number,
  content: { title: string; description: string },
  meta: { reason?: string; source: SpecSource; userId: number | null; createdAt: string },
): void {
  insertVersion(taskId, 1, content.title, content.description, meta.reason, meta.source, meta.userId, meta.createdAt);
}

export function currentVersion(taskId: number): number {
  return maxVersion(taskId);
}

// A full-context unified diff: every line of the new text, unchanged lines included, so
// the reader never wonders what was cut. Fine for spec text, which runs to paragraphs,
// not files.
function unifiedDiff(oldText: string, newText: string): string {
  const parts = diffLines(oldText ?? '', newText ?? '');
  const lines: string[] = [];
  let oldLines = 0,
    newLines = 0;
  for (const part of parts) {
    const chunk = part.value.split('\n');
    if (chunk.length && chunk[chunk.length - 1] === '') chunk.pop(); // trailing split from the final \n
    const prefix = part.added ? '+' : part.removed ? '-' : ' ';
    for (const line of chunk) lines.push(prefix + line);
    if (!part.removed) newLines += chunk.length;
    if (!part.added) oldLines += chunk.length;
  }
  return [`@@ -1,${oldLines} +1,${newLines} @@`, ...lines].join('\n');
}

// Oldest first, each with a diff against the version before it (against '' for v1).
export function listVersions(taskId: number): SpecVersion[] {
  const rows = many<SpecVersionRow & { created_by_name: string | null }>(
    `SELECT v.*, u.name AS created_by_name FROM task_spec_versions v
     LEFT JOIN users u ON u.id = v.created_by
     WHERE v.task_id = ? ORDER BY v.version ASC`,
    taskId,
  );
  let prevTitle = '';
  let prevDescription = '';
  return rows.map(r => {
    const version: SpecVersion = {
      id: r.id,
      version: r.version,
      title: r.title,
      description: r.description,
      reason: r.reason,
      source: r.source,
      created_by: r.created_by,
      created_by_name: r.created_by_name,
      created_at: r.created_at,
      diff: unifiedDiff(prevDescription, r.description),
      title_changed: r.version > 1 && r.title !== prevTitle,
    };
    prevTitle = r.title;
    prevDescription = r.description;
    return version;
  });
}
