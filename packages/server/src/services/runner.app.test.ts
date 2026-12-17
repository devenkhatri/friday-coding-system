import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { one, many, run as dbRun, update } from '../db.js';
import type { ClaudeResult } from './claude.js';
import type { WorkflowDef } from '../workflow-schema.js';
import * as runner from './runner.js';
import {
  makeProject as newProject,
  makeRepo as newRepo,
  makeTask as newTask,
  makeWorkflow as makeWorkflowRow,
  mockClaude,
} from '../test/fixtures.js';

// A stage that needs the product running: Friday starts it before the agent,
// hands the agent and the check command where it is, and stops it however the
// stage ends.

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
  workingDiffVsBase: async () => ({ diff: '', untracked: [] }),
}));

const stop = vi.fn(async () => {});
const start = vi.fn();
vi.mock('./appUnderTest.js', () => ({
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

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

// What the discovery agent answers when it works the recipe out itself.
const DISCOVERED = {
  kind: 'web',
  start: 'npm run dev',
  ready: '/api/health',
  env: { FRIDAY_PORT: '{port}' },
  login: { user: 'admin@example.com', password: 'pw' },
  why: 'the dev script reads FRIDAY_PORT',
};
const discoveryReplies = (answer: unknown) => () => ({
  pid: 21,
  outFile: 'x',
  cancel: vi.fn(),
  promise: Promise.resolve({
    ok: true,
    sessionId: 'discovery-sess',
    costUsd: 0.05,
    resultText: `Read the manifest.
FRIDAY_VERIFICATION ${JSON.stringify(answer)}`,
  } as ClaudeResult),
});

const RECIPE = {
  kind: 'web',
  start: 'npm start',
  build: null,
  ready: '/api/health',
  env: { FRIDAY_PORT: '{port}' },
  login: { user: 'jwal@friday.com', password: 'pw' },
  timeoutSec: 120,
};

// Each call gets its own project folder, so nothing one test writes for a
// project (memory, notes) leaks into another's.
const makeProject = (verification: unknown): number =>
  newProject({ dir: `proj-${crypto.randomUUID()}`, verification }).id;
const savedRecipe = (projectId: number): any =>
  JSON.parse(one<any>('SELECT verification FROM projects WHERE id = ?', projectId)!.verification);
const makeRepo = (projectId: number): number => newRepo(projectId, { name: 'repo', path: '/tmp/repo' }).id;
const makeTask = (projectId: number): number => newTask(projectId, { title: 'Add the dropdown' }).id;

function makeWorkflow(projectId: number, check?: Record<string, unknown>): number {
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
        ...(check ? { check: { rounds: 1, onExhausted: 'fail', ...check } } : {}),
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

const workerDone = (summary: string) => () => {
  const run = one<any>('SELECT worktree FROM runs ORDER BY id DESC LIMIT 1');
  if (run) fs.mkdirSync(run.worktree, { recursive: true });
  return {
    pid: 11,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({
      ok: true,
      sessionId: 'sess',
      costUsd: 0.1,
      resultText: `${summary}\nFRIDAY_STAGE_RESULT {"status":"done","summary":"${summary}"}`,
    } as ClaudeResult),
  };
};
const parked = () => ({ pid: 33, outFile: 'x', cancel: vi.fn(), promise: deferred<ClaudeResult>().promise });

const stagesOf = (runId: number) => JSON.parse(one<any>('SELECT stages FROM runs WHERE id = ?', runId)!.stages);
const settled = (runId: number) =>
  vi.waitFor(
    () => {
      const s = stagesOf(runId)[0];
      assert.ok(['done', 'failed', 'waiting'].includes(s.status), `the stage has settled (still "${s.status}")`);
    },
    { timeout: 20_000 },
  );

beforeEach(() => {
  runClaude.mockReset();
  start.mockReset();
  stop.mockClear();
  start.mockImplementation(async () => ({
    kind: 'web',
    url: 'http://127.0.0.1:4999',
    port: 4999,
    scratch: '/tmp/scratch',
    pid: 77,
    env: { FRIDAY_APP_KIND: 'web', FRIDAY_APP_URL: 'http://127.0.0.1:4999' },
    output: () => '',
    stop,
  }));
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

test('the product is started from the recipe, handed to the agent and the check command, and stopped when the stage ends', async () => {
  const projectId = makeProject(RECIPE);
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, {
    command:
      "node -e \"process.exit(process.env.FRIDAY_APP_URL === 'http://127.0.0.1:4999' && process.env.FRIDAY_APP_USER === 'jwal@friday.com' && /run-[0-9]+$/.test(process.env.FRIDAY_LIVE_DIR || '') ? 0 : 1)\"",
  });

  runClaude.mockImplementationOnce(workerDone('Recorded the flow.')).mockImplementation(parked);
  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);
  const run = one<any>('SELECT * FROM runs WHERE id = ?', started.id)!;

  const agent = runClaude.mock.calls[0][0];
  const pathKey = Object.keys(agent.env).find(k => k.toUpperCase() === 'PATH')!;
  assert.deepEqual(
    {
      startedWith: { recipe: start.mock.calls[0][0], worktree: start.mock.calls[0][1].worktree },
      agentUrl: agent.env.FRIDAY_APP_URL,
      agentLogin: [agent.env.FRIDAY_APP_USER, agent.env.FRIDAY_APP_PASSWORD],
      // The shim directory leads the PATH, and holds the friday-e2e launcher.
      shimOnPath: fs.existsSync(path.join(String(agent.env[pathKey]).split(path.delimiter)[0], 'friday-e2e.cmd')),
      stage: stagesOf(started.id)[0].status,
      rounds: stagesOf(started.id)[0].rounds.map((r: any) => `${r.kind}:${r.verdict}`),
      stoppedOnce: stop.mock.calls.length,
      notes: runner
        .readRunEvents(started.id)
        .filter(e => e.type === 'note')
        .map(e => String(e.text))
        .filter(t => /product/i.test(t)).length,
    },
    {
      startedWith: { recipe: RECIPE, worktree: run.worktree },
      agentUrl: 'http://127.0.0.1:4999',
      agentLogin: ['jwal@friday.com', 'pw'],
      shimOnPath: true,
      stage: 'done',
      rounds: ['command:pass'], // the check command saw FRIDAY_APP_URL too
      stoppedOnce: 1,
      notes: 2, // starting, then up at
    },
  );
}, 30_000);

// The builtin Feature workflow carries this stage for every project. A project
// nobody has told anything is not asked: Friday works out how to start the
// product itself, and the instance discovery proved is the stage's own.
test('without a saved recipe discovery works out how to start the product, and the stage never asks', async () => {
  const projectId = makeProject(null);
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId);

  runClaude
    .mockImplementationOnce(discoveryReplies(DISCOVERED))
    .mockImplementationOnce(workerDone('Recorded the flow.'))
    .mockImplementation(parked);
  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(stagesOf(started.id)[0].status, 'done'), { timeout: 20_000 });

  const agent = runClaude.mock.calls[1][0];
  assert.deepEqual(
    {
      questions: many<any>('SELECT id FROM questions WHERE run_id = ?', started.id).length,
      // One start only: discovery's test start is adopted, not repeated.
      productsStarted: start.mock.calls.length,
      startedWith: start.mock.calls[0][0].start,
      agentUrl: agent.env.FRIDAY_APP_URL,
      agentLogin: [agent.env.FRIDAY_APP_USER, agent.env.FRIDAY_APP_PASSWORD],
      saved: savedRecipe(projectId).start,
      stoppedOnce: stop.mock.calls.length,
      discoveryNoted: runner
        .readRunEvents(started.id)
        .some(e => e.type === 'note' && /Working out how to start this product/.test(String(e.text))),
    },
    {
      questions: 0,
      productsStarted: 1,
      startedWith: 'npm run dev',
      agentUrl: 'http://127.0.0.1:4999',
      agentLogin: ['admin@example.com', 'pw'],
      saved: 'npm run dev',
      stoppedOnce: 1,
      discoveryNoted: true,
    },
  );

  // A second task for the same project starts straight from what was saved.
  const taskId2 = newTask(projectId, { title: 'A second task' }).id;
  runClaude.mockReset();
  runClaude.mockImplementationOnce(workerDone('Recorded the flow again.')).mockImplementation(parked);
  const started2 = runner.startTask(taskId2, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(stagesOf(started2.id)[0].status, 'done'), { timeout: 20_000 });
  assert.deepEqual(
    {
      questions: many<any>('SELECT id FROM questions WHERE run_id = ?', started2.id).length,
      starts: start.mock.calls.length,
    },
    { questions: 0, starts: 2 },
  );
}, 30_000);

test('a project with nothing to start is saved as "other" and the stage runs with nothing started', async () => {
  const projectId = makeProject(null);
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId);
  start.mockImplementation(async () => ({
    kind: 'other',
    url: '',
    port: 0,
    scratch: '',
    pid: null,
    env: { FRIDAY_APP_KIND: 'other' },
    output: () => '',
    stop,
  }));

  runClaude
    .mockImplementationOnce(discoveryReplies({ kind: 'other', why: 'a library' }))
    .mockImplementationOnce(workerDone('Checked it by calling the API.'))
    .mockImplementation(parked);
  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(stagesOf(started.id)[0].status, 'done'), { timeout: 20_000 });

  assert.deepEqual(
    {
      recipe: start.mock.calls.at(-1)?.[0].kind,
      agentKind: runClaude.mock.calls[1][0].env.FRIDAY_APP_KIND,
      agentUrl: runClaude.mock.calls[1][0].env.FRIDAY_APP_URL,
      questions: many<any>('SELECT id FROM questions WHERE run_id = ?', started.id).length,
      saved: savedRecipe(projectId).kind,
    },
    { recipe: 'other', agentKind: 'other', agentUrl: undefined, questions: 0, saved: 'other' },
  );
}, 30_000);

