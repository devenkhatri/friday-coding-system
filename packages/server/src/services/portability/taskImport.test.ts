import { test, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { insert, one, many } from '../../db.js';
import { nowIso } from '../../util.js';
import {
  makeOwner,
  makeProject,
  makeRepo,
  makeWorkflow,
  makeTask,
  makeUser,
  cleanupProject,
} from '../../test/fixtures.js';
import * as docs from '../docs.js';
import * as portability from './index.js';

// Import behaviour: the terminal-status rule, labels, comment fidelity,
// referenced documents, origin and already_imported/skip, the whole-import
// transaction, and the dependency note a single-task import leaves rather
// than dropping the edge silently. Repo mapping (suggestMapping) sits next to
// the export-shape tests for repos in taskExport.test.ts; what an export
// carries (repos, subtasks, docs, keys, origin, format tag, runs) lives there
// too.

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

test('importing keeps a done ticket done, but everything else starts over in Backlog', () => {
  const taskId = seedTask({ status: 'review' });
  const doneTaskId = seedTask({ status: 'done', position: 2000 });
  const target = seedProject();

  const reviewImport = portability.importTask(target, portability.exportTask(taskId).payload, {}, ownerId);
  const doneImport = portability.importTask(target, portability.exportTask(doneTaskId).payload, {}, ownerId);

  // Its branch, worktree and PR live on the other machine; calling it "in review"
  // here would be a claim this instance cannot back up. A done ticket has no
  // live branch to lie about, so it keeps its status.
  assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', reviewImport.task_id)!.status, 'backlog');
  assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', doneImport.task_id)!.status, 'done');
});

test('labels come with the ticket, creating any the target does not have', () => {
  const taskId = seedTask();
  const labelId = insert('labels', { project_id: projectId, name: 'urgent', color: '#ff0000' });
  insert('task_labels', { task_id: taskId, label_id: labelId });

  const payload = portability.exportTask(taskId).payload;
  const target = seedProject();
  const res = portability.importTask(target, payload, {}, ownerId);

  // Spread into plain objects: node:sqlite hands back null-prototype rows, which
  // deepEqual treats as a different shape.
  const labels = many<any>(
    'SELECT l.name, l.color FROM task_labels tl JOIN labels l ON l.id = tl.label_id WHERE tl.task_id = ?',
    res.task_id,
  ).map(l => ({ ...l }));
  assert.deepEqual(labels, [{ name: 'urgent', color: '#ff0000' }]);
  assert.equal(res.created.labels, 1, 'the label the target project did not have was created');
});

test('a plain successful import reports what it wrote, so the result dialog has something to say', () => {
  const taskId = seedTask({ status: 'review' });
  insert('comments', {
    task_id: taskId,
    kind: 'user',
    user_id: ownerId,
    body: 'a comment',
    created_at: nowIso(),
    author_name: null,
  });
  makeTask(projectId, {
    title: 'A subtask',
    status: 'ready',
    priority: 'P2',
    position: 2000,
    parentId: taskId,
    createdBy: ownerId,
  });

  const payload = portability.exportTask(taskId).payload;
  const target = seedProject();
  const res = portability.importTask(target, payload, {}, ownerId);

  assert.equal(res.title, 'Fix the login loop');
  assert.match(res.display, /^#\d+$/);
  assert.equal(res.status, 'backlog', 'a review ticket lands in Backlog, not "review"');
  assert.equal(res.created.subtasks, 1);
  assert.equal(res.created.comments, 1);
  assert.equal(res.created.attachments, 0);
  assert.equal(res.created.docs, 0);
  assert.equal(res.created.labels, 0);
});

// docs/product-tasks-plan.md, Phase 5a: a parent with children is an umbrella,
// and its status is always derived from them by the 0044 triggers
// (db/migrations.ts) - including right after an import writes the parent row
// and then its children, one insert at a time.
test('importing a parent with children derives the umbrella status from them, not from what the export carried', () => {
  const taskId = seedTask({ status: 'review' });
  makeTask(projectId, {
    title: 'Done already',
    status: 'done',
    priority: 'P2',
    position: 2000,
    parentId: taskId,
    createdBy: ownerId,
  });
  makeTask(projectId, {
    title: 'Still open',
    status: 'review',
    priority: 'P2',
    position: 3000,
    parentId: taskId,
    createdBy: ownerId,
  });

  const payload = portability.exportTask(taskId).payload;
  const target = seedProject();
  const res = portability.importTask(target, payload, {}, ownerId);

  // res.status itself only ever reports 'done' or 'backlog' - the result
  // dialog's own long-standing simplification, unrelated to umbrellas - so the
  // derived value below is read from the row directly. Every status but
  // 'done' resets to Backlog on import (see the terminal-status test above),
  // so the two subtasks land as 'done' and 'backlog': not every child is
  // done, nothing is running, and not every child is in review or done (the
  // backlog one isn't) - so the trigger derives 'ready', neither the
  // 'backlog' a lone child would have given nor the 'review' the export
  // itself carried on the parent.
  assert.equal(res.status, 'backlog');
  assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', res.task_id)!.status, 'ready');

  const children = many<any>('SELECT title, status FROM tasks WHERE parent_id = ? ORDER BY title', res.task_id).map(
    c => ({ ...c }),
  );
  assert.deepEqual(children, [
    { title: 'Done already', status: 'done' },
    { title: 'Still open', status: 'backlog' },
  ]);
});

test('a file that is not a Friday export is refused before anything is written', () => {
  const target = seedProject();
  assert.throws(() => portability.importTask(target, { hello: 'world' }, {}, ownerId), /not a Friday task export/);
  assert.throws(() => portability.describeTaskImport(target, { format: 'something/else' }), /not a Friday task export/);
  assert.equal(many('SELECT id FROM tasks WHERE project_id = ?', target).length, 0);
});

test('a document a task refers to travels with it, and is skipped if the target already has the slug', () => {
  const doc = docs.create(projectId, {
    title: 'Design spec',
    description: 'the shape of the fix',
    data: Buffer.from('# Spec'),
    filename: 'spec.md',
    mediaType: 'text/markdown',
    userId: ownerId,
  });
  const taskId = seedTask({ description: `See @doc:${doc.slug} for the shape.` });

  const payload: any = portability.exportTask(taskId).payload;
  assert.deepEqual(
    payload.docs.map((d: any) => d.slug),
    [doc.slug],
  );

  const target = seedProject();
  const res = portability.importTask(target, payload, {}, ownerId);
  const imported = docs.bySlug(target, doc.slug);
  assert.ok(imported, 'the document was created in the target project');
  assert.equal(imported.title, 'Design spec');
  assert.equal(docs.readText(imported), '# Spec');
  assert.equal(
    res.notes.some(n => /already exists/.test(n)),
    false,
  );

  // A second import into the same project already has the slug - it is left
  // alone, not duplicated, and the skip is noted.
  const secondTaskId = seedTask({ description: `Also see @doc:${doc.slug}.`, position: 3000 });
  const secondPayload = portability.exportTask(secondTaskId).payload;
  const secondRes = portability.importTask(target, secondPayload, {}, ownerId);
  assert.ok(secondRes.notes.some(n => n.includes(`@doc:${doc.slug} already exists here`)));
  assert.equal(docs.list(target).filter(d => d.slug === doc.slug).length, 1);
});

test('a single-task import notes a dependency it cannot resolve rather than dropping it silently', () => {
  const taskId = seedTask();
  const otherId = seedTask({ title: 'The other ticket', position: 2000 });
  insert('task_deps', { task_id: taskId, depends_on_id: otherId, reason: 'plan' });

  const payload: any = portability.exportTask(taskId).payload;
  assert.deepEqual(payload.depends_on, [{ key: String(otherId), reason: 'plan' }]);
  assert.equal(payload.key, String(taskId));

  const target = seedProject();
  const res = portability.importTask(target, payload, {}, ownerId);
  assert.equal(res.key, String(taskId));
  assert.ok(res.notes.some(n => /dependency link/.test(n)));
  assert.equal(many('SELECT * FROM task_deps WHERE task_id = ?', res.task_id).length, 0);
});

test("a user comment round-trips with its author's name, kind and original timestamp, without any prefix", () => {
  const taskId = seedTask();
  const author = makeUser({ name: 'Priya Shah' });
  const createdAt = '2020-01-02T03:04:05.000Z';
  insert('comments', {
    task_id: taskId,
    kind: 'user',
    user_id: author.id,
    body: 'please check the login flow',
    created_at: createdAt,
    author_name: null,
  });

  const payload: any = portability.exportTask(taskId).payload;
  assert.equal(payload.comments[0].author, 'Priya Shah');
  assert.equal(payload.comments[0].created_at, createdAt);

  const target = seedProject();
  const res = portability.importTask(target, payload, {}, ownerId);

  const imported = one<any>(
    'SELECT kind, user_id, author_name, body, created_at FROM comments WHERE task_id = ?',
    res.task_id,
  );
  assert.equal(imported.kind, 'user');
  assert.equal(imported.user_id, null);
  assert.equal(imported.author_name, 'Priya Shah');
  assert.equal(imported.body, 'please check the login flow');
  assert.equal(imported.created_at, createdAt);
});

test('a Friday comment keeps kind "friday" with no author_name', () => {
  const taskId = seedTask();
  const createdAt = '2020-02-02T00:00:00.000Z';
  insert('comments', {
    task_id: taskId,
    kind: 'friday',
    user_id: null,
    body: 'run finished',
    created_at: createdAt,
    author_name: null,
  });

  const payload: any = portability.exportTask(taskId).payload;
  const target = seedProject();
  const res = portability.importTask(target, payload, {}, ownerId);

  const imported = one<any>('SELECT kind, author_name, body, created_at FROM comments WHERE task_id = ?', res.task_id);
  assert.equal(imported.kind, 'friday');
  assert.equal(imported.author_name, null);
  assert.equal(imported.body, 'run finished');
  assert.equal(imported.created_at, createdAt);
});

test('an imported plan keeps its original timestamp', () => {
  const taskId = seedTask();
  const runId = insert('runs', {
    task_id: taskId,
    project_id: projectId,
    repo_id: repoId,
    workflow_id: workflowId,
    workflow_name: 'Feature',
    workflow_def: '{}',
    status: 'done',
    stage_index: 0,
    stages: '[]',
    branch: 'friday/x',
    worktree: '/tmp/wt',
    base_branch: 'main',
    pr_url: null,
    cost_usd: 0,
    error: null,
    started_by: ownerId,
    started_at: nowIso(),
    finished_at: nowIso(),
  });
  const planCreatedAt = '2020-04-04T04:04:04.000Z';
  insert('questions', {
    task_id: taskId,
    run_id: runId,
    stage_id: 'plan',
    stage_index: 0,
    kind: 'gate',
    question: 'Review the "Plan" stage output.',
    options: '[]',
    context: '',
    full_text: 'Do the thing.',
    answer: null,
    answered_by: null,
    created_at: planCreatedAt,
    answered_at: null,
  });

  const payload: any = portability.exportTask(taskId).payload;
  assert.equal(payload.plans[0].created_at, planCreatedAt);

  const target = seedProject();
  const res = portability.importTask(target, payload, {}, ownerId);

  const imported = one<any>(
    `SELECT kind, author_name, body, created_at FROM comments WHERE task_id = ? AND kind = 'friday'`,
    res.task_id,
  );
  assert.equal(imported.created_at, planCreatedAt);
  assert.equal(imported.author_name, null);
  assert.match(imported.body, /\*\*Imported plan\*\* \(stage "plan"\)/);
});

test('an imported comment of an unrecognized kind reads as "friday"', () => {
  const taskId = seedTask();
  const payload: any = portability.exportTask(taskId).payload;
  payload.comments = [
    { kind: 'weird-kind', body: 'mystery message', author: 'Somebody', created_at: '2020-05-05T05:05:05.000Z' },
  ];

  const target = seedProject();
  const res = portability.importTask(target, payload, {}, ownerId);

  const imported = one<any>('SELECT kind, author_name, body, created_at FROM comments WHERE task_id = ?', res.task_id);
  assert.equal(imported.kind, 'friday');
  assert.equal(imported.author_name, null);
  assert.equal(imported.body, 'mystery message');
  assert.equal(imported.created_at, '2020-05-05T05:05:05.000Z');
});

test('a subtask that fails to import takes the whole ticket down with it, not just itself', () => {
  const taskId = seedTask();
  makeTask(projectId, {
    title: 'A subtask',
    status: 'ready',
    priority: 'P2',
    position: 2000,
    parentId: taskId,
    createdBy: ownerId,
  });

  const payload: any = portability.exportTask(taskId).payload;
  // Corrupt the subtask so its own insert fails - the import is one transaction,
  // so a half-imported ticket must not land.
  payload.task.subtasks[0].task.title = '';

  const target = seedProject();
  assert.throws(() => portability.importTask(target, payload, {}, ownerId));
  assert.equal(many('SELECT id FROM tasks WHERE project_id = ?', target).length, 0);
});

test('an imported task records its origin so a second import can be recognised, but a subtask does not', () => {
  const taskId = seedTask();
  makeTask(projectId, {
    title: 'A subtask',
    status: 'ready',
    priority: 'P2',
    position: 2000,
    parentId: taskId,
    createdBy: ownerId,
  });

  const payload: any = portability.exportTask(taskId).payload;
  assert.equal(payload.origin.id, taskId);
  assert.ok(payload.origin.instance, 'an instance id was minted');

  const target = seedProject();
  const res = portability.importTask(target, payload, {}, ownerId);

  assert.equal(
    one<any>('SELECT origin FROM tasks WHERE id = ?', res.task_id)!.origin,
    `${payload.origin.instance}:${taskId}`,
  );
  assert.equal(
    one<any>('SELECT origin FROM tasks WHERE parent_id = ?', res.task_id)!.origin,
    null,
    "a subtask has no origin of its own - it isn't a top-level export",
  );
});

test('a bundle with no well-formed origin block imports with a null origin', () => {
  const taskId = seedTask();
  const payload: any = portability.exportTask(taskId).payload;
  delete payload.origin;
  const target = seedProject();
  const res = portability.importTask(target, payload, {}, ownerId);
  assert.equal(one<any>('SELECT origin FROM tasks WHERE id = ?', res.task_id)!.origin, null);
});

test('a preview reports a task already imported from the same origin, only after it has landed, and only in that project', () => {
  const taskId = seedTask();
  const payload = portability.exportTask(taskId).payload;
  const target = seedProject();

  assert.equal(
    portability.describeTaskImport(target, payload).already_imported,
    null,
    'nothing has landed yet, so there is nothing to recognise',
  );

  const res = portability.importTask(target, payload, {}, ownerId);

  const preview = portability.describeTaskImport(target, payload);
  assert.ok(preview.already_imported, 'the second preview recognises the task it already created');
  assert.equal(preview.already_imported.task_id, res.task_id);
  assert.match(preview.already_imported.display, /^#\d+$/, 'this project has no prefix configured');

  // A second, unrelated project must not see a match: the lookup is scoped to
  // the project the import is going into, not global.
  const otherProject = seedProject();
  assert.equal(portability.describeTaskImport(otherProject, payload).already_imported, null);
});

test('skip_if_imported returns the existing task instead of writing a duplicate', () => {
  const taskId = seedTask();
  const payload = portability.exportTask(taskId).payload;
  const target = seedProject();
  const first = portability.importTask(target, payload, {}, ownerId);

  const before = many('SELECT id FROM tasks WHERE project_id = ?', target).length;
  const second = portability.importTask(target, payload, { skip_if_imported: true }, ownerId);

  assert.equal(second.task_id, first.task_id);
  assert.equal(second.skipped, true);
  // The result itself carries the fact (title, display id, status) rather than
  // a note spelling it out - the notes list stays empty for a clean skip.
  assert.deepEqual(second.notes, []);
  assert.equal(second.title, first.title);
  assert.match(second.display, /^#\d+$/);
  assert.equal(second.status, 'backlog');
  assert.deepEqual(second.created, { subtasks: 0, comments: 0, attachments: 0, docs: 0, labels: 0 });
  assert.equal(
    many('SELECT id FROM tasks WHERE project_id = ?', target).length,
    before,
    'skip_if_imported must write nothing',
  );
});

test('without skip_if_imported, the same bundle imports again as a second task', () => {
  const taskId = seedTask();
  const payload = portability.exportTask(taskId).payload;
  const target = seedProject();
  const first = portability.importTask(target, payload, {}, ownerId);
  const second = portability.importTask(target, payload, {}, ownerId);
  assert.notEqual(first.task_id, second.task_id);
  assert.equal(many('SELECT id FROM tasks WHERE project_id = ? AND origin IS NOT NULL', target).length, 2);
});
