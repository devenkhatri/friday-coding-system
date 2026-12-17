import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { insert, one, many, run as dbRun } from '../db.js';
import { nowIso } from '../util.js';
import type { ClaudeResult } from './claude.js';
import * as runner from './runner.js';
import * as learning from './learning.js';
import type { WorkflowDef } from '../workflow-schema.js';
import { makeProject, makeRepo, makeTask, makeWorkflow, makeRun, makeOwner, mockClaude } from '../test/fixtures.js';

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

const branchExists = vi.fn(async () => true);
const ensureWorktree = vi.fn(async () => 'created');
vi.mock('./gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: (...args: unknown[]) => ensureWorktree(...(args as [])),
  branchExists: (...args: unknown[]) => branchExists(...(args as [])),
}));

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

function newProject(): number {
  return makeProject({ dir: 'x' }).id;
}

function newRepo(projectId: number): number {
  return makeRepo(projectId).id;
}

function newTask(projectId: number): number {
  return makeTask(projectId, { title: 'Fix the thing' }).id;
}

// retry: 0 means one failed attempt is already "the last attempt", so a mislabeled
// cancellation surfaces immediately as a "Stage failure" question instead of a
// silent second attempt - the sharpest, least noisy way to prove the race.
function makeBugfixWorkflow(projectId: number): number {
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
  return makeWorkflow(projectId, { name: 'Bugfix', definition: def }).id;
}

// A "plan" stage id is the one gate Auto Approve Plans acts on; "implement" is
// any ordinary auto-gated stage after it, so the test can see the run continue
// past the plan gate without needing a workflow that runs all the way to finalize().
function makePlanWorkflow(projectId: number): number {
  const def: WorkflowDef = {
    name: 'Feature',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      {
        id: 'plan',
        title: 'Plan',
        model: 'opus',
        permissionMode: 'default',
        allowedTools: ['Read'],
        gate: 'human',
        retry: 0,
        maxTurns: 40,
        timeoutMin: 25,
        prompt: 'plan it',
      },
      {
        id: 'implement',
        title: 'Implement',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: ['Read', 'Edit'],
        gate: 'auto',
        retry: 0,
        maxTurns: 100,
        timeoutMin: 30,
        prompt: 'implement it',
      },
    ],
  };
  return makeWorkflow(projectId, { name: 'Feature', definition: def }).id;
}

const planReplyWithQuestion = [
  'Here is the plan.',
  'FRIDAY_STAGE_RESULT {"status":"done","summary":"Plan ready."}',
  'FRIDAY_PLAN_QUESTIONS {"questions":[{"question":"Which store?","options":["SQLite","Postgres"],"recommended":0,"why":"No extra infra."}]}',
].join('\n');

beforeEach(() => {
  runClaude.mockReset();
  branchExists.mockReset().mockResolvedValue(true);
  ensureWorktree.mockClear();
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

test('canceling a run mid-stage does not resurrect it as a failed-stage incident', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = newTask(projectId);
  const workflowId = makeBugfixWorkflow(projectId);

  // The agent process is "in flight": runClaude's promise won't settle until the
  // process actually dies, which - same as the real child process - happens some
  // time after abortRun() has already killed it and torn down its bookkeeping.
  const inFlight = deferred<ClaudeResult>();
  runClaude.mockReturnValueOnce({ promise: inFlight.promise, cancel: vi.fn() });

  const started = runner.startTask(taskId, workflowId, repoId, null);

  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1, 'the stage has started its agent process'));

  // A human (or the auto-run scheduler) cancels the run while the process is still
  // being torn down.
  runner.cancelRun(started.id);
  assert.equal(one<any>('SELECT status FROM runs WHERE id = ?', started.id)!.status, 'canceled');
  assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'ready');

  // The killed process is detected only now, same as claude.ts resolving once its
  // polling loop notices the child is gone - after abortRun() already deleted the
  // run's activeRuns entry.
  inFlight.resolve({ ok: false, error: 'canceled' });

  await vi.waitFor(() => {
    const events = runner.readRunEvents(started.id);
    assert.ok(
      events.some(
        e =>
          e.type === 'note' && /exited after the run was canceled/.test(String((e.text as string | undefined) ?? '')),
      ),
      'the stage finished processing the cancellation',
    );
  });

  const run = one<any>('SELECT * FROM runs WHERE id = ?', started.id)!;
  const task = one<any>('SELECT * FROM tasks WHERE id = ?', taskId)!;
  const incidents = many<any>('SELECT * FROM incidents WHERE run_id = ?', started.id);
  const questions = many<any>('SELECT * FROM questions WHERE run_id = ?', started.id);

  // A run the human already canceled must stay canceled, not get reopened as if
  // the stage were still live.
  assert.equal(run.status, 'canceled', 'a canceled run must not be flipped back to waiting');
  assert.equal(task.status, 'ready', 'the task must not be flipped back to waiting for a run that no longer exists');
  assert.equal(
    questions.length,
    0,
    'no "Stage failure: retry or abort?" question should be raised for a run the human already ended',
  );
  assert.equal(incidents.length, 0, 'a legitimate cancellation must not be recorded as a stage_failed incident');
});

