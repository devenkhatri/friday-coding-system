import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { one, run as dbRun } from '../db.js';
import { nowIso } from '../util.js';
import type { ClaudeResult } from './claude.js';
import type { WorkflowDef } from '../workflow-schema.js';
import { makeProject, makeRepo, makeTask, makeWorkflow, makeRun, makeUser, mockClaude } from '../test/fixtures.js';

// Task #110, reproduction. A task ran on a workflow that opts out of a pull
// request ("Verify Task Branch": it verifies a branch somebody else owns, so it
// must never touch that branch's PR), finished, and the human then asked for a
// quick change from the box at the bottom of the task - the kind that re-records
// the flows once it lands.
//
// Two things go wrong from there, and both are what the screenshot on the ticket
// shows:
//   1. the follow-up pushes and adopts the branch's existing pull request, even
//      though the workflow this task ran said `finalize.pr: 'skip'`;
//   2. the task reads "In Review" the moment the follow-up's run finalizes, while
//      the re-verify that same follow-up asked for is still running for minutes.
//
// Only the agent process, the product under test and the network side of git are
// stood in for; the runner, the follow-up machinery, finalize and re-verify are
// all real, and the flow through them is the one the box starts.

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
  claudeVersion: () => '1',
}));

const push = vi.fn(async () => {});
const createPr = vi.fn(async () => 'https://github.com/acme/api/pull/9999');
// The branch this task verified already has a pull request on GitHub - the one
// the follow-up in the screenshot "just gained a commit".
const EXISTING_PR = 'https://github.com/acme/api/pull/1553';
vi.mock('./gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async () => 'main',
  ensureWorktree: async () => 'existing',
  branchExists: async () => true,
  removeWorktree: async () => {},
  git: async () => ({ stdout: '', stderr: '' }),
  commitAll: async () => true,
  aheadCount: async () => 1,
  hasRemote: async () => true,
  push: (...args: unknown[]) => push(...(args as [])),
  prUrlForBranch: async () => EXISTING_PR,
  createPr: (...args: unknown[]) => createPr(...(args as [])),
  prBody: async () => 'body',
  editPrBody: async () => {},
  diffVsBase: async () => ({ diff: '', stat: ' 1 file changed, 1 insertion(+)\n', ahead: 1 }),
  workingDiffVsBase: async () => ({ diff: '', untracked: [] }),
  conflictedFiles: async () => [],
  mergeInProgress: async () => false,
  concludeMerge: async () => {},
  abortMerge: async () => {},
  mergeBranch: async () => ({ ok: true, conflicts: [] }),
  refreshBaseBranch: async () => {},
}));

vi.mock('./githubIdentity.js', () => ({
  readIdentity: async () => ({ token: null, login: null, source: 'none' }),
  writeIdentity: async () => ({ token: null, login: null, source: 'none' }),
  authorFor: async () => null,
  unresolvedNote: () => null,
}));

// The product the flows are recorded against. Held on a gate so the test can
// look at the task while the re-verify is genuinely in flight, rather than
// racing a sleep.
const appStarted = vi.fn();
// `appReleased` latches, so releasing before the re-verify has reached `start` (it
// reads as running a beat earlier) still lets the app come up instead of parking it forever.
let appReleased = false;
let releaseApp: () => void = () => {
  appReleased = true;
};
vi.mock('./appUnderTest.js', async () => {
  const actual = await vi.importActual<typeof import('./appUnderTest.js')>('./appUnderTest.js');
  return { ...actual, start: (...args: unknown[]) => appStarted(...args) };
});

const runner = await import('./runner.js');
const reverify = await import('./reverify.js');

const RECIPE = {
  kind: 'web',
  start: 'npm start',
  build: null,
  ready: '/',
  env: {},
  login: null,
  timeoutSec: 30,
};

// A project workflow that never opens a pull request: the branch is somebody
// else's, this workflow only checks it out and verifies it.
function verifyTaskBranchDef(): WorkflowDef {
  return {
    name: 'Verify Task Branch',
    description: 'Check out a task branch and verify it in the browser.',
    stages: [
      {
        id: 'verify',
        title: 'Verify in browser',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: ['Read', 'Bash'],
        gate: 'auto',
        retry: 0,
        maxTurns: 40,
        timeoutMin: 20,
        prompt: 'verify it',
      },
    ],
    finalize: { commit: true, pr: 'skip' },
    reflection: false,
  };
}