test('a saved recipe that fails to start is discovered again once, with what it printed', async () => {
  const projectId = makeProject(RECIPE);
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId);
  const { AppStartError } = await import('./appUnderTest.js');
  const good = start.getMockImplementation()!;
  start.mockImplementationOnce(async () => {
    throw new AppStartError('the start command exited (1)', 'Error: cannot find module ./server');
  });
  start.mockImplementation(good);

  runClaude
    .mockImplementationOnce(discoveryReplies(DISCOVERED))
    .mockImplementationOnce(workerDone('Recorded the flow.'))
    .mockImplementation(parked);
  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(stagesOf(started.id)[0].status, 'done'), { timeout: 20_000 });

  assert.deepEqual(
    {
      starts: start.mock.calls.map(c => c[0].start),
      discoveryAgents: runClaude.mock.calls.filter(c => c[0].maxTurns === 40).length,
      sawOutput: /cannot find module \.\/server/.test(runClaude.mock.calls[0][0].prompt),
      noted: runner
        .readRunEvents(started.id)
        .some(e => e.type === 'note' && /no longer works.*working it out again/.test(String(e.text))),
      questions: many<any>('SELECT id FROM questions WHERE run_id = ?', started.id).length,
      saved: savedRecipe(projectId).start,
    },
    {
      starts: ['npm start', 'npm run dev'],
      discoveryAgents: 1,
      sawOutput: true,
      noted: true,
      questions: 0,
      saved: 'npm run dev',
    },
  );
}, 30_000);

