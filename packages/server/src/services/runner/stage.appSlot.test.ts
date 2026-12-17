import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { one, run as dbRun } from '../../db.js';
import type { ClaudeResult } from '../claude.js';
import type { WorkflowDef } from '../../workflow-schema.js';
import {
  makeProject as newProject,
  makeRepo as newRepo,
  makeTask as newTask,
  makeWorkflow as makeWorkflowRow,
  mockClaude,
} from '../../test/fixtures.js';
import { startTask } from './lifecycle.js';
import { readRunEvents } from './events.js';

// The app slot (appSlot.ts, docs/workflow-speed-plan.md, Phase 5) end to end:
// two runs of the same project, each with an `app: true` stage, driven
// through lifecycle.ts's startTask exactly as a person starting two tasks
// back to back would. The second run's appUnderTest.start() must not fire
// until the first run's app.stop() has actually resolved - releasing the
// slot as soon as stop() is merely requested would let the second run boot
// its product before the first one's port and process tree are actually free.

const runClaude = mockClaude();
vi.mock('../claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

vi.mock('../gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: async () => 'created',
  branchExists: async () => true,
  workingDiffVsBase: async () => ({ diff: '', untracked: [] }),
}));

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

const start = vi.fn();
vi.mock('../appUnderTest.js', () => ({
  start: (...args: unknown[]) => start(...args),
  AppStartError: class AppStartError extends Error {
    constructor(
      message: string,
      public output: string,
    ) {
      super(message);
    }
  },
}));

const RECIPE = {
  kind: 'web',
  start: 'npm start',
  build: null,
  ready: '/api/health',
  env: { FRIDAY_PORT: '{port}' },
  timeoutSec: 120,
};

const makeProject = (): number => newProject({ dir: 'x', verification: RECIPE }).id;
const makeRepo = (projectId: number, name: string): number => newRepo(projectId, { name, path: `/tmp/${name}` }).id;
const makeTask = (projectId: number, title: string): number => newTask(projectId, { title }).id;

// Mirrors the Feature-shaped fixture in ../runner.app.test.ts: a "verify"
// stage that needs the product, followed by a second stage whose worker is
// left parked - so the run never reaches finalize (real git push/PR), which
// nothing here mocks and this test has no interest in exercising.
function makeWorkflow(projectId: number): number {
  const def = {
    name: 'Feature',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      {
        id: 'verify',
        title: 'Verify in browser',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: ['Read', 'Edit', 'Bash'],
        gate: 'auto',
        retry: 0,
        maxTurns: 100,
        timeoutMin: 5,
        prompt: 'drive it',
        app: true,
      },
      {
        id: 'sync',
        title: 'Sync with main',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: [],
        gate: 'auto',
        retry: 0,
        maxTurns: 60,
        timeoutMin: 25,
        prompt: 'sync it',
      },
    ],
  };
  return makeWorkflowRow(projectId, { definition: def as unknown as WorkflowDef }).id;
}

const parked = () => ({ pid: 33, outFile: 'x', cancel: vi.fn(), promise: deferred<ClaudeResult>().promise });

const doneResult = (summary: string): ClaudeResult => ({
  ok: true,
  sessionId: 'sess',
  costUsd: 0.1,
  resultText: `${summary}\nFRIDAY_STAGE_RESULT {"status":"done","summary":"${summary}"}`,
});

const stagesOf = (runId: number) => JSON.parse(one<any>('SELECT stages FROM runs WHERE id = ?', runId)!.stages);

let starts: string[] = [];
let stops: Array<{ promise: Promise<void>; resolve: () => void }> = [];