// Every temporary directory this file makes, removed once the run that was
// using it has stopped.
const made: string[] = [];

// friday-e2e's stand-in: writes one flow's evidence directory and prints the
// same last line the real helper does.
function fakeE2E(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-fake-e2e-'));
  made.push(dir);
  const bin = path.join(dir, 'run.mjs');
  fs.writeFileSync(
    bin,
    `
    import fs from 'node:fs'; import path from 'node:path';
    const out = path.join(process.cwd(), 'e2e-evidence', 'ban-list');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, '01.png'), 'png');
    fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ flow: 'Ban list', target: { kind: 'web', url: process.env.FRIDAY_APP_URL },
      steps: [{ name: 'Sign up', screenshot: '01.png', at: 0, status: 'passed' }] }));
    console.log('[{"dir":"e2e-evidence/ban-list","manifest":"manifest.json"}]');
  `,
  );
  return bin;
}

const DONE = 'FRIDAY_STAGE_RESULT {"status":"done","summary":"Verified in the browser."}';

interface World {
  taskId: number;
  userId: number;
  worktree: string;
}

// The world the test is currently in, so afterEach can wait for its re-verify to
// stop before it deletes the worktree that re-verify is running in.
let world: World | null = null;

function buildWorld(): World {
  const projectId = makeProject({ verification: RECIPE }).id;
  const repo = makeRepo(projectId, { name: 'api', hasRemote: true });
  const def = verifyTaskBranchDef();
  const workflow = makeWorkflow(projectId, { name: def.name, definition: def });
  const taskId = makeTask(projectId, {
    title: 'Verify ban-list enforcement at signup end-to-end',
    status: 'review',
    workflowId: workflow.id,
  }).id;

  // The branch the finished run left behind, with the flow that run recorded
  // under e2e/friday/ - what re-verify replays. A real repository on a real
  // branch off main, because re-verify only replays the flows this branch
  // itself added (services/reverify.ts).
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-fu-'));
  made.push(worktree);
  const git = (args: string[]) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8' });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  git(['commit', '-q', '--allow-empty', '-m', 'main']);
  git(['checkout', '-q', '-b', 'friday/verify-ban-list']);
  fs.mkdirSync(path.join(worktree, 'e2e', 'friday'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'e2e', 'friday', 'ban-list.spec.mjs'), 'export default async () => {};');
  git(['add', '-A']);
  git(['commit', '-q', '-m', 'the flow that run recorded']);

  makeRun(taskId, projectId, repo.id, {
    workflowId: workflow.id,
    workflowName: def.name,
    workflowDef: def,
    status: 'done',
    branch: 'friday/verify-ban-list',
    worktree,
    baseBranch: 'main',
    finishedAt: nowIso(),
  });
  world = { taskId, userId: makeUser({ role: 'admin' }).id, worktree };
  return world;
}

const taskStatus = (taskId: number): string =>
  one<{ status: string }>('SELECT status FROM tasks WHERE id = ?', taskId)!.status;

beforeEach(() => {
  runClaude.mockReset();
  push.mockClear();
  createPr.mockClear();
  appStarted.mockReset();
  appReleased = false;
  releaseApp = () => {
    appReleased = true;
  };
  appStarted.mockImplementation(async () => {
    if (!appReleased)
      await new Promise<void>(r => {
        releaseApp = () => {
          appReleased = true;
          r();
        };
      });
    return {
      kind: 'web',
      url: 'http://127.0.0.1:4777',
      port: 4777,
      scratch: '/tmp/s',
      pid: 1,
      env: { FRIDAY_APP_KIND: 'web', FRIDAY_APP_URL: 'http://127.0.0.1:4777' },
      output: () => '',
      stop: async () => {},
    };
  });
  process.env.FRIDAY_E2E_BIN = fakeE2E();
  for (const t of [
    'attachments',
    'evidence_sets',
    'incidents',
    'lessons',
    'questions',
    'runs',
    'tasks',
    'comments',
    'task_activity',
    'task_updates',
    'followups',
    'repos',
    'workflows',
    'projects',
  ])
    dbRun(`DELETE FROM ${t}`);
  reverify.listen();
});

