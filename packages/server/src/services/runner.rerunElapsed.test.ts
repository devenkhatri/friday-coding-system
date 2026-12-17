import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { insert, one, run as dbRun } from '../db.js';
import { tasksRouter } from '../routes/tasks.js';
import { makeOwner, makeProject, makeRepo, makeTask, makeWorkflow, mockClaude, withApp } from '../test/fixtures.js';
import type { WorkflowDef } from '../workflow-schema.js';
import type { ClaudeResult } from './claude.js';
import * as runner from './runner.js';

// Task #87: rerunning a task must restart the clock the board counts from.
//
// This walks the whole path a person walks: start a run, leave it for hours, come
// back and rerun it, then read the board payload the "Running · Xh Ym" badge is
// rendered from. No agent and no git: the two boundaries the runner crosses are
// mocked so the test exercises the state machine and the board query, not Claude.

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

vi.mock('./gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: async () => 'created',
  branchExists: async () => true,
}));

// Verbatim from packages/web/src/pages/Board.tsx, so the assertion below is the
// literal string the RunStrip badge puts on screen rather than a paraphrase of it.
const minutesSince = (iso: string, now: number): number => Math.max(0, (now - new Date(iso).getTime()) / 60000);

function elapsedLabel(iso: string, now: number): string {
  const m = Math.floor(minutesSince(iso, now));
  if (m < 1) return '<1m';
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

// ---------- fixtures ----------

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

// Created four hours ago, the way a ticket that has been sitting on the board is.
function newTask(projectId: number, ownerId: number, createdAt: string): number {
  return makeTask(projectId, {
    title: 'Fix the thing',
    createdBy: ownerId,
    createdAt,
    dueDate: null,
    parentId: null,
    assigneeId: null,
  }).id;
}

const bugfixWorkflowDef: WorkflowDef = {
  name: 'Bugfix',
  description: '',
  finalize: { commit: true, pr: 'auto' },
  reflection: false,
  stages: [
    {
      id: 'reproduce',
      title: 'Reproduce',
      model: 'sonnet',
      permissionMode: 'default',
      allowedTools: ['Read'],
      gate: 'auto',
      retry: 0,
      maxTurns: 50,
      timeoutMin: 30,
      prompt: 'reproduce it',
    },
  ],
};

beforeEach(() => {
  runClaude.mockReset();
  for (const t of [
    'incidents',
    'lessons',
    'questions',
    'runs',
    'task_repos',
    'tasks',
    'comments',
    'task_activity',
    'followups',
    'repos',
    'workflows',
    'projects',
    'users',
  ]) {
    dbRun(`DELETE FROM ${t}`);
  }
});

const FOUR_HOURS_MS = 4 * 60 * 60 * 1000;

test('rerunning a task shows the time since the rerun started, not since the task was created', async () => {
  const fourHoursAgo = new Date(Date.now() - FOUR_HOURS_MS).toISOString();
  const ownerId = makeOwner({ name: 'Test Owner' }).id;
  const projectId = makeProject({ owner: ownerId }).id;
  const repoId = makeRepo(projectId).id;
  const taskId = newTask(projectId, ownerId, fourHoursAgo);
  const workflowId = makeWorkflow(projectId, { definition: bugfixWorkflowDef }).id;

  // The agent parks: every stage this test starts stays in flight until the test
  // lets it go, which is what "a run that is under way" looks like to the runner.
  const firstAttempt = deferred<ClaudeResult>();
  runClaude.mockReturnValueOnce({ promise: firstAttempt.promise, cancel: vi.fn() });
  runClaude.mockReturnValue({ promise: deferred<ClaudeResult>().promise, cancel: vi.fn() });

  const started = runner.startTask(taskId, workflowId, repoId, ownerId);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1, 'the first run has started its agent'));

  // Four hours pass with the run under way, then it is stopped - the state the
  // "Rerun from here" button under the step's Details is offered in.
  dbRun('UPDATE runs SET started_at = ? WHERE id = ?', fourHoursAgo, started.id);
  runner.cancelRun(started.id);
  firstAttempt.resolve({ ok: false, error: 'canceled' });
  await vi.waitFor(() =>
    assert.equal(one<any>('SELECT status FROM runs WHERE id = ?', started.id)!.status, 'canceled'),
  );

  await withApp(ownerId, tasksRouter, async base => {
    // Before the rerun the badge is right: four hours of work is four hours old.
    const before = await (await fetch(`${base}/api/projects/${projectId}/board`)).json();
    assert.equal(before.activeRuns.length, 0, 'a stopped run is not on the run console');

    const rerunAt = Date.now();
    await runner.rerunFromStage(started.id, 0, ownerId);
    await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'the rerun has started its agent'));

    const board = await (await fetch(`${base}/api/projects/${projectId}/board`)).json();
    const strip = board.activeRuns.find((r: any) => r.task_id === taskId);
    assert.ok(strip, 'the rerun shows up as an active run on the board');
    assert.equal(strip.status, 'running');

    // This is the badge: `Running · ${elapsedLabel(run.started_at)}` in RunStrip.
    const label = elapsedLabel(strip.started_at, rerunAt + 1000);
    assert.equal(
      label,
      '<1m',
      `a rerun that has just started must read as "<1m", not "${label}" - the board is counting from the first run's start, not from the rerun`,
    );
  });
});

// The other way to rerun a task - "Try again" once a run has failed, "Run again"
// from the header menu once it's done - opens a fresh run row and so has always
// read right. Pinned here so the fix for the stage rerun above is measured
// against the behaviour that already works.
test('rerunning a whole task counts from the new run, not from the finished one', async () => {
  const fourHoursAgo = new Date(Date.now() - FOUR_HOURS_MS).toISOString();
  const ownerId = makeOwner({ name: 'Test Owner' }).id;
  const projectId = makeProject({ owner: ownerId }).id;
  const repoId = makeRepo(projectId).id;
  const taskId = newTask(projectId, ownerId, fourHoursAgo);
  const workflowId = makeWorkflow(projectId, { definition: bugfixWorkflowDef }).id;
  dbRun(`UPDATE tasks SET status = 'done', workflow_id = ? WHERE id = ?`, workflowId, taskId);
  insert('task_repos', { task_id: taskId, repo_id: repoId });
  insert('runs', {
    task_id: taskId,
    project_id: projectId,
    repo_id: repoId,
    workflow_id: workflowId,
    workflow_name: 'Bugfix',
    workflow_def: '{}',
    status: 'done',
    stage_index: 0,
    stages: '[]',
    branch: 'friday/1-fix-the-thing',
    worktree: '/tmp/wt',
    base_branch: 'main',
    pr_url: null,
    cost_usd: 0,
    error: null,
    started_by: ownerId,
    started_at: fourHoursAgo,
    finished_at: fourHoursAgo,
  });

  runClaude.mockReturnValue({ promise: deferred<ClaudeResult>().promise, cancel: vi.fn() });

  await withApp(ownerId, tasksRouter, async base => {
    const rerunAt = Date.now();
    const res = await fetch(`${base}/api/tasks/${taskId}/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(res.status, 200);
    await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1, 'the rerun has started its agent'));

    const board = await (await fetch(`${base}/api/projects/${projectId}/board`)).json();
    const strip = board.activeRuns.find((r: any) => r.task_id === taskId);
    assert.ok(strip, 'the rerun shows up as an active run on the board');
    assert.equal(elapsedLabel(strip.started_at, rerunAt + 1000), '<1m');
  });
});
