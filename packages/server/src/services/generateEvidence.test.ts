import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { one, many, run as dbRun } from '../db.js';
import { nowIso, HttpError } from '../util.js';
import type { ClaudeResult } from './claude.js';
import { makeProject, makeRepo, makeRun, makeTask, mockClaude } from '../test/fixtures.js';

// "Generate evidence" on a finished task: one press, one new evidence set, and
// the task still reads as done afterwards. The branch decides which of the two
// mechanisms runs - the flows it added itself are re-recorded with no agent,
// and a branch that added none gets an agent that writes the first one.

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
  claudeVersion: () => '1',
}));

const commitAll = vi.fn(async () => true);
vi.mock('./gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: async () => 'existing',
  branchExists: async () => true,
  workingDiffVsBase: async () => ({ diff: '', untracked: [] }),
  commitAll: (...args: unknown[]) => commitAll(...(args as [])),
  aheadCount: async () => 1,
  hasRemote: async () => false,
  diffVsBase: async () => ({ diff: '', stat: ' 1 file changed\n', ahead: 1 }),
  conflictedFiles: async () => [],
  mergeInProgress: async () => false,
  concludeMerge: async () => {},
  abortMerge: async () => {},
  fetchOrigin: async () => {},
  refExists: async () => true,
  behindCount: async () => 0,
  mergeBranch: async () => ({ ok: true, conflicts: [] as string[] }),
}));

vi.mock('./githubIdentity.js', () => ({
  readIdentity: async () => ({ token: null, login: null, source: 'none' }),
  writeIdentity: async () => ({ token: null, login: null, source: 'none' }),
  authorFor: async () => null,
  unresolvedNote: () => null,
}));

const stop = vi.fn(async () => {});
const start = vi.fn();
vi.mock('./appUnderTest.js', async () => {
  const actual = await vi.importActual<typeof import('./appUnderTest.js')>('./appUnderTest.js');
  return { ...actual, start: (...args: unknown[]) => start(...args) };
});

const generateEvidence = await import('./generateEvidence.js');
const evidence = await import('./evidence.js');

const RECIPE = {
  kind: 'web',
  start: 'npm start',
  build: null,
  ready: '/',
  env: {},
  login: null,
  timeoutSec: 30,
};

const made: string[] = [];
let projectId = 0;
let repoId = 0;
let taskId = 0;
let runId = 0;
let worktree = '';

// A stand-in for friday-e2e, for the branch that already has flows: writes a
// flow's evidence directory the way the real helper does and prints the same
// last line.
function fakeE2E(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-fake-e2e-'));
  made.push(dir);
  const bin = path.join(dir, 'run.mjs');
  fs.writeFileSync(
    bin,
    `
    import fs from 'node:fs'; import path from 'node:path';
    const out = path.join(process.cwd(), 'e2e-evidence', 'menu-opens');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, '01.png'), 'png');
    fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ flow: 'Menu opens',
      steps: [{ name: 'Open', screenshot: '01.png', at: 0 }] }));
    console.log('[{"dir":"e2e-evidence/menu-opens","manifest":"manifest.json"}]');
  `,
  );
  return bin;
}

// The agent that writes the first flow: records a directory in the worktree and
// names it on its stage result, exactly as the tutorial tells it to.
function agentRecords(items: string): () => unknown {
  return () => {
    const out = path.join(worktree, 'e2e-evidence', 'dropdown');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, '01.png'), 'png');
    fs.writeFileSync(
      path.join(out, 'manifest.json'),
      JSON.stringify({ flow: 'The dropdown opens', steps: [{ name: 'Open it', screenshot: '01.png', at: 0 }] }),
    );
    return {
      pid: 11,
      outFile: 'x',
      cancel: vi.fn(),
      promise: Promise.resolve({
        ok: true,
        sessionId: 'sess',
        costUsd: 0.1,
        resultText: `FRIDAY_STAGE_RESULT {"status":"done","summary":"Recorded the flow.","evidence":${items}}`,
      } as ClaudeResult),
    };
  };
}

const taskStatus = (): string => one<{ status: string }>('SELECT status FROM tasks WHERE id = ?', taskId)!.status;
const commentBodies = (): string[] =>
  many<{ body: string }>('SELECT body FROM comments WHERE task_id = ? ORDER BY id', taskId).map(c => c.body);