afterEach(async () => {
  reverify.stopListening();
  // Let the product the re-verify is waiting on come up, so the recording runs
  // to its end and nothing is still holding the worktree when it is removed.
  releaseApp();
  const id = world?.taskId;
  if (id != null)
    await vi.waitFor(() => assert.equal(reverify.status(id).running, false, 'the re-verify has finished'), {
      timeout: 20_000,
    });
  world = null;
  delete process.env.FRIDAY_E2E_BIN;
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  // The wait above may take up to 20s on a loaded machine; vitest's default hook timeout is 10s.
}, 30_000);

// The words the human typed into the box at the bottom of the task, verbatim
// from the screenshot on the ticket.
const QUICK_CHANGE =
  'I want to do verification. Does it need to be done in browser or in mobile? Please figure it out and do testing of this flow and give me evidence screenshots.';

// Press the button, and hold the revise session open. The agent is parked until
// `finishRevising` is called, so a test can look at the task while the session
// is genuinely mid-flight.
async function askForTheChange(w: World): Promise<{ finishRevising: () => void }> {
  let finishRevising = () => {};
  runClaude.mockImplementation(() => ({
    promise: new Promise<ClaudeResult>(resolve => {
      finishRevising = () => resolve({ ok: true, resultText: DONE, sessionId: 's1', costUsd: 0.1 });
    }),
    cancel: vi.fn(),
    pid: null,
  }));
  const res = await runner.requestFollowUp(w.taskId, w.userId, QUICK_CHANGE, { reverify: true });
  assert.equal(res.queued, false, 'the task is idle, so the revise session starts at once');
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1, 'the revise session started'));
  return { finishRevising: () => finishRevising() };
}

// Let the revise session report success and wait for the whole tail it triggers:
// finalize, the follow-up settling, and the re-verify it asked for starting.
async function untilReverifying(w: World): Promise<void> {
  await vi.waitFor(
    () => assert.equal(reverify.status(w.taskId).running, true, 'the re-verify the follow-up asked for is running'),
    { timeout: 20_000 },
  );
}

// Which half of the follow-up is the one that mis-reports: the revise session
// itself, or the re-verify after it? The revise session is fine - it registers a
// run, so the task says "running" and the page's header says "Friday is
// working". Pinned here so a fix aimed at the second half is not aimed at this
// one by mistake.
test('the revise session itself reports correctly: the task is running while the agent works', async () => {
  const w = buildWorld();
  const { finishRevising } = await askForTheChange(w);

  assert.equal(taskStatus(w.taskId), 'running');
  assert.ok(runner.getActiveRun(w.taskId), 'the page sees an active run, so the header reads as working');

  finishRevising();
  await untilReverifying(w);
}, 30_000);

test('a follow-up on a workflow that skips the pull request must not push to it or adopt it', async () => {
  const w = buildWorld();
  const { finishRevising } = await askForTheChange(w);
  finishRevising();
  await untilReverifying(w);

  const followupRun = one<{ id: number; pr_url: string | null }>(
    `SELECT id, pr_url FROM runs WHERE task_id = ? ORDER BY id DESC LIMIT 1`,
    w.taskId,
  )!;
  assert.deepEqual(
    {
      pushed: push.mock.calls.length,
      opened: createPr.mock.calls.length,
      recordedPr: followupRun.pr_url,
    },
    {
      // The task's own workflow said `finalize.pr: 'skip'`, so the branch stays
      // local: nothing is pushed, nothing is opened, and the pull request that
      // already exists on this branch is left alone.
      pushed: 0,
      opened: 0,
      recordedPr: null,
    },
  );
}, 30_000);

test('a task whose re-verify is still running does not read as ready for review', async () => {
  const w = buildWorld();
  const { finishRevising } = await askForTheChange(w);
  finishRevising();
  await untilReverifying(w);

  assert.notEqual(
    taskStatus(w.taskId),
    'review',
    'the re-verify the follow-up started is still running, so the task is not ready for anyone to review',
  );
  assert.notEqual(taskStatus(w.taskId), 'done');
}, 30_000);