// Step 6.2 of the voice fix plan: the desktop assistant announces a run asking a
// question, or a run it watched ending, straight from the SSE event - no second
// lookup. That only works if the event itself carries the question's id and the
// task's title (question_id, task_title below), and a run's ending event carries
// the task's title and who started it (task_title, started_by in the next two).
test('a run asking a question carries its own id and the task title, not just the run and stage', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = newTask(projectId);
  const workflowId = makeBugfixWorkflow(projectId);

  runClaude.mockReturnValueOnce({
    promise: Promise.resolve({
      ok: true,
      resultText: 'FRIDAY_QUESTION {"question":"Which environment?","options":["staging","prod"]}',
      sessionId: 's1',
      costUsd: 0,
    } as ClaudeResult),
    cancel: vi.fn(),
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);

  await vi.waitFor(() => assert.equal(one<any>('SELECT status FROM runs WHERE id = ?', started.id)!.status, 'waiting'));

  const q = one<any>('SELECT * FROM questions WHERE run_id = ?', started.id)!;
  const questionEvent = runner.readRunEvents(started.id).find(e => e.type === 'question');
  assert.ok(questionEvent, 'no question event was recorded');
  assert.equal(questionEvent.question_id, q.id);
  assert.equal(questionEvent.task_title, 'Fix the thing');
  assert.equal(questionEvent.question, 'Which environment?');
});

test('a run that fails before a stage even starts still reports the task title and who started it', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = newTask(projectId);
  const workflowId = makeBugfixWorkflow(projectId);

  ensureWorktree.mockRejectedValueOnce(new Error('worktree exploded'));

  const started = runner.startTask(taskId, workflowId, repoId, 42);

  await vi.waitFor(() => assert.equal(one<any>('SELECT status FROM runs WHERE id = ?', started.id)!.status, 'failed'));

  const failedEvent = runner.readRunEvents(started.id).find(e => e.type === 'run_failed');
  assert.ok(failedEvent, 'no run_failed event was recorded');
  assert.equal(failedEvent.task_title, 'Fix the thing');
  assert.equal(failedEvent.started_by, 42);
});

test('canceling a run records the task title and who started it on the cancellation event', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = newTask(projectId);
  const workflowId = makeBugfixWorkflow(projectId);

  const inFlight = deferred<ClaudeResult>();
  runClaude.mockReturnValueOnce({ promise: inFlight.promise, cancel: vi.fn() });

  const started = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1, 'the stage has started its agent process'));

  runner.cancelRun(started.id);

  const canceledEvent = runner.readRunEvents(started.id).find(e => e.type === 'run_canceled');
  assert.ok(canceledEvent, 'no run_canceled event was recorded');
  assert.equal(canceledEvent.task_title, 'Fix the thing');
  assert.equal(canceledEvent.started_by, 7);

  inFlight.resolve({ ok: false, error: 'canceled' });
});

