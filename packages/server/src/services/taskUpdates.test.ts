import { test, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { insert, run as exec } from '../db.js';
import { nowIso } from '../util.js';
import { HttpError } from '../util.js';
import * as taskUpdates from './taskUpdates.js';
import * as spec from './spec.js';

let projectId = 0;
let ownerId = 0;
let taskId = 0;

beforeEach(() => {
  ownerId = insert('users', {
    email: `tu-${crypto.randomUUID()}@x.com`,
    name: 'O',
    password_hash: null,
    role: 'owner',
    avatar_color: '#000',
    created_at: nowIso(),
  });
  projectId = insert('projects', {
    name: `TU ${crypto.randomUUID()}`,
    dir: '/tmp/x',
    created_by: ownerId,
    created_at: nowIso(),
  });
  taskId = insert('tasks', {
    project_id: projectId,
    parent_id: null,
    title: 'Do the thing',
    description: 'the spec',
    status: 'ready',
    priority: 'P2',
    assignee_id: null,
    workflow_id: null,
    due_date: null,
    position: 1000,
    created_by: ownerId,
    created_at: nowIso(),
    updated_at: null,
  });
});
afterEach(() => exec('DELETE FROM projects WHERE id = ?', projectId));

test('an added update starts open, with no folded state', () => {
  const u = taskUpdates.addUpdate(taskId, 'also handle the offline case', 'manual', { userId: ownerId });
  assert.equal(u.status, 'open');
  assert.equal(u.source, 'manual');
  assert.equal(u.created_by, ownerId);
  assert.equal(u.folded_into_version, null);
  assert.equal(u.folded_at, null);
});

test('an empty update is refused', () => {
  assert.throws(() => taskUpdates.addUpdate(taskId, '   ', 'manual'), /say what to add/);
});

test('openUpdates only returns what has not been folded yet', () => {
  const open = taskUpdates.addUpdate(taskId, 'still open', 'manual');
  const toFold = taskUpdates.addUpdate(taskId, 'will be folded', 'manual');
  taskUpdates.foldUpdate(taskId, toFold.id);

  const remaining = taskUpdates.openUpdates(taskId);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].id, open.id);

  // listUpdates is the full history: both still show up there.
  assert.equal(taskUpdates.listUpdates(taskId).length, 2);
});

test('folding records the spec version it landed in and a folded_at time, with no AI call', () => {
  spec.record(taskId, { description: 'v2 text' }, { source: 'edit', userId: null });
  spec.record(taskId, { description: 'v3 text' }, { source: 'edit', userId: null });
  const u = taskUpdates.addUpdate(taskId, 'also handle the offline case', 'followup');
  const folded = taskUpdates.foldUpdate(taskId, u.id);
  assert.equal(folded.status, 'folded');
  assert.equal(folded.folded_into_version, 3);
  assert.ok(folded.folded_at);
});

test('folding or deleting an update that belongs to another task is refused', () => {
  const otherTaskId = insert('tasks', {
    project_id: projectId,
    parent_id: null,
    title: 'Other',
    description: '',
    status: 'ready',
    priority: 'P2',
    assignee_id: null,
    workflow_id: null,
    due_date: null,
    position: 1001,
    created_by: ownerId,
    created_at: nowIso(),
    updated_at: null,
  });
  const u = taskUpdates.addUpdate(taskId, 'scoped to the first task', 'manual');
  assert.throws(
    () => taskUpdates.foldUpdate(otherTaskId, u.id),
    (e: unknown) => e instanceof HttpError && e.status === 404,
  );
  assert.throws(
    () => taskUpdates.deleteUpdate(otherTaskId, u.id),
    (e: unknown) => e instanceof HttpError && e.status === 404,
  );
});

test('deleting an update removes it for good', () => {
  const u = taskUpdates.addUpdate(taskId, 'typed by mistake', 'manual');
  taskUpdates.deleteUpdate(taskId, u.id);
  assert.equal(taskUpdates.listUpdates(taskId).length, 0);
});
