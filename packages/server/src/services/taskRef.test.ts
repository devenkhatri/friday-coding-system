import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, run as dbRun } from '../db.js';
import type { ClaudeResult } from './claude.js';
import * as runner from './runner.js';
import { taskNumber } from './tasks.js';
import { makeProject, makeRepo, makeTask, makeWorkflow, mockClaude } from '../test/fixtures.js';
import type { WorkflowDef } from '../workflow-schema.js';

// Task #78: a run's branch and its pull request must carry the task number a person
// sees on the board, not tasks.id - the global AUTOINCREMENT key shared by every
// project. The two diverge the moment a second project creates a task in between,
// which is exactly what produced branch "friday/64-..." and PR body "Friday task #64"
// for the task the board calls #51 (https://github.com/jwalkoshti21/friday/pull/59).

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

const createPr = vi.fn(async () => 'https://github.com/acme/friday/pull/59');
const commitAll = vi.fn(async () => true);
vi.mock('./gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: async () => 'created',
  branchExists: async () => true,
  commitAll: (...args: unknown[]) => commitAll(...(args as [])),
  aheadCount: async () => 1,
  hasRemote: async () => true,
  push: async () => {},
  prUrlForBranch: async () => null,
  createPr: (...args: unknown[]) => createPr(...(args as [])),
  diffVsBase: async () => ({ diff: '', stat: ' 1 file changed, 2 insertions(+)\n', ahead: 1 }),
  // finalize() checks for a merge left unresolved by the stage (task #80) before
  // every commit; none of these runs are merging anything, so report a clean tree.
  conflictedFiles: async () => [],
  mergeInProgress: async () => false,
  concludeMerge: async () => {},
  abortMerge: async () => {},
  mergeBranch: async () => ({ ok: true, conflicts: [] }),
}));

// No GitHub account is signed in during a test: the run acts as nobody, which is
// the ambient-gh path and keeps the PR step on its normal course.
vi.mock('./githubIdentity.js', () => ({
  writeIdentity: async () => ({ token: null, login: null, source: 'none' }),
  authorFor: async () => null,
  unresolvedNote: () => null,
}));

const DONE = 'FRIDAY_STAGE_RESULT {"status":"done","summary":"Reproduced it."}';