// Task #91: the run's own transcript shows the agent's input verbatim as it
// started, rather than the task's current (possibly since-edited) description -
// it reads the value frozen on the run row.
test('a run records the exact spec text it was started with, in the run row and its transcript', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = makeTask(projectId, {
    title: 'Add CSV export',
    description: 'Add a CSV export button to the reports page.',
  }).id;
  const workflowId = makeBugfixWorkflow(projectId);
  runClaude.mockReturnValue({ promise: deferred<ClaudeResult>().promise, cancel: vi.fn() });

  const started = runner.startTask(taskId, workflowId, repoId, null);

  const run = one<any>('SELECT * FROM runs WHERE id = ?', started.id)!;
  assert.equal(run.input, 'Add a CSV export button to the reports page.');

  const runStarted = runner.readRunEvents(started.id).find(e => e.type === 'run_started');
  assert.equal(runStarted?.input, 'Add a CSV export button to the reports page.');
});

// Task #45: approving a task deletes its worktree but keeps its branch, so a small
// fix on a finished task must revive the checkout rather than be refused. This is
// what makes "rerun or patch it from the Done view" work at all.

const GONE_WORKTREE = path.join(os.tmpdir(), 'friday-test-worktree-that-was-cleaned-up');

function makeFinishedRun(projectId: number, repoId: number, taskId: number): number {
  dbRun(`UPDATE tasks SET status = 'done' WHERE id = ?`, taskId);
  return makeRun(taskId, projectId, repoId, {
    branch: `friday/${taskId}-fix-the-thing`,
    worktree: GONE_WORKTREE,
    prUrl: 'https://github.com/acme/web/pull/12',
    finishedAt: nowIso(),
  }).id;
}

test('a quick change on an approved task revives the cleaned-up worktree from its branch', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = newTask(projectId);
  makeFinishedRun(projectId, repoId, taskId);
  // The revise session parks on its agent; the run it started is what this is about.
  runClaude.mockReturnValue({ promise: deferred<ClaudeResult>().promise, cancel: vi.fn() });

  const res = await runner.requestFollowUp(taskId, 1, 'Rename the CSV column to total_cost');

  assert.equal(res.queued, false, 'nothing is in the way, so the revise session starts at once');
  assert.deepEqual(ensureWorktree.mock.calls[0], [
    '/tmp/repo',
    GONE_WORKTREE,
    `friday/${taskId}-fix-the-thing`,
    'main',
  ]);
  const revise = one<any>(`SELECT * FROM runs WHERE task_id = ? AND workflow_name = 'Follow-up'`, taskId)!;
  assert.equal(
    revise.branch,
    `friday/${taskId}-fix-the-thing`,
    'the fix lands on the same branch, so the same PR gains a commit',
  );
  assert.equal(
    revise.input,
    '1. Rename the CSV column to total_cost',
    'the run records the follow-up instructions it was actually started with',
  );
  assert.equal(one<any>('SELECT status FROM followups WHERE task_id = ?', taskId)!.status, 'applying');
  assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'running');

  // The instruction is also recorded as a ticket update, same as any other change
  // asked for after the spec was written.
  const taskUpdate = one<any>('SELECT * FROM task_updates WHERE task_id = ?', taskId)!;
  assert.equal(taskUpdate.body, 'Rename the CSV column to total_cost');
  assert.equal(taskUpdate.source, 'followup');
  assert.equal(taskUpdate.status, 'open');
  assert.equal(taskUpdate.created_by, 1);
});

