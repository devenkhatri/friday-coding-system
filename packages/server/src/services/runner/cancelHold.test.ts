import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { insert, one, run as dbRun } from '../../db.js';
import * as runner from '../runner.js';
import * as scheduler from '../scheduler.js';
import { tasksRouter } from '../../routes/tasks.js';
import {
  makeOwner,
  makeProject,
  makeWorkflow,
  defaultWorkflowDef,
  makeRepo,
  makeTask,
  cleanupProject,
  mockClaude,
  withApp,
} from '../../test/fixtures.js';

// Bug: on a project with auto-run on, cancelling a run handed the task straight
// back to the machine queue (abortRun set status 'ready', and scheduler.kick's
// WHERE clause is status='ready' AND hold_run=0) - a human cancel was futile,
// the task restarted immediately. runner/lifecycle.ts's abortRun now takes an
// { hold } option, true only from the two human-initiated entry points
// (cancelRun, stopAllProjectRuns), which also sets hold_run so the scheduler
// leaves the task alone until a human says otherwise. These tests drive that
// fix the way scheduler.test.ts already drives kick(): mock ./claude.js so a
// started run just sits there, and assert on the rows kick() itself reads.

const runClaude = mockClaude();
vi.mock('../claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args), killTree: () => {} }));

// Unlike scheduler.test.ts (which only ever counts run rows, never their
// status), a couple of tests below assert a run is still 'running' after the
// route handler returns - so gitops must be mocked out too, the way
// runner.test.ts does it, rather than let a real ensureWorktree race against
// the assertion and fail the run out from under it before the never-resolving
// runClaude mock is ever reached.
vi.mock('../gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: async () => 'created',
  branchExists: async () => true,
}));

// Same reasoning as scheduler.test.ts's neverResolves: the mocked promise never
// settles, so a started run just sits 'running' - exactly what a real detached
// agent turn looks like from the scheduler's point of view, and what a human
// cancels.
function neverResolves(): void {
  runClaude.mockReturnValue({ promise: new Promise(() => {}), cancel: vi.fn() });
}

function newProject(autoRun = true): number {
  const id = makeProject({ owner: makeOwner().id, maxConcurrent: 2 }).id;
  if (autoRun) dbRun('UPDATE projects SET auto_run = 1 WHERE id = ?', id);
  return id;
}

function newWorkflow(projectId: number): number {
  return makeWorkflow(projectId, { definition: defaultWorkflowDef('Feature') }).id;
}

// better-sqlite3 rows come back with a null prototype, so assert/strict's
// deepEqual (deepStrictEqual) would fail even a value-identical comparison
// against a plain object literal - spread into a fresh plain object first.
function taskRow(taskId: number): { status: string; hold_run: number } {
  return { ...one<{ status: string; hold_run: number }>('SELECT status, hold_run FROM tasks WHERE id = ?', taskId)! };
}

function runCount(taskId: number): number {
  return one<{ c: number }>('SELECT COUNT(*) c FROM runs WHERE task_id = ?', taskId)!.c;
}

test('cancelling a run holds the task, so the scheduler does not restart it', () => {
  neverResolves();
  const project = newProject();
  const wf = newWorkflow(project);
  const repo = makeRepo(project).id;
  try {
    const task = makeTask(project, { workflowId: wf }).id;
    const started = runner.startTask(task, wf, repo, 7); // a human pressed Start
    assert.equal(runCount(task), 1);

    runner.cancelRun(started.id);
    assert.deepEqual(taskRow(task), { status: 'ready', hold_run: 1 }, 'a canceled run holds its task');

    // Every trigger that would otherwise resurrect it: a direct kick, plus the
    // same kick a freed concurrency slot fires (bus.emit('slots', ...) inside
    // abortRun already ran synchronously above).
    scheduler.kick(project);
    scheduler.kick(project);
    assert.equal(runCount(task), 1, 'the machine queue must leave a held task alone');
  } finally {
    cleanupProject(project);
  }
});

test('an internal abort (not a human cancel) does not hold the task', () => {
  neverResolves();
  const project = newProject();
  const wf = newWorkflow(project);
  const repo = makeRepo(project).id;
  try {
    const task = makeTask(project, { workflowId: wf }).id;
    const started = runner.startTask(task, wf, repo, null);

    // Stands in for the several non-cancel callers in answers.ts (budget guard,
    // a rejected gate, a failed check, a declined retry) - all reach abortRun
    // with no hold option, which must default to false.
    runner.abortRun(started.id, 'aborted at the budget guard');
    assert.deepEqual(taskRow(task), { status: 'ready', hold_run: 0 }, 'a non-cancel abort must not hold the task');

    scheduler.kick(project);
    assert.equal(runCount(task), 2, 'an unheld task is exactly what the machine queue is for');
  } finally {
    cleanupProject(project);
  }
});

test('stopAllProjectRuns holds every task it stops', () => {
  neverResolves();
  const project = newProject();
  const wf = newWorkflow(project);
  const repo = makeRepo(project).id;
  try {
    const taskA = makeTask(project, { workflowId: wf }).id;
    const taskB = makeTask(project, { workflowId: wf }).id;
    const startedA = runner.startTask(taskA, wf, repo, 1);
    const startedB = runner.startTask(taskB, wf, repo, 1);

    const stopped = runner.stopAllProjectRuns(project);
    assert.equal(stopped, 2);
    assert.deepEqual(taskRow(taskA), { status: 'ready', hold_run: 1 });
    assert.deepEqual(taskRow(taskB), { status: 'ready', hold_run: 1 });
    assert.equal(one<{ status: string }>('SELECT status FROM runs WHERE id = ?', startedA.id)!.status, 'canceled');
    assert.equal(one<{ status: string }>('SELECT status FROM runs WHERE id = ?', startedB.id)!.status, 'canceled');

    scheduler.kick(project);
    assert.equal(runCount(taskA), 1, 'stop-all holds, so the queue must not restart either task');
    assert.equal(runCount(taskB), 1);
  } finally {
    cleanupProject(project);
  }
});

test('starting a held task by hand clears the hold', async () => {
  neverResolves();
  const project = newProject();
  const wf = newWorkflow(project);
  const repo = makeRepo(project).id;
  const owner = makeOwner();
  try {
    const task = makeTask(project, { workflowId: wf, holdRun: true }).id;
    insert('task_repos', { task_id: task, repo_id: repo });
    assert.equal(taskRow(task).hold_run, 1);

    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${task}/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 200);
    });

    assert.deepEqual(taskRow(task), { status: 'running', hold_run: 0 }, 'an explicit Start always clears the hold');
    assert.equal(runCount(task), 1);
  } finally {
    cleanupProject(project);
  }
});

test("patching a held task's status to ready by hand clears the hold", async () => {
  const project = newProject();
  const wf = newWorkflow(project);
  const owner = makeOwner();
  try {
    // Simulates a task left on hold by a prior cancel and since dragged to
    // Backlog - the drag back to Ready is the human's own override of the hold.
    const task = makeTask(project, { workflowId: wf, status: 'backlog', holdRun: true }).id;
    assert.equal(taskRow(task).hold_run, 1);

    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${task}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'ready' }),
      });
      assert.equal(res.status, 200);
    });

    assert.deepEqual(taskRow(task), { status: 'ready', hold_run: 0 }, 'a manual drag to Ready must clear the hold');
  } finally {
    cleanupProject(project);
  }
});