const untilDone = () =>
  vi.waitFor(() => assert.equal(taskStatus(), 'done', `the task is done again (it is "${taskStatus()}")`), {
    timeout: 20_000,
  });

beforeEach(() => {
  runClaude.mockReset();
  commitAll.mockClear();
  start.mockReset();
  stop.mockClear();
  start.mockImplementation(async () => ({
    kind: 'web',
    url: 'http://127.0.0.1:4777',
    port: 4777,
    scratch: '/tmp/s',
    pid: 1,
    env: { FRIDAY_APP_KIND: 'web', FRIDAY_APP_URL: 'http://127.0.0.1:4777' },
    output: () => '',
    stop,
  }));
  for (const t of [
    'comments',
    'task_activity',
    'evidence_sets',
    'attachments',
    'incidents',
    'lessons',
    'questions',
    'followups',
    'runs',
    'tasks',
    'repos',
    'projects',
  ])
    dbRun(`DELETE FROM ${t}`);

  projectId = makeProject({ verification: RECIPE }).id;
  repoId = makeRepo(projectId, { name: 'r', path: '/tmp/r' }).id;
  taskId = makeTask(projectId, { title: 'Add the dropdown', status: 'done' }).id;
  worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-ge-'));
  made.push(worktree);
  // Which of the two mechanisms runs is decided by what this branch changed
  // under e2e/friday/ relative to main, so the worktree has to be a real
  // repository with a real branch on it - and one whose main already carries a
  // flow from an earlier task, which is the case that used to fool the choice.
  const git = (args: string[]) => execFileSync('git', args, { cwd: worktree, encoding: 'utf8' });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  fs.mkdirSync(path.join(worktree, 'e2e', 'friday'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'e2e', 'friday', 'login.spec.mjs'), 'export default async () => {};\n');
  git(['add', '-A']);
  git(['commit', '-q', '-m', "an earlier task's flow"]);
  git(['checkout', '-q', '-b', 'friday/t']);
  runId = makeRun(taskId, projectId, repoId, { branch: 'friday/t', worktree, finishedAt: nowIso() }).id;
});

