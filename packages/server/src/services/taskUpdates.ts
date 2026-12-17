import { one, many, insert, update, run as exec } from '../db.js';
import type { TaskUpdateRow } from '../db/rows.js';
import { nowIso, HttpError } from '../util.js';
import * as spec from './spec.js';
import type { TaskUpdate } from '@friday/shared';

// A change asked for after the spec was written. Lives in its own table rather
// than as a markdown block inside tasks.description, so each point carries an
// author, a time, a source and a folded state - and hand-editing the spec can
// never corrupt the list. Folding is a human act (the spec has been edited to
// include it); nothing here calls an agent.

export type UpdateSource = 'manual' | 'run_message' | 'intervention' | 'followup';

export type { TaskUpdate };

export function addUpdate(
  taskId: number,
  body: string,
  source: UpdateSource,
  opts: { runId?: number | null; userId?: number | null } = {},
): TaskUpdate {
  const text = String(body ?? '').trim();
  if (!text) throw new HttpError(400, 'say what to add');
  const id = insert('task_updates', {
    task_id: taskId,
    body: text,
    source,
    run_id: opts.runId ?? null,
    status: 'open',
    folded_into_version: null,
    created_by: opts.userId ?? null,
    created_at: nowIso(),
    folded_at: null,
  });
  return one<TaskUpdate>('SELECT * FROM task_updates WHERE id = ?', id)!;
}

// Every update on the ticket, newest last - for the ask card's addenda.
export function listUpdates(taskId: number): (TaskUpdate & { user_name: string | null })[] {
  return many<TaskUpdate & { user_name: string | null }>(
    `SELECT u.*, usr.name AS user_name FROM task_updates u LEFT JOIN users usr ON usr.id = u.created_by
     WHERE u.task_id = ? ORDER BY u.id`,
    taskId,
  );
}

// What a run prompt reads: only what has not yet been written into the spec.
export function openUpdates(taskId: number): (TaskUpdate & { user_name: string | null })[] {
  return many<TaskUpdate & { user_name: string | null }>(
    `SELECT u.*, usr.name AS user_name FROM task_updates u LEFT JOIN users usr ON usr.id = u.created_by
     WHERE u.task_id = ? AND u.status = 'open' ORDER BY u.id`,
    taskId,
  );
}

// Marks an update as already reflected in the spec text. No AI call: a human
// decides this by having edited the description themselves.
export function foldUpdate(taskId: number, updateId: number): TaskUpdate {
  const row = one<TaskUpdateRow>('SELECT * FROM task_updates WHERE id = ? AND task_id = ?', updateId, taskId);
  if (!row) throw new HttpError(404, 'update not found');
  update('task_updates', updateId, {
    status: 'folded',
    folded_into_version: spec.currentVersion(taskId),
    folded_at: nowIso(),
  });
  return one<TaskUpdate>('SELECT * FROM task_updates WHERE id = ?', updateId)!;
}

export function deleteUpdate(taskId: number, updateId: number): void {
  const row = one<Pick<TaskUpdateRow, 'id'>>(
    'SELECT id FROM task_updates WHERE id = ? AND task_id = ?',
    updateId,
    taskId,
  );
  if (!row) throw new HttpError(404, 'update not found');
  exec('DELETE FROM task_updates WHERE id = ?', updateId);
}