test('a quick change on a task whose branch is gone is refused, and says so', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = newTask(projectId);
  makeFinishedRun(projectId, repoId, taskId);
  branchExists.mockResolvedValue(false);

  await assert.rejects(
    () => runner.requestFollowUp(taskId, 1, 'Rename the CSV column to total_cost'),
    /nothing to revise/,
    'the human hears an error instead of a false "queued"',
  );

  assert.equal(ensureWorktree.mock.calls.length, 0, 'no worktree is added for a branch that no longer exists');
  assert.equal(many<any>(`SELECT * FROM runs WHERE workflow_name = 'Follow-up'`).length, 0);
  assert.equal(one<any>('SELECT status FROM followups WHERE task_id = ?', taskId)!.status, 'failed');
  const comment = one<any>(`SELECT body FROM comments WHERE task_id = ? AND kind = 'friday'`, taskId)!;
  assert.match(comment.body, /Rerun the task instead/);
});

// Task #71: Auto Approve Plans and inline plan questions.

test('Auto Approve Plans skips the pause and folds the recommended answers into the plan', async () => {
  const projectId = newProject();
  dbRun(`UPDATE projects SET auto_approve_plans = 1 WHERE id = ?`, projectId);
  const repoId = newRepo(projectId);
  const taskId = newTask(projectId);
  const workflowId = makePlanWorkflow(projectId);

  const implementStarted = deferred<ClaudeResult>();
  runClaude
    .mockReturnValueOnce({
      promise: Promise.resolve({ ok: true, resultText: planReplyWithQuestion, sessionId: 's1', costUsd: 0 }),
      cancel: vi.fn(),
    })
    .mockReturnValueOnce({ promise: implementStarted.promise, cancel: vi.fn() });

  const started = runner.startTask(taskId, workflowId, repoId, null);

  await vi.waitFor(() =>
    assert.equal(runClaude.mock.calls.length, 2, 'the plan gate auto-approved and the implement stage started'),
  );

  const run = one<any>('SELECT * FROM runs WHERE id = ?', started.id)!;
  assert.equal(run.status, 'running', 'the run must not be left waiting on a human at the plan gate');
  assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'running');

  const q = one<any>(`SELECT * FROM questions WHERE run_id = ? AND kind = 'gate'`, started.id)!;
  assert.equal(q.answer, 'Approve and continue', 'the gate is recorded as already answered, not left pending');
  assert.match(q.full_text, /Which store\?.*SQLite/s, "the recommended option is folded into the plan's recorded text");
  assert.equal(JSON.parse(q.plan_questions)[0].selected, 0);

  const activity = one<any>(`SELECT * FROM task_activity WHERE task_id = ? AND type = 'plan_auto_approved'`, taskId);
  assert.ok(activity, 'the auto-approval is recorded on the ticket timeline');

  const implementPrompt = String(runClaude.mock.calls[1][0].prompt);
  assert.match(
    implementPrompt,
    /Which store\?.*SQLite/s,
    "the implement stage must see the resolved answer too, not just the plan card's version history - the fold has to reach the stage summary that carries forward",
  );

  // Let the implement stage settle so no async work leaks into the next test; a
  // failed attempt with retry: 0 asks a "retry or abort" question and parks the
  // run rather than erroring it outright.
  implementStarted.resolve({ ok: false, error: 'stop here, only the gate behavior is under test' });
  await vi.waitFor(() => assert.equal(one<any>('SELECT status FROM runs WHERE id = ?', started.id)!.status, 'waiting'));
});

test('a plan gate with Auto Approve Plans off still pauses for the human, pre-folded with the recommendations', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = newTask(projectId);
  const workflowId = makePlanWorkflow(projectId);

  runClaude.mockReturnValueOnce({
    promise: Promise.resolve({ ok: true, resultText: planReplyWithQuestion, sessionId: 's1', costUsd: 0 }),
    cancel: vi.fn(),
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);

  await vi.waitFor(() => assert.equal(one<any>('SELECT status FROM runs WHERE id = ?', started.id)!.status, 'waiting'));
  assert.equal(runClaude.mock.calls.length, 1, 'the implement stage must not start before the human answers the gate');

  const q = one<any>(`SELECT * FROM questions WHERE run_id = ? AND kind = 'gate'`, started.id)!;
  assert.equal(q.answer, null);
  assert.match(
    q.full_text,
    /Which store\?.*SQLite/s,
    'the plan is pre-folded with the recommendation even before anyone answers',
  );
  assert.equal(JSON.parse(q.plan_questions)[0].selected, null, 'nothing was explicitly picked yet');
});

