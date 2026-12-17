import { test, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { insert, one, many, run as exec } from '../db.js';
import { makeOwner, makeProject, makeRepo, makeTask, makeRun } from '../test/fixtures.js';
import { planStageIndex, interventionOptions, addIntervention } from './runner.js';
import { contextBlocks } from './runner/prompts.js';
import { resetStagesFrom } from './runner/interventions.js';
import { getRun, getStages, saveStages } from './runner/state.js';
import * as taskUpdates from './taskUpdates.js';
import * as spec from './spec.js';
import type { WorkflowDef } from '../workflow-schema.js';

// The task section's rules (the spec version in the heading, only open updates
// listed, the section omitted entirely when there are none) read straight off
// contextBlocks, by run id rather than through a whole stage prompt.
function contextBlocksForTest(runId: number, stageId = '', texts: string[] = []): string[] {
  const run = getRun(runId)!;
  return contextBlocks(run, getStages(run), run.branch, stageId, { texts });
}

// Adding points to a running task is the one feature that can rewind work already
// done, so the decisions it makes are worth pinning: which stage counts as the
// planning stage, and what each of the two answers would actually rerun.

const stage = (id: string, title: string): any => ({
  id,
  title,
  model: 'sonnet',
  permissionMode: 'acceptEdits',
  allowedTools: [],
  gate: 'auto',
  retry: 1,
  maxTurns: 40,
  timeoutMin: 30,
  prompt: '',
});

const FEATURE: WorkflowDef = {
  name: 'Feature',
  description: '',
  stages: [
    stage('plan', 'Plan'),
    stage('implement', 'Implement'),
    stage('test', 'Test'),
    stage('review', 'Self-review'),
  ],
  finalize: { commit: true, pr: 'auto' },
  reflection: false,
};

let projectId = 0;
let ownerId = 0;

function newRun(status: string, stageIndex: number, wf: WorkflowDef = FEATURE): { id: number; taskId: number } {
  const repoId = makeRepo(projectId).id;
  const taskId = makeTask(projectId, {
    description: 'the original spec',
    status: 'running',
    createdBy: ownerId,
    position: 1000,
  }).id;
  insert('task_repos', { task_id: taskId, repo_id: repoId });
  const { id } = makeRun(taskId, projectId, repoId, {
    workflowName: wf.name,
    workflowDef: wf,
    status,
    stageIndex,
    stages: wf.stages.map(s => ({
      id: s.id,
      title: s.title,
      status: 'pending',
      summary: '',
      session_id: null,
      attempts: 0,
      model: s.model,
    })),
    startedBy: ownerId,
  });
  return { id, taskId };
}

beforeEach(() => {
  ownerId = makeOwner({ name: 'O' }).id;
  projectId = makeProject({ owner: ownerId }).id;
});
afterEach(() => exec('DELETE FROM projects WHERE id = ?', projectId));

test('the planning stage is found by id or title, across the builtin shapes', () => {
  assert.equal(planStageIndex(FEATURE), 0);
  // Bugfix does its thinking in "Reproduce", which is the stage a late change invalidates.
  const bugfix = { ...FEATURE, stages: [stage('reproduce', 'Reproduce'), stage('fix', 'Fix')] };
  assert.equal(planStageIndex(bugfix), 0);
  // Quickfix has no thinking stage at all, so there is nothing to replan.
  const quickfix = { ...FEATURE, stages: [stage('implement', 'Implement'), stage('sync', 'Sync')] };
  assert.equal(planStageIndex(quickfix), -1);
});

test('while still planning, there is nothing to redo and no question to ask', () => {
  const r = newRun('running', 0);
  const opts = interventionOptions(r.id);
  assert.equal(opts.can_replan, false, 'the plan stage has not run yet, so the points just join it');
  assert.deepEqual(opts.append_reruns, ['Implement', 'Test', 'Self-review']);
});

test('once past planning, each answer names the stages it would rerun', () => {
  const r = newRun('running', 1); // in Implement
  const opts = interventionOptions(r.id);
  assert.equal(opts.can_replan, true);
  assert.equal(opts.plan_stage, 'Plan');
  assert.equal(opts.current_stage, 'Implement');
  // Replan goes back to the plan and everything after it comes with it.
  assert.deepEqual(opts.replan_reruns, ['Plan', 'Implement', 'Test', 'Self-review']);
  // Append leaves what has run alone and only reaches what is still ahead.
  assert.deepEqual(opts.append_reruns, ['Test', 'Self-review']);
});

test('a workflow with no planning stage never offers to replan', () => {
  const quickfix = {
    ...FEATURE,
    name: 'Quickfix',
    stages: [stage('implement', 'Implement'), stage('sync', 'Sync')],
  };
  const r = newRun('running', 1, quickfix);
  assert.equal(interventionOptions(r.id).can_replan, false);
});

test('an amendment queues against the run in flight and is recorded as an update, leaving the spec untouched', () => {
  const r = newRun('running', 1);
  const res = addIntervention(r.taskId, 'also handle the offline case', 'replan', ownerId);
  assert.deepEqual(res, { queued: true, mode: 'replan' });

  // The spec describes the work, not run bookkeeping - it must not grow here.
  const task = one<any>('SELECT description FROM tasks WHERE id = ?', r.taskId)!;
  assert.equal(task.description, 'the original spec');

  // What was asked for lives as its own update instead: open, sourced to this
  // run, and attributed to whoever added it.
  const updates = many<any>('SELECT * FROM task_updates WHERE task_id = ?', r.taskId);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].body, 'also handle the offline case');
  assert.equal(updates[0].source, 'intervention');
  assert.equal(updates[0].run_id, r.id);
  assert.equal(updates[0].status, 'open');
  assert.equal(updates[0].created_by, ownerId);

  const queued = many<any>('SELECT * FROM run_interventions WHERE run_id = ?', r.id);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].status, 'pending');
  assert.equal(queued[0].mode, 'replan');
});

