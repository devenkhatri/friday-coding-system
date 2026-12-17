import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { many, one, run as dbRun } from '../db.js';
import { makeDecision, makeProject, makeRepo, makeRun, makeTask } from '../test/fixtures.js';

// docs/autopilot-plan.md, Chunk G5: one summary and one push when the last child
// of a feature is done, however the last child got there.
const notified = vi.hoisted(() => [] as { projectId: number; payload: { title: string; body: string; url: string } }[]);
vi.mock('./push.js', () => ({
  notifyProject: (projectId: number, payload: { title: string; body: string; url: string }) =>
    notified.push({ projectId, payload }),
}));

const { noteTaskDone, featureParkNotice } = await import('./featureShipped.js');

beforeEach(() => {
  notified.length = 0;
  for (const t of ['decisions', 'runs', 'task_activity', 'comments', 'tasks']) dbRun(`DELETE FROM ${t}`);
});

function feature(statuses: string[]) {
  const project = makeProject({ autopilot: true });
  const repo = makeRepo(project.id);
  const umbrella = makeTask(project.id, { title: 'Queue feature', status: 'backlog' });
  const kids = statuses.map((status, i) => {
    const t = makeTask(project.id, { title: `Task ${i + 1}`, parentId: umbrella.id, status, position: i });
    makeRun(t.id, project.id, repo.id, { prUrl: `https://github.com/o/r/pull/${i + 1}`, baseBranch: 'develop' });
    return t;
  });
  return { project, umbrella, kids };
}

const commentsOn = (taskId: number) => many<any>('SELECT * FROM comments WHERE task_id = ?', taskId);

test('the last child done ships the feature: one summary comment, one notification, shipped_at set', () => {
  const { project, umbrella, kids } = feature(['done', 'done', 'done']);
  makeDecision(project.id, kids[0].id, { kind: 'gate' });
  makeDecision(project.id, kids[0].id, { kind: 'merge', verdict: 'merge' });

  noteTaskDone(kids[2].id);

  const comments = commentsOn(umbrella.id);
  assert.equal(comments.length, 1);
  assert.equal(comments[0].kind, 'friday');
  assert.match(comments[0].body, /3 pull requests merged into develop/);
  assert.match(comments[0].body, /Task 1 - https:\/\/github.com\/o\/r\/pull\/1 - 2 Autopilot decisions/);
  assert.match(comments[0].body, /Task 3 - https:\/\/github.com\/o\/r\/pull\/3$/m);
  assert.equal(notified.length, 1);
  assert.deepEqual(notified[0].payload.title, 'Feature Queue feature shipped');
  assert.equal(notified[0].payload.body, '3 pull requests merged into develop');
  assert.equal(notified[0].payload.url, `/projects/${project.id}/board?task=${umbrella.id}`);
  assert.ok(one<any>('SELECT shipped_at FROM tasks WHERE id = ?', umbrella.id).shipped_at);
});

test('it fires once: a second done, a reopened task finishing again, or two at the same time add nothing', () => {
  const { umbrella, kids } = feature(['done', 'done']);
  noteTaskDone(kids[1].id);
  noteTaskDone(kids[1].id);
  noteTaskDone(kids[0].id);
  dbRun(`UPDATE tasks SET status = 'review' WHERE id = ?`, kids[1].id);
  dbRun(`UPDATE tasks SET status = 'done' WHERE id = ?`, kids[1].id);
  noteTaskDone(kids[1].id);
  assert.equal(commentsOn(umbrella.id).length, 1);
  assert.equal(notified.length, 1);
});

test('a feature with a child still open says nothing, and a plain task never ships anything', () => {
  const { umbrella, kids } = feature(['done', 'review']);
  noteTaskDone(kids[0].id);
  assert.equal(commentsOn(umbrella.id).length, 0);
  assert.equal(notified.length, 0);
  assert.equal(one<any>('SELECT shipped_at FROM tasks WHERE id = ?', umbrella.id).shipped_at, null);

  const project = makeProject();
  const plain = makeTask(project.id, { status: 'done' });
  noteTaskDone(plain.id);
  assert.equal(notified.length, 0);
});

test('a child of a feature gets the feature wording for a park, a plain task none', () => {
  const { kids, project } = feature(['waiting']);
  assert.deepEqual(featureParkNotice(kids[0].id, 'The ticket is ambiguous.'), {
    title: 'Feature Queue feature needs you',
    body: `Task #${kids[0].id} Task 1 parked because The ticket is ambiguous.`,
  });
  assert.equal(featureParkNotice(makeTask(project.id).id, 'x'), null);
});

test('the summary is worded from what happened: merged pull requests and tasks approved without one', () => {
  const { umbrella, kids } = feature(['done', 'done', 'done']);
  dbRun(`DELETE FROM runs WHERE task_id IN (?, ?)`, kids[1].id, kids[2].id);
  noteTaskDone(kids[2].id);
  const body = commentsOn(umbrella.id)[0].body as string;
  assert.match(body, /1 pull request merged into develop, 2 approved without a pull request/);
  assert.doesNotMatch(body, /0 pull requests/);
  assert.equal(notified[0].payload.body, '1 pull request merged into develop, 2 approved without a pull request');
});

test('a feature whose tasks were all approved without a pull request never claims a merge', () => {
  const { umbrella, kids } = feature(['done', 'done']);
  dbRun(`DELETE FROM runs`);
  noteTaskDone(kids[1].id);
  const body = commentsOn(umbrella.id)[0].body as string;
  assert.match(body, /This feature shipped: 2 tasks approved without a pull request\./);
  assert.doesNotMatch(body, /merged/);
  const activity = one<any>(`SELECT * FROM task_activity WHERE task_id = ? AND type = 'feature_shipped'`, umbrella.id);
  assert.match(String(activity.detail ?? activity.data ?? ''), /without_pull_request/);
});
