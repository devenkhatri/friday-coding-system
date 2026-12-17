import { test } from 'vitest';
import assert from 'node:assert/strict';
import { many } from '../db.js';
import type { TaskRow } from '../db/rows.js';
import {
  makeDecision,
  makeProject,
  makeProposal,
  makeQuestion,
  makeRepo,
  makeRun,
  makeTask,
} from '../test/fixtures.js';
import { needYou } from './needYou.js';

// docs/autopilot-plan.md, Chunk G2: the exceptions queue behind the board's
// "N need you" - the tasks Autopilot parked, held, or has proposals waiting on.

const tasksOf = (projectId: number) =>
  many<Pick<TaskRow, 'id' | 'status' | 'parent_id'>>(
    'SELECT id, status, parent_id FROM tasks WHERE project_id = ?',
    projectId,
  );

test('a question the counter agent parked counts, one it is still deciding or approved does not', () => {
  const p = makeProject({ autopilot: true });
  const repo = makeRepo(p.id);
  const parkedTask = makeTask(p.id, { status: 'waiting' });
  const parkedRun = makeRun(parkedTask.id, p.id, repo.id, { status: 'waiting' });
  const parkedQ = makeQuestion(parkedTask.id, parkedRun.id);
  makeDecision(p.id, parkedTask.id, {
    runId: parkedRun.id,
    questionId: parkedQ.id,
    verdict: 'park',
    reasoning: 'The ticket leaves the auth choice open.',
  });

  const decidingTask = makeTask(p.id, { status: 'waiting' });
  const decidingRun = makeRun(decidingTask.id, p.id, repo.id, { status: 'waiting' });
  const decidingQ = makeQuestion(decidingTask.id, decidingRun.id);
  makeDecision(p.id, decidingTask.id, { runId: decidingRun.id, questionId: decidingQ.id, verdict: 'pending' });

  const answeredTask = makeTask(p.id, { status: 'running' });
  const answeredRun = makeRun(answeredTask.id, p.id, repo.id, { status: 'running' });
  const answeredQ = makeQuestion(answeredTask.id, answeredRun.id, { answer: 'Approve and continue' });
  makeDecision(p.id, answeredTask.id, { runId: answeredRun.id, questionId: answeredQ.id, verdict: 'park' });

  const result = needYou(p.id, tasksOf(p.id));
  assert.equal(result.count, 1);
  assert.deepEqual(result.tasks[String(parkedTask.id)], {
    kind: 'decision',
    why: 'Parked: The ticket leaves the auth choice open.',
  });
});

test('a finished task the merge agent left in Review counts until it is merged', () => {
  const p = makeProject({ autoMerge: true });
  const task = makeTask(p.id, { status: 'review' });
  makeDecision(p.id, task.id, { kind: 'merge', verdict: 'park', reasoning: 'No evidence is attached.' });
  assert.equal(needYou(p.id, tasksOf(p.id)).tasks[String(task.id)]?.why, 'Not merged: No evidence is attached.');

  // A later merge decision supersedes the park; a task that left Review is not queued.
  makeDecision(p.id, task.id, { kind: 'merge', verdict: 'merge', reasoning: 'Clean.' });
  assert.equal(needYou(p.id, tasksOf(p.id)).count, 0);
});

test('a pending proposal counts against its feature, once, alongside a budget hold', () => {
  const p = makeProject({ autopilot: true, autopilotMaxTurns: 10 });
  const repo = makeRepo(p.id);
  const feature = makeTask(p.id, { status: 'running' });
  const spent = makeTask(p.id, { parentId: feature.id, status: 'done' });
  makeRun(spent.id, p.id, repo.id, { turns: 10, status: 'done' });
  const held = makeTask(p.id, { parentId: feature.id, status: 'ready' });
  makeProposal(p.id, spent.id, { umbrellaId: feature.id, title: 'Add the retry helper' });
  makeProposal(p.id, spent.id, { umbrellaId: feature.id, title: 'A second idea' });
  makeProposal(p.id, spent.id, { umbrellaId: feature.id, title: 'Already decided', status: 'rejected' });

  const result = needYou(p.id, tasksOf(p.id));
  assert.deepEqual(Object.keys(result.tasks).sort(), [String(feature.id), String(held.id)].sort());
  assert.equal(result.count, 2);
  assert.equal(result.tasks[String(feature.id)].kind, 'proposal');
  assert.match(result.tasks[String(feature.id)].why, /Add the retry helper/);
  assert.equal(result.tasks[String(held.id)].kind, 'budget');
});

test('a project with nothing parked has nobody waiting', () => {
  const p = makeProject({ autopilot: true });
  makeTask(p.id, { status: 'ready' });
  assert.deepEqual(needYou(p.id, tasksOf(p.id)), { count: 0, tasks: {} });
});