function newWorkflow(projectId: number): number {
  const def: WorkflowDef = {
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
  return makeWorkflow(projectId, { definition: def }).id;
}

// The board's own numbering, straight from the route that feeds it, so the test
// asserts against what a person actually reads on the ticket rather than a
// hand-computed guess.
function boardNumber(projectId: number, taskId: number): number {
  return taskNumber(projectId, taskId);
}

// Two projects sharing one tasks table, wound forward until the numbers separate
// the way they did on the real instance: the 51st task of the second project is
// row 64. Any task whose display number differs from its id would do; these are
// the numbers from the bug report.
function interleavedProjects(prefix: string | null = null): { projectId: number; taskId: number } {
  const other = makeProject({ name: 'Other', dir: 'other', prefix: null }).id;
  for (let i = 0; i < 13; i++) makeTask(other, { title: `other ${i}` });
  const projectId = makeProject({ name: 'Friday', dir: 'friday', prefix }).id;
  let taskId = 0;
  for (let i = 1; i <= 51; i++) {
    taskId = makeTask(projectId, {
      title: i === 51 ? 'Build the live composer under the run transcript' : `task ${i}`,
      description: i === 51 ? 'One composer that reads the state of the run.' : '',
    }).id;
  }
  return { projectId, taskId };
}

beforeEach(() => {
  runClaude.mockReset();
  createPr.mockClear();
  commitAll.mockClear();
  for (const t of [
    'attachments',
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

test('the branch a run works on is numbered by the task number the board shows', async () => {
  const { projectId, taskId } = interleavedProjects();
  const repoId = makeRepo(projectId, { hasRemote: true }).id;
  const workflowId = newWorkflow(projectId);
  const num = boardNumber(projectId, taskId);

  // On the real instance this pair was 51 and 64. The numbers themselves are an
  // accident of how much the shared sequence has run; that they differ at all is
  // the whole bug.
  assert.equal(num, 51, 'the board calls this task #51 - the 51st task of its project');
  assert.notEqual(
    taskId,
    num,
    'its row id is a different number, because another project used the sequence in between',
  );

  // The stage parks on its agent; the branch is decided before any of it runs.
  runClaude.mockReturnValue({ promise: new Promise<ClaudeResult>(() => {}), cancel: vi.fn() });
  const run = runner.startTask(taskId, workflowId, repoId, null);

  assert.equal(
    run.branch,
    `friday/${num}-build-the-live-composer-under-the-run-tr`,
    'the branch must carry the task number a person can find on the board',
  );
});

test('the pull request it opens names the Friday task it came from, by the number the board shows', async () => {
  const { projectId, taskId } = interleavedProjects();
  const repoId = makeRepo(projectId, { hasRemote: true }).id;
  const workflowId = newWorkflow(projectId);
  const num = boardNumber(projectId, taskId);

  runClaude.mockReturnValue({
    promise: Promise.resolve({ ok: true, resultText: DONE, sessionId: 's1', costUsd: 0.1 } as ClaudeResult),
    cancel: vi.fn(),
  });
  const started = runner.startTask(taskId, workflowId, repoId, null);

  await vi.waitFor(() => assert.equal(createPr.mock.calls.length, 1, 'the run reached its PR step'), {
    timeout: 10_000,
  });

  const [, opts] = createPr.mock.calls[0] as unknown as [
    string,
    { title: string; body: string; base: string; head: string },
  ];
  const text = `${opts.title}\n${opts.body}`;

  // What a person reading the PR on GitHub alone has to be able to do: name the
  // Friday task behind it. #51 is that name; #64 is a different task's name.
  assert.match(text, new RegExp(`#${num}\\b`), `the PR must reference Friday task #${num}`);
  assert.doesNotMatch(
    text,
    new RegExp(`#${taskId}\\b`),
    `the PR must not point at #${taskId}, which is a different task on the board`,
  );
  assert.equal(
    opts.head,
    `friday/${num}-build-the-live-composer-under-the-run-tr`,
    'and it is opened from the correctly numbered branch',
  );

  // The commit the run makes is read by the same people, from the same clone.
  const message = String((commitAll.mock.calls[0] as unknown as [string, string])[1]);
  assert.match(message, new RegExp(`#${num}\\b`), 'the commit message names the task the same way');
  assert.doesNotMatch(message, new RegExp(`#${taskId}\\b`), 'and not by its row id');

  assert.equal(
    one<any>('SELECT pr_url FROM runs WHERE id = ?', started.id)!.pr_url,
    'https://github.com/acme/friday/pull/59',
  );
});

// Step 6.2 of the voice fix plan: the desktop assistant announces a run it watched
// ending, straight from the run_done SSE event, so the event has to carry the
// task's title and who started it alongside the run and task ids it already had.
test('a run reaching "done" carries the task title and who started it, for a listener that only sees the event', async () => {
  const { projectId, taskId } = interleavedProjects();
  const repoId = makeRepo(projectId, { hasRemote: true }).id;
  const workflowId = newWorkflow(projectId);

  runClaude.mockReturnValue({
    promise: Promise.resolve({ ok: true, resultText: DONE, sessionId: 's1', costUsd: 0.1 } as ClaudeResult),
    cancel: vi.fn(),
  });
  const started = runner.startTask(taskId, workflowId, repoId, 9);

  await vi.waitFor(() => assert.equal(one<any>('SELECT status FROM runs WHERE id = ?', started.id)!.status, 'done'));

  const doneEvent = runner.readRunEvents(started.id).find(e => e.type === 'run_done');
  assert.ok(doneEvent, 'no run_done event was recorded');
  assert.equal(doneEvent.task_title, 'Build the live composer under the run transcript');
  assert.equal(doneEvent.started_by, 9);
});

test('a project with a prefix gets its prefixed display id in the pull request', async () => {
  const { projectId, taskId } = interleavedProjects('FRI');
  const repoId = makeRepo(projectId, { hasRemote: true }).id;
  const workflowId = newWorkflow(projectId);
  const num = boardNumber(projectId, taskId);

  runClaude.mockReturnValue({
    promise: Promise.resolve({ ok: true, resultText: DONE, sessionId: 's1', costUsd: 0.1 } as ClaudeResult),
    cancel: vi.fn(),
  });
  runner.startTask(taskId, workflowId, repoId, null);

  await vi.waitFor(() => assert.equal(createPr.mock.calls.length, 1, 'the run reached its PR step'), {
    timeout: 10_000,
  });
  const [, opts] = createPr.mock.calls[0] as unknown as [string, { title: string; body: string }];

  assert.match(
    `${opts.title}\n${opts.body}`,
    new RegExp(`FRI-${num}\\b`),
    'a prefixed project is named the way the board names it, e.g. FRI-51',
  );
});
