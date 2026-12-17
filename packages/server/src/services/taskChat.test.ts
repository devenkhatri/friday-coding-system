import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { one, run as exec } from '../db.js';
import type { ClaudeResult } from './claude.js';
import * as runner from './runner.js';
import * as taskChat from './taskChat.js';
import * as discussion from './discussion.js';
import * as liveSession from './liveSession.js';
import type { WorkflowDef, StageDef } from '../workflow-schema.js';
import {
  makeOwner,
  makeProject,
  makeRepo,
  makeTask,
  makeRun,
  makeQuestion,
  cleanupProject,
  mockClaude,
} from '../test/fixtures.js';

// taskChat is the one place the box's routing lives: composerState says what
// Send would do right now, and say performs it. These tests drive it through
// its own public surface, faking a live handle the same way messages.test.ts
// does (liveSession.register) rather than driving a real stage - taskChat only
// cares whether a handle exists, not what it says.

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
  hasRemote: async () => false,
}));

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

// A handle a test controls directly: send/interrupt report success by default.
function makeHandle(overrides: Partial<{ send: boolean; interrupt: boolean }> = {}) {
  return {
    pid: 999,
    send: vi.fn((_text: string) => overrides.send ?? true),
    interrupt: vi.fn(() => overrides.interrupt ?? true),
  };
}