test('when rediscovery fails too the stage parks on a failure question, and "Tell Friday what changed" clears the recipe and carries the words', async () => {
  const projectId = makeProject(RECIPE);
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId);
  const { AppStartError } = await import('./appUnderTest.js');
  const good = start.getMockImplementation()!;
  // The saved recipe, then all three rounds of rediscovery, fail to start.
  start.mockImplementation(async () => {
    throw new AppStartError('the start command exited (1)', 'docker: not found');
  });

  runClaude
    .mockImplementationOnce(discoveryReplies(DISCOVERED))
    .mockImplementationOnce(discoveryReplies(DISCOVERED))
    .mockImplementationOnce(discoveryReplies(DISCOVERED))
    .mockImplementation(parked);
  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const q = one<any>(`SELECT * FROM questions WHERE run_id = ? AND kind = 'failure'`, started.id)!;
  assert.deepEqual(
    {
      stage: stagesOf(started.id)[0].status,
      options: JSON.parse(q.options),
      mentionsOutput: /docker: not found/.test(q.question),
      starts: start.mock.calls.length,
    },
    {
      stage: 'failed',
      options: ['Retry stage', 'Tell Friday what changed', 'Abort run'],
      mentionsOutput: true,
      starts: 4,
    },
  );

  const startsBefore = start.mock.calls.length;
  start.mockImplementation(good);
  runClaude.mockReset();
  runClaude
    .mockImplementationOnce(discoveryReplies(DISCOVERED))
    .mockImplementationOnce(workerDone('Recorded the flow.'))
    .mockImplementation(parked);
  runner.answerQuestion(q.id, 'Tell Friday what changed\nNote: the app now needs docker compose up first', 1);
  await vi.waitFor(() => assert.equal(stagesOf(started.id)[0].status, 'done'), { timeout: 20_000 });

  assert.deepEqual(
    {
      // The saved recipe was cleared, so only the discovered one was started.
      newStarts: start.mock.calls.slice(startsBefore).map(c => c[0].start),
      hintGiven: /docker compose up first/.test(runClaude.mock.calls[0][0].prompt),
      hintKept: stagesOf(started.id)[0].discovery_hint,
      saved: savedRecipe(projectId).start,
    },
    { newStarts: ['npm run dev'], hintGiven: true, hintKept: undefined, saved: 'npm run dev' },
  );
}, 30_000);

