import { test, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, many, run as exec } from '../db.js';
import { nowIso } from '../util.js';
import { record, recordCreated, listVersions, currentVersion } from './spec.js';
import { makeOwner, makeProject, makeTask, cleanupProject } from '../test/fixtures.js';

// services/spec.ts is the only writer of tasks.title/description, so its job is to
// turn every change into truthful, append-only history - including for tasks that
// existed before this table did.

let projectId = 0;
let ownerId = 0;

function newTask(title: string, description: string, createdAt = nowIso()): number {
  return makeTask(projectId, { title, description, status: 'backlog', createdBy: ownerId, createdAt }).id;
}

beforeEach(() => {
  ownerId = makeOwner().id;
  projectId = makeProject({ owner: ownerId }).id;
});
afterEach(() => cleanupProject(projectId));

test('a change that touches neither title nor description writes no version', () => {
  const taskId = newTask('Fix login', 'Original spec');
  const result = record(taskId, { description: 'Original spec' }, { source: 'edit', userId: ownerId });
  assert.equal(result, null);
  assert.equal(listVersions(taskId).length, 0);
  assert.equal(currentVersion(taskId), 0);
});

test('a pre-existing task with no history gets a truthful v1 plus a v2 on its first change', () => {
  const createdAt = '2026-01-01T00:00:00.000Z';
  const taskId = newTask('Fix login', 'Original spec', createdAt);

  const result = record(taskId, { description: 'Original spec, revised' }, { source: 'edit', userId: ownerId });
  assert.equal(result, 2);

  const versions = listVersions(taskId);
  assert.equal(versions.length, 2);
  assert.equal(versions[0].version, 1);
  assert.equal(versions[0].source, 'create');
  assert.equal(versions[0].description, 'Original spec');
  assert.equal(versions[0].created_at, createdAt, "v1 is back-dated to the task's own created_at");
  assert.equal(versions[1].version, 2);
  assert.equal(versions[1].source, 'edit');
  assert.equal(versions[1].description, 'Original spec, revised');

  const task = one<any>('SELECT description, updated_at FROM tasks WHERE id = ?', taskId)!;
  assert.equal(task.description, 'Original spec, revised');
  assert.ok(task.updated_at);
});

test('a second change on an already-versioned task does not repeat the lazy backfill', () => {
  const taskId = newTask('Fix login', 'v1 text');
  record(taskId, { description: 'v2 text' }, { source: 'edit', userId: ownerId });
  const result = record(taskId, { description: 'v3 text' }, { source: 'edit', userId: ownerId });
  assert.equal(result, 3);
  assert.equal(listVersions(taskId).length, 3);
});

test('title-only and description-only changes both create a version with the untouched field carried over', () => {
  const taskId = newTask('Original title', 'Original spec');
  record(taskId, { title: 'New title' }, { source: 'edit', userId: ownerId });
  const task = one<any>('SELECT title, description FROM tasks WHERE id = ?', taskId)!;
  assert.equal(task.title, 'New title');
  assert.equal(task.description, 'Original spec');
  const v2 = listVersions(taskId)[1];
  assert.equal(v2.title, 'New title');
  assert.equal(v2.description, 'Original spec');
});

test("recordCreated writes a task's first version directly, with an honest source", () => {
  const createdAt = nowIso();
  const taskId = newTask('Drafted ticket', 'AI-written spec', createdAt);
  recordCreated(
    taskId,
    { title: 'Drafted ticket', description: 'AI-written spec' },
    { source: 'improve', userId: ownerId, createdAt },
  );

  const versions = listVersions(taskId);
  assert.equal(versions.length, 1);
  assert.equal(versions[0].version, 1);
  assert.equal(versions[0].source, 'improve');
  assert.equal(currentVersion(taskId), 1);
});

test('restore appends a new version rather than rewinding, and keeps every prior one intact', () => {
  const taskId = newTask('Task', 'v1 text');
  record(taskId, { description: 'v2 text' }, { source: 'edit', userId: ownerId });
  record(taskId, { description: 'v3 text' }, { source: 'edit', userId: ownerId });

  const v1 = listVersions(taskId)[0];
  const restored = record(
    taskId,
    { title: v1.title, description: v1.description },
    { reason: `Restored from version ${v1.version}`, source: 'restore', userId: ownerId },
  );
  assert.equal(restored, 4);

  const versions = listVersions(taskId);
  assert.equal(versions.length, 4);
  assert.deepEqual(
    versions.map(v => v.version),
    [1, 2, 3, 4],
  );
  assert.equal(versions[3].source, 'restore');
  assert.equal(versions[3].description, 'v1 text');
  assert.match(versions[3].reason, /Restored from version 1/);
  // Nothing earlier was touched.
  assert.equal(versions[0].description, 'v1 text');
  assert.equal(versions[1].description, 'v2 text');
  assert.equal(versions[2].description, 'v3 text');
});

test('versions cascade away when the task is deleted', () => {
  const taskId = newTask('Task', 'v1 text');
  record(taskId, { description: 'v2 text' }, { source: 'edit', userId: ownerId });
  assert.equal(listVersions(taskId).length, 2);

  exec('DELETE FROM tasks WHERE id = ?', taskId);
  assert.equal(many('SELECT * FROM task_spec_versions WHERE task_id = ?', taskId).length, 0);
});

test('each version carries a diff against the one before it, and v1 diffs against nothing', () => {
  const taskId = newTask('Task', 'line one\nline two');
  record(taskId, { description: 'line one\nline three' }, { source: 'edit', userId: ownerId });

  const versions = listVersions(taskId);
  assert.match(versions[0].diff, /\+line one/);
  assert.match(versions[0].diff, /\+line two/);
  assert.match(versions[1].diff, / line one/);
  assert.match(versions[1].diff, /-line two/);
  assert.match(versions[1].diff, /\+line three/);
});