const stage = (id: string, title: string): StageDef => ({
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
  stages: [stage('plan', 'Plan'), stage('implement', 'Implement'), stage('test', 'Test')],
  finalize: { commit: true, pr: 'auto' },
  reflection: false,
};

let projectId = 0;
let ownerId = 0;

function newTask(): number {
  return makeTask(projectId, { status: 'running' }).id;
}

// A run row directly in whatever shape the test wants, bypassing the real
// claude-driven flow - taskChat only ever reads runs.status, stage_index and
// worktree, and (through runner.interventionOptions) liveSession's registry.
function newRun(taskId: number, status: string, stageIndex: number): number {
  const repoId = makeRepo(projectId).id;
  // The stage at stageIndex mirrors the run's own status when it is 'running' (so
  // sendToRun's interrupt path, which reads the stage's own status, behaves the
  // way it would for a real run); earlier stages read as already done.
  const stages = FEATURE.stages.map((s, i) => ({
    id: s.id,
    title: s.title,
    status: i < stageIndex ? 'done' : i === stageIndex && status === 'running' ? 'running' : 'pending',
    summary: '',
    session_id: null,
    attempts: 0,
    model: s.model,
  }));
  const { id: runId } = makeRun(taskId, projectId, repoId, {
    workflowName: FEATURE.name,
    workflowDef: FEATURE,
    status,
    stageIndex,
    stages,
  });
  return runId;
}

beforeEach(() => {
  runClaude.mockReset();
  // Any stage a test's action happens to start (a resumed question, a follow-up)
  // just parks in flight for the life of the test - taskChat never waits on it.
  runClaude.mockReturnValue({ promise: deferred<ClaudeResult>().promise, cancel: vi.fn() });
  ownerId = makeOwner({ name: 'Jane' }).id;
  projectId = makeProject({ owner: ownerId }).id;
});
afterEach(() => {
  cleanupProject(projectId);
});

// ---------- composerState ----------

test('an unanswered question on the active run means answer', () => {
  const taskId = newTask();
  const runId = newRun(taskId, 'waiting', 0);
  const q = makeQuestion(taskId, runId, { answer: null });

  const state = taskChat.composerState(taskId);

  assert.equal(state.action, 'answer');
  assert.equal(state.label, 'Answer');
  assert.equal(
    state.helper,
    'Friday is waiting on your answer. Pick an option on the card, or say it in your own words.',
  );
  assert.equal(state.question_id, q.id);
  assert.equal(state.run_id, null);
  assert.equal(state.can_interrupt, false);
  assert.equal(state.can_replan, false);
  assert.equal(state.reverify, false);
});

test('a question open while a live handle exists still resolves to answer, not message', () => {
  const taskId = newTask();
  const runId = newRun(taskId, 'running', 1);
  liveSession.register('run', runId, 'implementer', makeHandle());
  const q = makeQuestion(taskId, runId, { answer: null, stageId: 'implement', stageIndex: 1 });

  const state = taskChat.composerState(taskId);

  assert.equal(state.action, 'answer', 'the question outranks a live handle');
  assert.equal(state.question_id, q.id);
});

test('a live handle with no open question means message, and interrupt is offered', () => {
  const taskId = newTask();
  const runId = newRun(taskId, 'running', 1);
  liveSession.register('run', runId, 'implementer', makeHandle());

  const state = taskChat.composerState(taskId);

  assert.equal(state.action, 'message');
  assert.equal(state.label, 'Send');
  assert.equal(state.helper, 'Reaches Friday while it works, usually within seconds. Nothing reruns.');
  assert.equal(state.run_id, runId);
  assert.equal(state.can_interrupt, true);
});

test('an active run with no live handle means amend, replan offered only once the plan stage has passed', () => {
  const taskId = newTask();
  const beforePlan = newRun(taskId, 'running', 0);
  let state = taskChat.composerState(taskId);
  assert.equal(state.action, 'amend');
  assert.equal(state.helper, 'Friday is between steps, so this becomes part of the task and the next step reads it.');
  assert.equal(state.run_id, beforePlan);
  assert.equal(state.can_replan, false, 'the plan stage has not passed yet');

  exec(`UPDATE runs SET status = 'done' WHERE id = ?`, beforePlan);
  const afterPlan = newRun(taskId, 'running', 1);
  state = taskChat.composerState(taskId);
  assert.equal(state.action, 'amend');
  assert.equal(state.run_id, afterPlan);
  assert.equal(state.can_replan, true, 'the plan stage is behind the current one');
});

test('no active run, but a run with a worktree, means change - reverify only with a recorded flow', () => {
  const taskId = newTask();
  const runId = newRun(taskId, 'review', 2);

  let state = taskChat.composerState(taskId);
  assert.equal(state.action, 'change');
  assert.equal(state.label, 'Ask for the change');
  assert.equal(state.helper, 'A quick change on the same branch; the pull request just updates.');
  assert.equal(state.reverify, false);

  exec(
    `INSERT INTO evidence_sets (task_id, run_id, stage_id, round, status, flow, target, video_attachment_id, manifest, summary, started_at, finished_at, created_at)
     VALUES (?, ?, 'test', NULL, 'passed', 'happy path', NULL, NULL, '{}', NULL, NULL, NULL, datetime('now'))`,
    taskId,
    runId,
  );
  state = taskChat.composerState(taskId);
  assert.equal(state.reverify, true);
  assert.equal(
    state.helper,
    'A quick change on the same branch; the pull request just updates. The recorded flows are re-recorded once it lands.',
  );
});

// runs.worktree is NOT NULL by schema - every run this codebase ever creates
// carries one - so "a task whose last run has no worktree" and "a task with no
// runs at all" are the same reachable state today; composerState's query
// (runner.requestFollowUp's own precondition) is written to cover both, and a
// legacy row with no worktree would fall into this same branch.
test('a task with no runs at all is spec', () => {
  const taskId = makeTask(projectId, { status: 'backlog' }).id;

  const state = taskChat.composerState(taskId);

  assert.equal(state.action, 'spec');
  assert.equal(state.label, 'Add to the task');
  assert.equal(state.helper, 'Becomes part of the task, so the work starts from it.');
});

test('can_ask is false while the discussion agent is still answering a question on this task', async () => {
  const onDiskProject = makeProject({ owner: ownerId, onDisk: true });
  const taskId = makeTask(onDiskProject.id, { status: 'backlog' }).id;
  runClaude.mockReturnValueOnce({ promise: deferred<ClaudeResult>().promise, cancel: vi.fn() });

  void discussion.ask(taskId, 'why did it choose this?');
  assert.equal(discussion.isAnswering(taskId), true, 'the agent should be mid-answer synchronously');

  assert.equal(taskChat.composerState(taskId).can_ask, false);
  await assert.rejects(
    () => taskChat.say(taskId, { id: ownerId, name: 'Jane' }, { text: 'why?', mode: 'ask' }),
    /already answering/,
  );
  cleanupProject(onDiskProject.id);
});

// ---------- say ----------

test('empty text is refused before anything else', async () => {
  const taskId = makeTask(projectId, { status: 'backlog' }).id;
  await assert.rejects(
    () => taskChat.say(taskId, { id: ownerId, name: 'Jane' }, { text: '   ' }),
    /say something first/,
  );
});

test('send on an answer state answers the question and acknowledges it', async () => {
  const taskId = newTask();
  const runId = newRun(taskId, 'waiting', 0);
  const q = makeQuestion(taskId, runId, { answer: null });

  const result = await taskChat.say(taskId, { id: ownerId, name: 'Jane' }, { text: 'Approve and continue' });

  assert.deepEqual(result, {
    action: 'answer',
    ack: 'Answer sent. Friday is picking up where it stopped.',
    question_id: q.id,
  });
  assert.equal(one<any>('SELECT answer FROM questions WHERE id = ?', q.id)!.answer, 'Approve and continue');
});

test('send on a message state delivers to the live handle', async () => {
  const taskId = newTask();
  const runId = newRun(taskId, 'running', 1);
  const handle = makeHandle();
  liveSession.register('run', runId, 'implementer', handle);

  const result = await taskChat.say(taskId, { id: ownerId, name: 'Jane' }, { text: 'Also add a CSV export' });

  assert.equal(result.action, 'message');
  assert.equal(result.ack, 'Got it. It reaches Friday at its next step.');
  assert.equal(result.delivered, 'now');
  assert.equal(typeof result.message_id, 'number');
  assert.equal(handle.send.mock.calls.length, 1);
  assert.equal(handle.interrupt.mock.calls.length, 0);
});

test('interrupt only works when the action is message and can_interrupt is true', async () => {
  const taskId = newTask();
  const runId = newRun(taskId, 'running', 1);
  const handle = makeHandle();
  liveSession.register('run', runId, 'implementer', handle);

  const result = await taskChat.say(
    taskId,
    { id: ownerId, name: 'Jane' },
    { text: 'Stop and use a different approach', mode: 'interrupt' },
  );

  assert.equal(result.action, 'message');
  assert.equal(result.ack, 'Interrupted. Friday is reading your message now.');
  assert.equal(handle.interrupt.mock.calls.length, 1);
});

test('interrupt is refused once the action is no longer message', async () => {
  const taskId = newTask();
  newRun(taskId, 'running', 1); // no live handle registered: action is amend

  await assert.rejects(
    () => taskChat.say(taskId, { id: ownerId, name: 'Jane' }, { text: 'stop', mode: 'interrupt' }),
    /cannot be interrupted/,
  );
});

test('send on an amend state files an append intervention', async () => {
  const taskId = newTask();
  const runId = newRun(taskId, 'running', 0); // no live handle: not live -> amend

  const result = await taskChat.say(taskId, { id: ownerId, name: 'Jane' }, { text: 'also handle the offline case' });

  assert.deepEqual(result, { action: 'amend', ack: 'Added to the task. The next step reads it.' });
  const iv = one<any>('SELECT * FROM run_interventions WHERE run_id = ?', runId)!;
  assert.equal(iv.mode, 'append');
  assert.match(iv.body, /offline case/);
});

test('replan only works once the plan stage has passed, and rewrites the plan', async () => {
  const taskId = newTask();
  newRun(taskId, 'running', 1); // past the plan stage

  const result = await taskChat.say(
    taskId,
    { id: ownerId, name: 'Jane' },
    { text: 'use Postgres instead', mode: 'replan' },
  );

  assert.deepEqual(result, {
    action: 'amend',
    ack: 'Added. Friday rewrites the plan with this at the end of this step.',
  });
});

test('replan is refused before the plan stage has passed', async () => {
  const taskId = newTask();
  newRun(taskId, 'running', 0); // still on the plan stage

  await assert.rejects(
    () => taskChat.say(taskId, { id: ownerId, name: 'Jane' }, { text: 'use Postgres instead', mode: 'replan' }),
    /nothing to replan/,
  );
});

test('send on a change state starts a follow-up once the worktree is gone', async () => {
  const taskId = newTask();
  newRun(taskId, 'review', 2); // the fixture's worktree path is not on disk

  const result = await taskChat.say(taskId, { id: ownerId, name: 'Jane' }, { text: 'rename the column' });

  assert.equal(result.action, 'change');
  assert.equal(result.ack, 'On it. A quick change is starting on the same branch.');
  assert.equal(result.queued, false);
  assert.ok(one<any>(`SELECT * FROM runs WHERE task_id = ? AND workflow_name = 'Follow-up'`, taskId));
});

// A finished run, its worktree still on disk, and a task in review: the three
// things decision 9 revises on. The caller cleans the directory up.
function finishedRunOnDisk(taskId: number, status = 'done'): { runId: number; worktree: string } {
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-chat-wt-'));
  const repoId = makeRepo(projectId).id;
  const { id: runId } = makeRun(taskId, projectId, repoId, {
    workflowName: FEATURE.name,
    workflowDef: FEATURE,
    status,
    stageIndex: 2,
    worktree,
    stages: FEATURE.stages.map(s => ({
      id: s.id,
      title: s.title,
      status: 'done',
      summary: 'done',
      session_id: `${s.id}-session`,
      attempts: 0,
      model: s.model,
    })),
  });
  exec(`UPDATE tasks SET status = 'review' WHERE id = ?`, taskId);
  return { runId, worktree };
}

// docs/task-chat-plan.md, decision 9: while the work is still on disk, a change
// resumes the stage that did it rather than starting a second run beside it.
test('send on a change state revises the last stage while the worktree is still there', async () => {
  const taskId = newTask();
  const { runId, worktree } = finishedRunOnDisk(taskId);

  try {
    const result = await taskChat.say(taskId, { id: ownerId, name: 'Jane' }, { text: 'rename the column' });

    assert.equal(result.action, 'change');
    assert.equal(result.ack, 'On it. Friday is picking the work back up on the same branch.');
    assert.equal(
      one<any>(`SELECT COUNT(*) c FROM runs WHERE task_id = ? AND workflow_name = 'Follow-up'`, taskId).c,
      0,
      'no follow-up run is started while the run itself can be revised',
    );
    const stages = JSON.parse(one<any>('SELECT stages FROM runs WHERE id = ?', runId).stages);
    assert.equal(stages[2].status, 'running', 'the last stage that ran is running again');
    assert.equal(one<any>('SELECT status FROM runs WHERE id = ?', runId).status, 'running');
  } finally {
    fs.rmSync(worktree, { recursive: true, force: true });
  }
});

// A run that broke or that somebody stopped is not work in review: reviving it
// would put the task back to running on a tree nobody has looked at, so those
// keep the follow-up path even with the worktree still there.
for (const status of ['canceled', 'failed']) {
  test(`a change on a ${status} run starts a follow-up rather than reviving it`, async () => {
    const taskId = newTask();
    const { runId, worktree } = finishedRunOnDisk(taskId, status);

    try {
      const result = await taskChat.say(taskId, { id: ownerId, name: 'Jane' }, { text: 'rename the column' });

      assert.equal(result.ack, 'On it. A quick change is starting on the same branch.');
      assert.equal(one<any>('SELECT status FROM runs WHERE id = ?', runId).status, status, 'the run is left as it is');
      assert.ok(one<any>(`SELECT id FROM runs WHERE task_id = ? AND workflow_name = 'Follow-up'`, taskId));
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  });
}

test('a change that has to wait for the current work acknowledges that instead', async () => {
  const taskId = newTask();
  newRun(taskId, 'review', 2);
  const spy = vi.spyOn(runner, 'requestFollowUp').mockResolvedValueOnce({ queued: true });

  const result = await taskChat.say(taskId, { id: ownerId, name: 'Jane' }, { text: 'rename the column' });

  assert.equal(result.action, 'change');
  assert.equal(result.ack, 'Queued. It applies as soon as the current work finishes.');
  assert.equal(result.queued, true);
  spy.mockRestore();
});

test('send on a spec state files a plain update', async () => {
  const taskId = makeTask(projectId, { status: 'backlog' }).id;

  const result = await taskChat.say(taskId, { id: ownerId, name: 'Jane' }, { text: 'also cover the empty state' });

  assert.equal(result.action, 'spec');
  assert.equal(result.ack, 'Added to the task.');
  assert.equal(typeof result.update_id, 'number');
  assert.ok(one<any>('SELECT * FROM task_updates WHERE id = ?', result.update_id!));
});

test('ask posts the question addressed to Friday', async () => {
  const taskId = makeTask(projectId, { status: 'backlog' }).id;

  const result = await taskChat.say(taskId, { id: ownerId, name: 'Jane' }, { text: 'why is this blue?', mode: 'ask' });

  assert.equal(result.action, 'ask');
  assert.equal(result.ack, 'Friday is reading the task and will answer here.');
  const comment = one<any>('SELECT * FROM comments WHERE id = ?', result.comment_id!)!;
  assert.equal(comment.body, '@friday why is this blue?');
});

test('note files a plain comment, not addressed to Friday', async () => {
  const taskId = makeTask(projectId, { status: 'backlog' }).id;

  const result = await taskChat.say(
    taskId,
    { id: ownerId, name: 'Jane' },
    { text: 'talked to the client about this', mode: 'note' },
  );

  assert.equal(result.action, 'note');
  assert.equal(result.ack, 'Noted for the team.');
  const comment = one<any>('SELECT * FROM comments WHERE id = ?', result.comment_id!)!;
  assert.equal(comment.body, 'talked to the client about this');
});
