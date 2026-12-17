import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { insert, one, run as dbRun } from '../db.js';
import { featuresRouter } from './features.js';
import { tasksRouter } from './tasks.js';
import * as docs from '../services/docs.js';
import type { BoardData, FeatureDetail } from '@friday/shared';
import {
  cleanupProject,
  makeDecision,
  makeOwner,
  makeProject,
  makeQuestion,
  makeRepo,
  makeRun,
  makeTask,
  makeUser,
  mockClaude,
  startTestApp,
} from '../test/fixtures.js';

// docs/autopilot-plan.md, Chunk G2/G3: the feature page's read and Reopen.
const runClaude = mockClaude();
vi.mock('../services/claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

beforeEach(() => {
  for (const t of ['decisions', 'questions', 'runs', 'task_deps', 'task_activity', 'comments', 'docs', 'tasks'])
    dbRun(`DELETE FROM ${t}`);
});

function feature(ownerId: number, opts: { maxTurns?: number } = {}) {
  const project = makeProject({ owner: ownerId, autopilot: true, autopilotMaxTurns: opts.maxTurns ?? null });
  const repo = makeRepo(project.id);
  const umbrella = makeTask(project.id, { title: 'Queue feature', status: 'running' });
  const first = makeTask(project.id, { title: 'Add the table', parentId: umbrella.id, status: 'done', position: 2 });
  const second = makeTask(project.id, { title: 'Drain it', parentId: umbrella.id, status: 'ready', position: 1 });
  insert('task_deps', { task_id: second.id, depends_on_id: first.id, reason: 'plan' });
  return { project, repo, umbrella, first, second };
}

test('the feature page reads the children in dependency order, their PRs, every decision, and the spend', async () => {
  const owner = makeOwner();
  const { project, repo, umbrella, first, second } = feature(owner.id, { maxTurns: 100 });
  makeRun(first.id, project.id, repo.id, { prUrl: 'https://github.com/o/r/pull/7', turns: 30, status: 'done' });
  const r = makeRun(second.id, project.id, repo.id, { turns: 12, status: 'waiting' });
  const q = makeQuestion(second.id, r.id, { answer: 'Approve and continue' });
  const approved = makeDecision(project.id, second.id, { runId: r.id, questionId: q.id, cost: 0.4 });
  makeDecision(project.id, first.id, { kind: 'merge', verdict: 'merge', reasoning: 'Clean.' });
  makeDecision(project.id, second.id, { verdict: 'pending' });
  const plan = docs.createNote(project.id, {
    title: 'Queue plan',
    content: '# Plan\n\n## Handoffs\n\n### Handoff: #1 Add the table\n\nDone.\n',
    userId: owner.id,
    kind: 'plan',
  });
  docs.setUmbrella(plan.id, umbrella.id);

  const app = await startTestApp([featuresRouter], { defaultUserId: owner.id });
  try {
    const res = await fetch(`${app.baseUrl}/api/tasks/${umbrella.id}/feature`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as FeatureDetail;
    // The dependency comes first even though the board's own position order says otherwise.
    assert.deepEqual(
      body.children.map(c => [c.title, c.status, c.pr_urls, c.waits_for, c.decision_count]),
      [
        ['Add the table', 'done', ['https://github.com/o/r/pull/7'], [], 1],
        ['Drain it', 'ready', [], [], 1],
      ],
    );
    assert.equal(body.driving, true);
    assert.deepEqual(body.plan_doc, { id: plan.id, title: 'Queue plan', slug: plan.slug, handoffs: 1 });
    assert.deepEqual(
      body.decisions.map(d => [d.id === approved.id, d.kind, d.verdict, d.reopenable, d.task_title]),
      [
        [false, 'merge', 'merge', false, 'Add the table'],
        [true, 'gate', 'approve', true, 'Drain it'],
      ],
      'newest first, a decision still pending is not listed, and only the gate is reopenable',
    );
    assert.deepEqual(
      [body.spend.turns, body.spend.max_turns, body.spend.max_hours, body.shipped_at],
      [42, 100, null, null],
    );
  } finally {
    await app.close();
    cleanupProject(project.id);
  }
});

test('a task with nothing under it is not a feature, and a stranger cannot read one', async () => {
  const owner = makeOwner();
  const { project, umbrella } = feature(owner.id);
  const plain = makeTask(project.id, { title: 'Plain' });
  const owned = await startTestApp([featuresRouter], { defaultUserId: owner.id });
  const stranger = await startTestApp([featuresRouter], { defaultUserId: makeUser().id });
  try {
    assert.equal((await fetch(`${owned.baseUrl}/api/tasks/${plain.id}/feature`)).status, 400);
    assert.equal((await fetch(`${stranger.baseUrl}/api/tasks/${umbrella.id}/feature`)).status, 404);
    assert.equal((await fetch(`${owned.baseUrl}/api/tasks/99999/feature`)).status, 404);
  } finally {
    await owned.close();
    await stranger.close();
    cleanupProject(project.id);
  }
});

test('reopen is scoped to the feature and refuses a decision that is not reopenable', async () => {
  const owner = makeOwner();
  const { project, umbrella, second } = feature(owner.id);
  const other = makeTask(project.id, { title: 'Unrelated' });
  const parked = makeDecision(project.id, second.id, { verdict: 'park' });
  const foreign = makeDecision(project.id, other.id, { verdict: 'approve' });
  const app = await startTestApp([featuresRouter], { defaultUserId: owner.id });
  try {
    const post = (taskId: number, did: number) =>
      fetch(`${app.baseUrl}/api/tasks/${taskId}/decisions/${did}/reopen`, { method: 'POST' });
    assert.equal((await post(umbrella.id, parked.id)).status, 400, 'a park is already a person’s');
    assert.equal(
      (await post(umbrella.id, foreign.id)).status,
      404,
      'a decision of some other task is not this feature’s',
    );
    assert.equal((await post(umbrella.id, 99999)).status, 404);
  } finally {
    await app.close();
    cleanupProject(project.id);
  }
});

test('the board carries the "N need you" queue', async () => {
  const owner = makeOwner();
  const { project, umbrella, second } = feature(owner.id);
  const repo = makeRepo(project.id);
  const r = makeRun(second.id, project.id, repo.id, { status: 'waiting' });
  const q = makeQuestion(second.id, r.id);
  makeDecision(project.id, second.id, {
    runId: r.id,
    questionId: q.id,
    verdict: 'park',
    reasoning: 'Two readings of the ticket.',
  });
  const app = await startTestApp([tasksRouter], { defaultUserId: owner.id });
  try {
    const board = (await (await fetch(`${app.baseUrl}/api/projects/${project.id}/board`)).json()) as BoardData;
    assert.equal(board.needYou?.count, 1);
    assert.deepEqual(board.needYou?.tasks[String(second.id)], {
      kind: 'decision',
      why: 'Parked: Two readings of the ticket.',
    });
    assert.equal(board.needYou?.tasks[String(umbrella.id)], undefined);
  } finally {
    await app.close();
    cleanupProject(project.id);
  }
});

test('a decision says when its run is active, so Reopen can be disabled until the run is stopped', async () => {
  const owner = makeOwner();
  const { project, repo, umbrella, second } = feature(owner.id);
  const running = makeRun(second.id, project.id, repo.id, { status: 'running' });
  const q = makeQuestion(second.id, running.id, { answer: 'Approve and continue' });
  makeDecision(project.id, second.id, { runId: running.id, questionId: q.id });
  const app = await startTestApp([featuresRouter], { defaultUserId: owner.id });
  try {
    const res = await fetch(`${app.baseUrl}/api/tasks/${umbrella.id}/feature`);
    const body = (await res.json()) as FeatureDetail;
    assert.deepEqual(
      body.decisions.map(d => [d.reopenable, d.run_active]),
      [[true, true]],
    );
    dbRun(`UPDATE runs SET status = 'waiting' WHERE id = ?`, running.id);
    const after = (await (await fetch(`${app.baseUrl}/api/tasks/${umbrella.id}/feature`)).json()) as FeatureDetail;
    assert.equal(after.decisions[0].run_active, false);
  } finally {
    await app.close();
    cleanupProject(project.id);
  }
});

test('a feature cannot be deleted while any of its subtasks has an active run', async () => {
  const owner = makeOwner();
  const { project, repo, umbrella, second } = feature(owner.id);
  makeRun(second.id, project.id, repo.id, { status: 'running' });
  const app = await startTestApp([tasksRouter], { defaultUserId: owner.id });
  try {
    const res = await fetch(`${app.baseUrl}/api/tasks/${umbrella.id}`, { method: 'DELETE' });
    assert.equal(res.status, 400);
    assert.match(((await res.json()) as { error: string }).error, /subtask/);
    assert.ok(one<{ id: number }>('SELECT id FROM tasks WHERE id = ?', umbrella.id), 'the feature is still there');
    dbRun(`UPDATE runs SET status = 'done' WHERE task_id = ?`, second.id);
    assert.equal((await fetch(`${app.baseUrl}/api/tasks/${umbrella.id}`, { method: 'DELETE' })).status, 200);
  } finally {
    await app.close();
    cleanupProject(project.id);
  }
});