test('adding points to a task with no run in progress points at Quick change instead', () => {
  const r = newRun('done', 3);
  exec(`UPDATE runs SET status = 'done' WHERE id = ?`, r.id);
  assert.throws(() => addIntervention(r.taskId, 'one more thing', 'append', ownerId), /no run in progress/);
});

test('an empty amendment is refused rather than queued', () => {
  const r = newRun('running', 1);
  assert.throws(() => addIntervention(r.taskId, '   ', 'append', ownerId), /say what to add/);
});

test('resetStagesFrom clears a stage back to pending, including its start and finish times', () => {
  const r = newRun('running', 1);
  const stages = getStages(getRun(r.id)!);
  stages[1] = { ...stages[1], status: 'running', started_at: '2020-01-01T00:00:00.000Z' };
  stages[2] = {
    ...stages[2],
    status: 'done',
    started_at: '2020-01-01T00:00:00.000Z',
    finished_at: '2020-01-01T00:01:00.000Z',
  };
  saveStages(r.id, stages);

  resetStagesFrom(r.id, 1);

  const after = getStages(getRun(r.id)!);
  assert.equal(after[0].status, 'pending', 'a stage before "from" is left alone');
  assert.equal(after[1].status, 'pending');
  assert.equal(after[1].started_at, null);
  assert.equal(after[2].status, 'pending');
  assert.equal(after[2].started_at, null);
  assert.equal(after[2].finished_at, null);
});

// The stage prompt: what replaced "Added after this run started".

test('the task heading names the spec version, and the updates section lists only what is still open', () => {
  const r = newRun('running', 1);
  spec.record(r.taskId, { description: 'the original spec, revised' }, { source: 'edit', userId: ownerId });
  spec.record(r.taskId, { description: 'the original spec, revised again' }, { source: 'edit', userId: ownerId });
  const stillOpen = taskUpdates.addUpdate(r.taskId, 'also handle the offline case', 'intervention', {
    runId: r.id,
    userId: ownerId,
  });
  const alreadyFolded = taskUpdates.addUpdate(r.taskId, 'use the existing retry helper', 'manual', { userId: ownerId });
  taskUpdates.foldUpdate(r.taskId, alreadyFolded.id);

  const [taskSection] = contextBlocksForTest(r.id);
  assert.match(taskSection, /## Task #\d+: Do the thing {2}\(spec v3\)/);
  assert.match(taskSection, /### Updates not yet in the spec/);
  assert.match(taskSection, new RegExp(`- \\(\\d{4}-\\d{2}-\\d{2}, O\\) ${stillOpen.body}`));
  // Folded already means it is in the spec above; repeating it would say the same thing twice.
  assert.doesNotMatch(taskSection, /use the existing retry helper/);
  assert.match(taskSection, /The spec above predates them\./);
});

test('the updates section is omitted entirely when nothing is open', () => {
  const r = newRun('running', 1);
  const [taskSection] = contextBlocksForTest(r.id);
  assert.doesNotMatch(taskSection, /Updates not yet in the spec/);
  // The retired "Added after this run started" wording must not resurface either.
  assert.doesNotMatch(taskSection, /Added after this run started/);
});