beforeEach(() => {
  runClaude.mockReset();
  start.mockReset();
  starts = [];
  stops = [];
  start.mockImplementation(async (_settings: unknown, opts: { label: string; worktree: string }) => {
    const idx = starts.length;
    starts.push(opts.label);
    fs.mkdirSync(opts.worktree, { recursive: true });
    const stopD = deferred<void>();
    stops.push(stopD);
    return {
      kind: 'web',
      url: `http://127.0.0.1:${4990 + idx}`,
      port: 4990 + idx,
      scratch: '/tmp/scratch',
      pid: 77 + idx,
      env: { FRIDAY_APP_KIND: 'web', FRIDAY_APP_URL: `http://127.0.0.1:${4990 + idx}` },
      output: () => '',
      stop: vi.fn(async () => {
        await stopD.promise;
      }),
    };
  });
  for (const t of [
    'incidents',
    'lessons',
    'questions',
    'runs',
    'tasks',
    'comments',
    'task_activity',
    'followups',
    'repos',
    'workflows',
    'projects',
  ])
    dbRun(`DELETE FROM ${t}`);
});

test('the second run of the same project waits for the first to actually stop before starting its own app', async () => {
  const projectId = makeProject();
  const repoA = makeRepo(projectId, 'repo-a');
  const repoB = makeRepo(projectId, 'repo-b');
  const taskA = makeTask(projectId, 'Task A');
  const taskB = makeTask(projectId, 'Task B');
  const workflowId = makeWorkflow(projectId);

  const workerA = deferred<ClaudeResult>();
  runClaude
    .mockImplementationOnce(() => {
      const run = one<{ worktree: string }>('SELECT worktree FROM runs WHERE task_id = ?', taskA)!;
      fs.mkdirSync(run.worktree, { recursive: true });
      return { pid: 1, outFile: 'x', cancel: vi.fn(), promise: workerA.promise };
    })
    .mockImplementationOnce(parked) // A's "sync" stage - never resolves, so A's run never finalizes
    .mockImplementationOnce(() => {
      const run = one<{ worktree: string }>('SELECT worktree FROM runs WHERE task_id = ?', taskB)!;
      fs.mkdirSync(run.worktree, { recursive: true });
      return {
        pid: 2,
        outFile: 'x',
        cancel: vi.fn(),
        promise: Promise.resolve(doneResult('B recorded the flow.')),
      };
    })
    .mockImplementation(parked);

  const runA = startTask(taskA, workflowId, repoA, null);
  await vi.waitFor(() => assert.equal(starts.length, 1, "run A's app has started"), { timeout: 10_000 });

  const runB = startTask(taskB, workflowId, repoB, null);
  // Give run B's stage every chance to (wrongly) start its own app while A
  // still holds the slot; it must not.
  await new Promise(r => setTimeout(r, 60));
  assert.equal(starts.length, 1, "run B must not start its app while A still holds the project's slot");
  assert.ok(
    readRunEvents(runB.id).some(
      e => e.type === 'note' && /Waiting for run #\d+.*"Verify in browser".*release the product/.test(String(e.text)),
    ),
    'run B recorded a note naming the run and stage it is waiting behind',
  );

  // A's worker finishes, so A's stage settles and calls app.stop() - but that
  // stop() has not resolved yet, so the slot must still not be free.
  workerA.resolve(doneResult('A recorded the flow.'));
  await vi.waitFor(() => assert.equal(stops.length, 1, "run A's stop() was called"), { timeout: 10_000 });
  await new Promise(r => setTimeout(r, 60));
  assert.equal(starts.length, 1, "run B must still wait while A's app has not actually stopped yet");

  // Only once A's app has actually stopped may B start its own.
  stops[0].resolve();
  await vi.waitFor(() => assert.equal(starts.length, 2, "run B's app starts once A's has actually stopped"), {
    timeout: 10_000,
  });
  await vi.waitFor(() => assert.equal(stagesOf(runB.id)[0].status, 'done'), { timeout: 10_000 });

  assert.ok(
    readRunEvents(runB.id).some(e => e.type === 'note' && /product is free/i.test(String(e.text))),
    'run B recorded a note once it acquired the slot after waiting',
  );
  assert.equal(stagesOf(runA.id)[0].status, 'done');
}, 30_000);
