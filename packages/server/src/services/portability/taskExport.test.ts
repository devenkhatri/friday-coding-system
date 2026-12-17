import { test, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { insert, one, many } from '../../db.js';
import { nowIso } from '../../util.js';
import { makeOwner, makeProject, makeRepo, makeWorkflow, makeTask, cleanupProject } from '../../test/fixtures.js';
import * as attachments from '../attachments.js';
import * as portability from './index.js';

// What an export carries: every repo of a task (not just the first) and how
// it is mapped to a target project's repos by name, subtasks whole, spec
// versions and updates, and a run's outcome without its transcript or any
// handle back to the machine it ran on. Import behaviour (statuses, labels,
// comments, docs, origin, transactions, dependency notes) lives in
// taskImport.test.ts; the tests here that call importTask do so only to
// confirm the exported shape round-trips, not to exercise import policy.

let ownerId = 0;
let projectId = 0;
let repoId = 0;
let workflowId = 0;
const cleanup: number[] = [];

function seedProject(): number {
  // A short, valid name: makeProject's default embeds a full UUID, which is
  // longer than importProject's 40-char limit on the name it is given.
  const { id } = makeProject({ owner: ownerId, name: `Project ${crypto.randomUUID().slice(0, 8)}` });
  cleanup.push(id);
  return id;
}

beforeEach(() => {
  ownerId = makeOwner().id;
  projectId = seedProject();
  repoId = makeRepo(projectId, { name: 'web' }).id;
  workflowId = makeWorkflow(projectId, { source: 'builtin' }).id;
});

afterEach(() => {
  for (const id of cleanup.splice(0)) cleanupProject(id);
});

function seedTask(over: Record<string, unknown> = {}): number {
  const { id: taskId } = makeTask(projectId, {
    title: 'Fix the login loop',
    description: 'the spec',
    status: 'review',
    priority: 'P1',
    workflowId,
    position: 1000,
    createdBy: ownerId,
    ...over,
  });
  insert('task_repos', { task_id: taskId, repo_id: repoId });
  return taskId;
}

test('a task exports by name, not by id, and carries its files', () => {
  const taskId = seedTask();
  attachments.save({
    data: Buffer.from('fake'),
    filename: 'shot.png',
    mediaType: 'image/png',
    ownerKind: 'task',
    ownerId: taskId,
    kind: 'evidence',
    title: 'After',
    userId: ownerId,
  });

  const payload: any = portability.exportTask(taskId).payload;
  assert.equal(payload.format, 'friday.task/1.1');
  assert.equal(payload.task.repo.name, 'web');
  assert.equal(payload.task.workflow.name, 'Feature');
  // Numeric ids must not appear as the way anything is identified.
  assert.equal(payload.task.repo_id, undefined);
  assert.equal(payload.task.workflow_id, undefined);
  assert.equal(payload.attachments.length, 1);
  assert.equal(Buffer.from(payload.attachments[0].data_base64, 'base64').toString(), 'fake');
});

test('an exported run carries what happened, never the transcript or a session handle', () => {
  const taskId = seedTask();
  insert('runs', {
    task_id: taskId,
    project_id: projectId,
    repo_id: repoId,
    workflow_id: workflowId,
    workflow_name: 'Feature',
    workflow_def: '{}',
    status: 'done',
    stage_index: 0,
    stages: JSON.stringify([
      { id: 'plan', title: 'Plan', status: 'done', summary: 'planned', session_id: 'claude-secret-session' },
    ]),
    branch: 'friday/x',
    worktree: '/tmp/wt',
    base_branch: 'main',
    pr_url: 'https://github.com/a/b/pull/1',
    cost_usd: 1.5,
    error: null,
    started_by: ownerId,
    started_at: nowIso(),
    finished_at: nowIso(),
  });

  const payload: any = portability.exportTask(taskId).payload;
  assert.equal(payload.runs.length, 1);
  assert.equal(payload.runs[0].pr_url, 'https://github.com/a/b/pull/1');
  assert.equal(payload.runs[0].stages[0].summary, 'planned');
  // The CLI session id is a handle to a real conversation, and the worktree is a
  // path on somebody else's disk. Neither has any business travelling.
  assert.equal(payload.runs[0].stages[0].session_id, undefined);
  assert.equal(payload.runs[0].worktree, undefined);
  assert.ok(!JSON.stringify(payload).includes('claude-secret-session'));
});

test('every repo of a task exports and imports, not just the first', () => {
  const taskId = seedTask();
  const apiRepoId = makeRepo(projectId, { name: 'api' }).id;
  insert('task_repos', { task_id: taskId, repo_id: apiRepoId });

  const payload: any = portability.exportTask(taskId).payload;
  // Ordered by name: api before web.
  assert.deepEqual(
    payload.task.repos.map((r: any) => r.name),
    ['api', 'web'],
  );
  // The first (by name) is still written as task.repo, so a 1.0 reader resolves something.
  assert.equal(payload.task.repo.name, 'api');

  const target = seedProject();
  const theirApi = makeRepo(target, { name: 'api' }).id;
  const theirWeb = makeRepo(target, { name: 'web' }).id;
  const suggested = portability.suggestMapping(target, payload);
  assert.deepEqual(
    suggested.repos.map(r => ({ ...r })).sort((a, b) => a.name.localeCompare(b.name)),
    [
      { name: 'api', repo_id: theirApi },
      { name: 'web', repo_id: theirWeb },
    ],
  );

  const res = portability.importTask(target, payload, suggested, ownerId);
  const repoIds = many<any>('SELECT repo_id FROM task_repos WHERE task_id = ? ORDER BY repo_id', res.task_id).map(
    r => r.repo_id,
  );
  assert.deepEqual(repoIds.sort(), [theirApi, theirWeb].sort());
});

test('a repo the target project does not have is reported, not guessed at', () => {
  const taskId = seedTask();
  const payload = portability.exportTask(taskId).payload;
  const target = seedProject();

  const suggested = portability.suggestMapping(target, payload);
  assert.deepEqual(
    suggested.repos.map(r => ({ ...r })),
    [{ name: 'web', repo_id: null }],
    'no repo of that name exists there',
  );

  const res = portability.importTask(target, payload, suggested, ownerId);
  assert.ok(
    res.notes.some(n => /repo/.test(n)),
    `expected a note about the repo, got ${JSON.stringify(res.notes)}`,
  );
  assert.equal(one<any>('SELECT repo_id FROM task_repos WHERE task_id = ?', res.task_id)?.repo_id ?? null, null);
});

test('a repo with the same name in the target is matched, by name', () => {
  const taskId = seedTask();
  const payload = portability.exportTask(taskId).payload;
  const target = seedProject();
  const theirWeb = makeRepo(target, { name: 'web', path: '/tmp/other-web' }).id;

  assert.equal(portability.suggestMapping(target, payload).repos[0]?.repo_id, theirWeb);
});

test("a task's spec versions and updates round-trip through export and import", () => {
  const taskId = seedTask();
  insert('task_spec_versions', {
    task_id: taskId,
    version: 1,
    title: 'Fix the login loop',
    description: 'the original spec',
    source: 'edit',
    reason: '',
    created_by: ownerId,
    created_at: nowIso(),
  });
  insert('task_spec_versions', {
    task_id: taskId,
    version: 2,
    title: 'Fix the login loop',
    description: 'the folded spec',
    source: 'fold',
    reason: 'Folded update #1',
    created_by: ownerId,
    created_at: nowIso(),
  });
  insert('task_updates', {
    task_id: taskId,
    body: 'already folded',
    status: 'folded',
    folded_into_version: 2,
    created_by: ownerId,
    created_at: nowIso(),
  });
  insert('task_updates', {
    task_id: taskId,
    body: 'still open',
    status: 'open',
    folded_into_version: null,
    created_by: ownerId,
    created_at: nowIso(),
  });

  const payload: any = portability.exportTask(taskId).payload;
  assert.equal(payload.task_spec_versions.length, 2);
  assert.equal(payload.task_spec_versions[1].source, 'fold');
  assert.equal(payload.task_updates.length, 2);

  const target = seedProject();
  const res = portability.importTask(target, payload, {}, ownerId);

  const versions = many<any>(
    'SELECT version, description, source, reason FROM task_spec_versions WHERE task_id = ? ORDER BY version',
    res.task_id,
  );
  assert.deepEqual(
    versions.map(v => ({ ...v })),
    [
      { version: 1, description: 'the original spec', source: 'edit', reason: '' },
      { version: 2, description: 'the folded spec', source: 'fold', reason: 'Folded update #1' },
    ],
  );

  const updates = many<any>(
    'SELECT body, status, folded_into_version FROM task_updates WHERE task_id = ? ORDER BY id',
    res.task_id,
  ).map(u => ({ ...u }));
  assert.deepEqual(updates, [
    { body: 'already folded', status: 'folded', folded_into_version: 2 },
    { body: 'still open', status: 'open', folded_into_version: null },
  ]);
});

test('a subtask carries its own labels and attachments, not just its title', () => {
  const taskId = seedTask();
  const { id: subtaskId } = makeTask(projectId, {
    title: 'Write the migration',
    description: 'part of the fix',
    status: 'ready',
    priority: 'P2',
    position: 2000,
    parentId: taskId,
    createdBy: ownerId,
  });
  const labelId = insert('labels', { project_id: projectId, name: 'db', color: '#00ff00' });
  insert('task_labels', { task_id: subtaskId, label_id: labelId });
  attachments.save({
    data: Buffer.from('subtask-file'),
    filename: 'notes.txt',
    mediaType: 'text/plain',
    ownerKind: 'task',
    ownerId: subtaskId,
    kind: 'input',
    title: null,
    userId: ownerId,
  });

  const payload: any = portability.exportTask(taskId).payload;
  assert.equal(payload.task.subtasks.length, 1);
  const sub = payload.task.subtasks[0];
  assert.equal(sub.task.title, 'Write the migration');
  assert.deepEqual(
    sub.task.labels.map((l: any) => ({ ...l })),
    [{ name: 'db', color: '#00ff00' }],
  );
  assert.equal(sub.attachments.length, 1);

  const target = seedProject();
  const res = portability.importTask(target, payload, {}, ownerId);
  const importedSub = one<any>('SELECT * FROM tasks WHERE parent_id = ?', res.task_id)!;
  assert.equal(importedSub.title, 'Write the migration');
  const subLabels = many<any>(
    'SELECT l.name, l.color FROM task_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.task_id = ?',
    importedSub.id,
  ).map(l => ({ ...l }));
  assert.deepEqual(subLabels, [{ name: 'db', color: '#00ff00' }]);
  assert.equal(attachments.listFor('task', importedSub.id).length, 1);
});