test('a human overriding the recommended answer carries their pick, not the recommendation, into the next stage', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = newTask(projectId);
  const workflowId = makePlanWorkflow(projectId);
  const userId = insert('users', {
    email: `reviewer-${Math.random().toString(36).slice(2)}@example.com`,
    name: 'Reviewer',
    password_hash: null,
    role: 'owner',
    avatar_color: '#000',
    created_at: nowIso(),
  });

  const implementStarted = deferred<ClaudeResult>();
  runClaude
    .mockReturnValueOnce({
      promise: Promise.resolve({ ok: true, resultText: planReplyWithQuestion, sessionId: 's1', costUsd: 0 }),
      cancel: vi.fn(),
    })
    .mockReturnValueOnce({ promise: implementStarted.promise, cancel: vi.fn() });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(one<any>('SELECT status FROM runs WHERE id = ?', started.id)!.status, 'waiting'));

  const q = one<any>(`SELECT * FROM questions WHERE run_id = ? AND kind = 'gate'`, started.id)!;
  runner.answerPlanQuestions(q.id, [1], userId); // override the recommended "SQLite" (index 0) with "Postgres" (index 1)
  runner.answerQuestion(q.id, 'Approve and continue', userId);

  await vi.waitFor(() =>
    assert.equal(runClaude.mock.calls.length, 2, 'the implement stage started after the human approved'),
  );
  const implementPrompt = String(runClaude.mock.calls[1][0].prompt);
  assert.match(implementPrompt, /Which store\?.*Postgres/s, "the implement stage must see the human's override");
  assert.doesNotMatch(
    implementPrompt,
    /Which store\?.*SQLite/s,
    'the stale recommendation must not reach the implement stage once overridden',
  );

  implementStarted.resolve({ ok: false, error: 'stop here, only the fold behavior is under test' });
  await vi.waitFor(() => assert.equal(one<any>('SELECT status FROM runs WHERE id = ?', started.id)!.status, 'waiting'));
});

// Task #77: runs 46, 60 and 79 all died the same way. The "Self-review" stage
// (maxTurns 40, retry omitted so 0) was cut off mid-tool-use by Friday's own turn
// budget - every one of those transcripts ends `num_turns: 41, stop_reason:
// "tool_use"`, i.e. the agent was still working, not failing. runStage() has
// exactly one branch for "the platform stopped us, the agent did not fail" (the
// rate-limit backoff), and max-turns exhaustion is not in it, so it falls through
// to the generic failure path: it burns the attempt, records a stage_failed
// incident, and - with retry 0 - immediately parks the whole run on a human
// "Retry stage / Abort run" question.
//
// In all three runs the human just answered "Retry stage", the identical session
// resumed with no new information, and it finished in 47-73 seconds for a fifth of
// the cost, each time producing a real review that caught real bugs. Nothing was
// ever wrong except the turn budget.
//
// The false incidents are also what created this task: learning.fingerprint(
// 'review', 'stage_failed', MAX_TURNS_ERROR) is 3a7a88acb553288b, task #77's own
// fingerprint. So the loop escalated its own bookkeeping artifact as a bug.

// Verbatim from data/runs/run-{46,60,79}.jsonl stage_failed events - the string
// claude.ts's describeResultFailure() builds from subtype/terminal_reason/errors.
const MAX_TURNS_ERROR = 'error max turns - terminal reason: max_turns - Reached maximum number of turns (40)';