afterEach(() => {
  generateEvidence.stopListening();
  delete process.env.FRIDAY_E2E_BIN;
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// The flow a "Verify" stage on this branch wrote, beside the one main already
// had.
function commitFlow(): void {
  fs.mkdirSync(path.join(worktree, 'e2e', 'friday'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'e2e', 'friday', 'menu.spec.mjs'), 'export default async () => {};');
  execFileSync('git', ['add', '-A'], { cwd: worktree });
  execFileSync('git', ['commit', '-q', '-m', 'the flow this task recorded'], { cwd: worktree });
}

test('a branch that already has flows of its own re-records them, with no agent, and leaves the task done', async () => {
  process.env.FRIDAY_E2E_BIN = fakeE2E();
  commitFlow();

  const res = await generateEvidence.request(taskId, 1);
  await untilDone();

  const sets = evidence.listSets(taskId);
  assert.deepEqual(
    {
      res,
      set: [sets.length, sets[0]?.stage_id, sets[0]?.run_id, sets[0]?.status],
      agentsStarted: runClaude.mock.calls.length,
      newRuns: many<{ id: number }>('SELECT id FROM runs WHERE id != ?', runId).length,
    },
    {
      res: { mode: 'reverify', run_id: null },
      set: [1, 'reverify', runId, 'passed'],
      agentsStarted: 0,
      newRuns: 0,
    },
  );
}, 30_000);

// A branch that never got as far as a "Verify" stage, in a repository that has
// collected flows from earlier tasks anyway: those are not this task's to
// re-record, so the agent writes its first one rather than re-verify replaying
// the suite.
test('a branch with no flow of its own gets an agent that records one, and the task is done again afterwards', async () => {
  generateEvidence.listen();
  runClaude.mockImplementation(agentRecords('[{"dir":"e2e-evidence/dropdown","manifest":"manifest.json"}]'));

  const res = await generateEvidence.request(taskId, 1);
  assert.equal(res.mode, 'record');
  assert.equal(taskStatus(), 'running', 'the task is busy while the recording runs');
  await untilDone();

  const run = one<any>('SELECT * FROM runs WHERE id = ?', res.run_id)!;
  const sets = evidence.listSets(taskId);
  assert.deepEqual(
    {
      run: [run.workflow_name, run.status, run.resume_status, run.branch, run.worktree],
      // The agent got the product, started from the project's own recipe in the
      // task's worktree - the same thing a Verify in browser stage gets.
      startedWith: [start.mock.calls[0][0], start.mock.calls[0][1].worktree],
      stoppedOnce: stop.mock.calls.length,
      set: [sets.length, sets[0]?.stage_id, sets[0]?.run_id, sets[0]?.flow, sets[0]?.status],
      // The flow file belongs on the branch, committed like a follow-up.
      committed: commitAll.mock.calls.length > 0,
      // Nothing said the recording came back empty, because it did not.
      complaints: commentBodies().filter(b => /without recording a flow/.test(b)).length,
    },
    {
      run: ['Record evidence', 'done', 'done', 'friday/t', worktree],
      startedWith: [RECIPE, worktree],
      stoppedOnce: 1,
      set: [1, 'evidence', res.run_id, 'The dropdown opens', 'passed'],
      committed: true,
      complaints: 0,
    },
  );
}, 30_000);

test('a recording that attaches nothing says so on the ticket rather than ending quietly', async () => {
  generateEvidence.listen();
  runClaude.mockImplementation(agentRecords('[]'));

  await generateEvidence.request(taskId, 1);
  await untilDone();

  await vi.waitFor(() =>
    assert.ok(
      commentBodies().some(b => /Generating evidence finished without recording a flow/.test(b)),
      'the ticket says the recording produced nothing',
    ),
  );
  assert.equal(evidence.listSets(taskId).length, 0);
}, 30_000);

test('it refuses while something else is already driving the worktree, and when the branch is gone', async () => {
  dbRun(`UPDATE runs SET status = 'running' WHERE id = ?`, runId);
  await assert.rejects(
    generateEvidence.request(taskId, 1),
    (e: unknown) => e instanceof HttpError && /a run is in progress/.test(e.message),
  );

  dbRun(`UPDATE runs SET status = 'done' WHERE id = ?`, runId);
  dbRun('DELETE FROM runs WHERE id = ?', runId);
  await assert.rejects(
    generateEvidence.request(taskId, 1),
    (e: unknown) => e instanceof HttpError && /the branch this task worked on is gone/.test(e.message),
  );
});

// A project whose product Friday has not worked out is not refused: the branch
// with flows re-records through Re-verify, which runs discovery first.
test('a project with no recipe is worked out by discovery instead of being refused', async () => {
  process.env.FRIDAY_E2E_BIN = fakeE2E();
  commitFlow();
  dbRun('UPDATE projects SET verification = NULL WHERE id = ?', projectId);
  runClaude.mockReturnValue({
    promise: Promise.resolve({
      ok: true,
      sessionId: 's',
      resultText: 'FRIDAY_VERIFICATION {"kind":"web","start":"npm start","ready":"/","why":"scripts"}',
    } as ClaudeResult),
    cancel: () => {},
  });

  const res = await generateEvidence.request(taskId, 1);
  await untilDone();

  assert.equal(res.mode, 'reverify');
  assert.equal(evidence.listSets(taskId).length, 1);
  assert.equal(
    JSON.parse(one<{ verification: string }>('SELECT verification FROM projects WHERE id = ?', projectId)!.verification)
      .start,
    'npm start',
  );
  assert.ok(commentBodies().includes('Working out how to start this product'));
}, 30_000);

// A task nobody ever ran is the commonest way to press this and get nothing:
// it must hear that it has no branch, and discovery is never started for it.
test('a task that never ran is told it has no branch, ahead of any discovery', async () => {
  dbRun('DELETE FROM runs WHERE task_id = ?', taskId);
  dbRun('UPDATE projects SET verification = NULL WHERE id = ?', projectId);
  await assert.rejects(
    generateEvidence.request(taskId, 1),
    (e: unknown) => e instanceof HttpError && /the branch this task worked on is gone/.test(e.message),
  );
});