test('a stage that ends done reporting a login saves it, keeps it out of the result, and the next run gets it', async () => {
  const projectId = makeProject({ ...RECIPE, login: null });
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId);

  runClaude
    .mockImplementationOnce(() => {
      const h = workerDone('Signed up and recorded the flow.')();
      h.promise = Promise.resolve({
        ok: true,
        sessionId: 'sess',
        costUsd: 0.1,
        resultText:
          'Signed up.\nFRIDAY_STAGE_RESULT {"status":"done","summary":"Signed up and recorded the flow.","login":{"user":"me@x.io","password":"hunter2-secret"}}',
      } as ClaudeResult);
      return h;
    })
    .mockImplementation(parked);
  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(stagesOf(started.id)[0].status, 'done'), { timeout: 20_000 });

  const stored = JSON.stringify([
    one<any>('SELECT stages FROM runs WHERE id = ?', started.id),
    runner.readRunEvents(started.id),
    many<any>('SELECT body FROM comments'),
  ]);
  assert.deepEqual(
    { login: savedRecipe(projectId).login, leaked: stored.includes('hunter2-secret') },
    { login: { user: 'me@x.io', password: 'hunter2-secret' }, leaked: false },
  );

  const taskId2 = newTask(projectId, { title: 'A second task' }).id;
  runClaude.mockReset();
  runClaude.mockImplementationOnce(workerDone('Recorded again.')).mockImplementation(parked);
  const started2 = runner.startTask(taskId2, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(stagesOf(started2.id)[0].status, 'done'), { timeout: 20_000 });
  const env = runClaude.mock.calls[0][0].env;
  assert.deepEqual([env.FRIDAY_APP_USER, env.FRIDAY_APP_PASSWORD], ['me@x.io', 'hunter2-secret']);
}, 30_000);