// The Feature/Bugfix "Self-review" shape: retry omitted (0), maxTurns 40. The
// trailing stage exists only so the run cannot reach finalize() and touch git;
// its agent stays in flight for the life of the test.
function makeReviewWorkflow(projectId: number): number {
  const def: WorkflowDef = {
    name: 'Feature',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      {
        id: 'review',
        title: 'Self-review',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: [],
        gate: 'auto',
        retry: 0,
        maxTurns: 40,
        timeoutMin: 30,
        prompt: 'review the diff',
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
  return makeWorkflow(projectId, { name: 'Feature', definition: def }).id;
}

test('a stage cut off by its own turn budget resumes itself instead of parking the run on a human', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = newTask(projectId);
  const workflowId = makeReviewWorkflow(projectId);

  // Attempt 1: the CLI hit --max-turns mid tool-use. There is no resultText,
  // because the agent never got the turn in which it would have written
  // FRIDAY_STAGE_RESULT - exactly what the three real transcripts show.
  runClaude.mockReturnValueOnce({
    pid: 111,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({
      ok: false,
      sessionId: 'sess-review',
      costUsd: 1.05,
      error: MAX_TURNS_ERROR,
    } as ClaudeResult),
  });
  // What the human's "Retry stage" click did in all three runs: resume the same
  // session, which finishes almost immediately.
  runClaude.mockReturnValueOnce({
    pid: 222,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({
      ok: true,
      sessionId: 'sess-review',
      costUsd: 0.12,
      resultText:
        'Reviewed the diff and fixed two real bugs.\nFRIDAY_STAGE_RESULT {"status":"done","summary":"Reviewed the diff and fixed two real bugs."}',
    } as ClaudeResult),
  });
  // The next stage parks in flight so finalize() never runs.
  runClaude.mockReturnValue({ pid: 333, outFile: 'x', promise: deferred<ClaudeResult>().promise, cancel: vi.fn() });

  const started = runner.startTask(taskId, workflowId, repoId, null);

  await vi.waitFor(() => {
    const stages = JSON.parse(one<any>('SELECT stages FROM runs WHERE id = ?', started.id)!.stages);
    assert.ok(
      stages[0].status === 'done' || stages[0].status === 'failed',
      `the review stage has settled one way or the other (still "${stages[0].status}")`,
    );
  });

  const stages = JSON.parse(one<any>('SELECT stages FROM runs WHERE id = ?', started.id)!.stages);
  const questions = many<any>('SELECT * FROM questions WHERE run_id = ?', started.id);
  const incidents = many<any>('SELECT * FROM incidents WHERE run_id = ?', started.id);

  // Running out of turns is Friday's budget expiring, not the agent failing. It
  // must be handled the way a rate limit already is: resume the same session and
  // let it finish, without spending the retry budget or waking anyone. Asserted as
  // one shape so a failure shows every consequence at once rather than the first.
  assert.deepEqual(
    {
      humansWoken: questions.length,
      falseIncidents: incidents.map(i => `${i.kind}:${i.fingerprint}`),
      retriesSpent: stages[0].attempts,
      resumedSession: runClaude.mock.calls[1]?.[0]?.resume ?? null,
      stageStatus: stages[0].status,
    },
    {
      humansWoken: 0, // nobody should be asked "Retry stage / Abort run" over a turn budget
      falseIncidents: [], // and the learning loop must not see an agent failure that never happened
      retriesSpent: 0, // the retry budget is for real failures
      resumedSession: 'sess-review', // the runner continues the same session, keeping the work already done
      stageStatus: 'done', // and the stage finishes on its own, as it did for the human every time
    },
  );
  assert.match(String(stages[0].summary), /fixed two real bugs/);
});

// docs/memory-plan.md, Phase 5: a stage result may name the [L<id>] lessons it
// actually followed. Only a lesson this run's own prompt carried may be marked
// applied by it - a stray or stale id in the marker must not touch anything else.
test('a stage result naming applied lessons bumps times_applied only for a lesson this run actually carried', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = makeTask(projectId, { title: 'Fix the login redirect bug' }).id;
  const workflowId = makeReviewWorkflow(projectId);

  // Scoped to the "review" stage and this task's own words, so lessonsBlock
  // selects and injects it - the precondition for "this run carried it".
  const carried = learning.upsertLesson(projectId, {
    tier: 'project',
    situation: 'reviewing a login redirect fix',
    rule: 'check the redirect allowlist',
    scope: { stage_ids: ['review'], keywords: ['login', 'redirect'] },
    confidence: 0.7,
  });
  // Scoped to the other stage and unrelated words: never injected into the
  // review stage's prompt, so the run never carried it.
  const notCarried = learning.upsertLesson(projectId, {
    tier: 'project',
    situation: 'syncing translation files',
    rule: 'run the i18n extractor',
    scope: { stage_ids: ['sync'], keywords: ['translation'] },
    confidence: 0.7,
  });

  runClaude.mockReturnValueOnce({
    pid: 1,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({
      ok: true,
      sessionId: 's1',
      costUsd: 0.1,
      resultText: `Fixed it.\nFRIDAY_STAGE_RESULT ${JSON.stringify({
        status: 'done',
        summary: 'Fixed the redirect bug.',
        applied: [carried.id, notCarried.id, 999999, 'nope'],
      })}`,
    } as ClaudeResult),
  });
  // The next stage parks in flight so finalize() never runs.
  runClaude.mockReturnValue({ pid: 2, outFile: 'x', promise: deferred<ClaudeResult>().promise, cancel: vi.fn() });

  const started = runner.startTask(taskId, workflowId, repoId, null);

  await vi.waitFor(() => {
    const stages = JSON.parse(one<any>('SELECT stages FROM runs WHERE id = ?', started.id)!.stages);
    assert.equal(stages[0].status, 'done');
  });

  assert.equal(learning.getLesson(carried.id)!.times_applied, 1, 'named, and this run carried it');
  assert.equal(learning.getLesson(notCarried.id)!.times_applied, 0, 'named, but this run never carried it');
});