test('a product that will not start fails the stage with its output as evidence, before any worker runs', async () => {
  const projectId = makeProject(RECIPE);
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId);
  const { AppStartError } = await import('./appUnderTest.js');
  start.mockImplementation(async () => {
    throw new AppStartError('the build command failed (exit 2): npm run build', 'src/x.ts(3,1): error TS2322');
  });
  // The saved recipe fails, then so does every round of rediscovery.
  runClaude.mockImplementation(discoveryReplies(DISCOVERED));

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const q = one<any>('SELECT * FROM questions WHERE run_id = ?', started.id)!;
  const evidence = many<any>(
    `SELECT title FROM attachments WHERE owner_kind = 'task' AND owner_id = ? AND kind = 'evidence'`,
    taskId,
  );
  assert.deepEqual(
    {
      stage: stagesOf(started.id)[0].status,
      kind: q.kind,
      question: /could not be started/.test(q.question) && /error TS2322/.test(q.question),
      evidence: [...new Set(evidence.map(e => e.title))],
      workersStarted: runClaude.mock.calls.filter(c => c[0].maxTurns === 100).length,
    },
    { stage: 'failed', kind: 'failure', question: true, evidence: ['Product start output'], workersStarted: 0 },
  );
  update('tasks', taskId, { status: 'ready' });
}, 30_000);

// A check round after a rejection must look at the product built from the
// fix, not the one started before the worker touched anything.
test('a later round checks the product restarted from the fix, on the same address', async () => {
  const projectId = makeProject(RECIPE);
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, {
    command: "node -e \"process.exit(require('fs').existsSync('fixed') ? 0 : 1)\"",
    rounds: 2,
  });

  runClaude
    .mockImplementationOnce(workerDone('Recorded the flow.'))
    .mockImplementationOnce(() => {
      const run = one<any>('SELECT worktree FROM runs ORDER BY id DESC LIMIT 1')!;
      fs.writeFileSync(path.join(run.worktree, 'fixed'), '1');
      return workerDone('Fixed it.')();
    })
    .mockImplementation(parked);
  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  assert.deepEqual(
    {
      starts: start.mock.calls.length,
      restartPort: start.mock.calls[1]?.[1]?.port,
      stops: stop.mock.calls.length,
      rounds: stagesOf(started.id)[0].rounds.map((r: any) => `${r.kind}:${r.verdict}`),
      status: stagesOf(started.id)[0].status,
      restartNote: runner
        .readRunEvents(started.id)
        .some(e => e.type === 'note' && /Restarting the product with the worker's changes/.test(String(e.text))),
    },
    {
      starts: 2,
      restartPort: 4999,
      stops: 2, // once for the restart, once when the stage ended
      rounds: ['command:fail', 'command:pass'],
      status: 'done',
      restartNote: true,
    },
  );
}, 30_000);

test("a product that no longer starts from the fix is that round's finding, and the worker is told", async () => {
  const projectId = makeProject(RECIPE);
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, { command: 'node -e "process.exit(1)"', rounds: 3 });
  const { AppStartError } = await import('./appUnderTest.js');
  start
    .mockImplementationOnce(async () => ({
      kind: 'web',
      url: 'http://127.0.0.1:4999',
      port: 4999,
      scratch: '/tmp/scratch',
      pid: 77,
      env: { FRIDAY_APP_KIND: 'web', FRIDAY_APP_URL: 'http://127.0.0.1:4999' },
      output: () => '',
      stop,
    }))
    .mockImplementationOnce(async () => {
      throw new AppStartError('the build command failed (exit 2): npm run build', 'src/a.ts(3,1): error TS2322');
    });

  runClaude
    .mockImplementationOnce(workerDone('Recorded the flow.'))
    .mockImplementationOnce(workerDone('Tried a fix.'))
    .mockImplementationOnce(workerDone('Tried again.'))
    .mockImplementation(parked);
  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const third = runClaude.mock.calls[2][0];
  assert.deepEqual(
    {
      rounds: stagesOf(started.id)[0].rounds.map((r: any) => `${r.kind}:${r.verdict}`),
      told: /could not be started from your changes/.test(third.prompt) && /error TS2322/.test(third.prompt),
      sameSession: third.resume,
    },
    {
      // The first check, the failed restart, then the default mock brings the product back and the check fails again.
      rounds: ['command:fail', 'command:fail', 'command:fail'],
      told: true,
      sameSession: 'sess',
    },
  );
}, 30_000);