// docs/task-page-plan.md, Step 1: a stage timestamps its own life story, so the
// thread can say "started 12 minutes ago" without re-deriving it from events.
test('a stage records when it started and when it finished, and keeps its start across a human retry', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = newTask(projectId);
  const workflowId = makeBugfixWorkflow(projectId); // retry: 0, one stage "reproduce"
  const userId = makeOwner({ name: 'Retrier' }).id;

  runClaude.mockReturnValueOnce({
    promise: Promise.resolve({ ok: false, sessionId: 's1', costUsd: 0, error: 'a real failure' } as ClaudeResult),
    cancel: vi.fn(),
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(one<any>('SELECT status FROM runs WHERE id = ?', started.id)!.status, 'waiting'));

  const beforeRetry = JSON.parse(one<any>('SELECT stages FROM runs WHERE id = ?', started.id)!.stages);
  assert.ok(beforeRetry[0].started_at, 'the stage records when it first went running');
  assert.equal(beforeRetry[0].status, 'failed');
  assert.ok(beforeRetry[0].finished_at, 'a failed stage records when it finished');

  const q = one<any>(`SELECT * FROM questions WHERE run_id = ? AND kind = 'failure'`, started.id)!;
  runClaude.mockReturnValueOnce({
    promise: Promise.resolve({
      ok: true,
      sessionId: 's1',
      costUsd: 0.1,
      resultText: 'FRIDAY_STAGE_RESULT {"status":"done","summary":"fixed on retry"}',
    } as ClaudeResult),
    cancel: vi.fn(),
  });
  runner.answerQuestion(q.id, 'Retry stage', userId);

  await vi.waitFor(() => {
    const stages = JSON.parse(one<any>('SELECT stages FROM runs WHERE id = ?', started.id)!.stages);
    assert.equal(stages[0].status, 'done');
  });
  const afterRetry = JSON.parse(one<any>('SELECT stages FROM runs WHERE id = ?', started.id)!.stages);
  assert.equal(
    afterRetry[0].started_at,
    beforeRetry[0].started_at,
    'resuming the stage must not reset when it first started',
  );
  assert.ok(afterRetry[0].finished_at, 'the stage records when it finished on the retry too');
});
