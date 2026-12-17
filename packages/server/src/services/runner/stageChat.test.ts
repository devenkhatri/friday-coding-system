import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, run as dbRun } from '../../db.js';
import type { ClaudeResult } from '../claude.js';
import * as runner from '../runner.js';
import type { WorkflowDef, StageDef } from '../../workflow-schema.js';
import {
  makeProject,
  makeRepo,
  makeTask,
  makeWorkflow,
  makeRun,
  makeQuestion,
  mockClaude,
} from '../../test/fixtures.js';
import { readRunEvents } from './events.js';
import { runLoops } from './live.js';
import type { StageState } from './state.js';

// The per-stage chat's own operation (docs/task-chat-plan.md, step 2):
// sayToStage picks one of four deliveries from the stage's state alone, and a
// stage that has already run is revised - its session resumed with the words,
// everything behind it reset. Every test drives the real execute loop against a
// mocked claude.js.

const killTree = vi.fn();
const runClaude = mockClaude();
vi.mock('../claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: (...args: unknown[]) => killTree(...args),
}));

vi.mock('../gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: async () => 'created',
  branchExists: async () => true,
}));

const finalize = vi.fn(async (_runId: number) => {});
vi.mock('./finalize.js', () => ({ finalize: (...args: unknown[]) => finalize(...(args as [number])) }));

const stage = (id: string, title: string): StageDef => ({
  id,
  title,
  model: 'sonnet',
  permissionMode: 'acceptEdits',
  allowedTools: [],
  gate: 'auto',
  retry: 0,
  maxTurns: 40,
  timeoutMin: 30,
  prompt: `do ${id}`,
});

function workflowDef(): WorkflowDef {
  return {
    name: 'Feature',
    description: '',
    stages: [stage('plan', 'Plan'), stage('implement', 'Implement'), stage('verify', 'Verify')],
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
  };
}

const DONE = (s: string) => `FRIDAY_STAGE_RESULT {"status":"done","summary":"${s}"}`;

// A process that only ends when the test says so. `dying` mimics the real gap
// between killing a process and its exit being noticed: cancel() schedules the
// exit rather than performing it.
function liveHandle(sessionId: string, opts: { dying?: boolean } = {}) {
  let settle!: (r: ClaudeResult) => void;
  const promise = new Promise<ClaudeResult>(r => {
    settle = r;
  });
  const exit = () => settle({ ok: false, sessionId, costUsd: 0, error: 'canceled' });
  const handle = {
    pid: 4242,
    promise,
    cancel: vi.fn(() => {
      if (!opts.dying) exit();
    }),
    send: vi.fn((_text: string) => true),
    interrupt: vi.fn(() => true),
    endInput: vi.fn(),
    extendTimeout: vi.fn(),
  };
  return {
    handle,
    exit,
    finish: (text: string) => settle({ ok: true, resultText: text, sessionId, costUsd: 0 }),
  };
}

function doneHandle(sessionId: string, text: string) {
  return {
    pid: 1,
    promise: Promise.resolve({ ok: true, resultText: text, sessionId, costUsd: 0 } as ClaudeResult),
    cancel: vi.fn(),
    send: vi.fn((_text: string) => true),
    interrupt: vi.fn(() => true),
    endInput: vi.fn(),
    extendTimeout: vi.fn(),
  };
}

function setUp(): { taskId: number; projectId: number; workflowId: number; repoId: number } {
  const projectId = makeProject({ dir: 'x' }).id;
  const repoId = makeRepo(projectId).id;
  const taskId = makeTask(projectId, { title: 'Add the thing' }).id;
  const workflowId = makeWorkflow(projectId, { definition: workflowDef() }).id;
  return { taskId, projectId, workflowId, repoId };
}

function stages(runId: number): StageState[] {
  return JSON.parse(one<{ stages: string }>('SELECT stages FROM runs WHERE id = ?', runId)!.stages) as StageState[];
}

function stageState(id: string, patch: Partial<StageState> = {}): StageState {
  return {
    id,
    title: id,
    status: 'pending',
    summary: '',
    session_id: null,
    attempts: 0,
    model: 'sonnet',
    ...patch,
  };
}

beforeEach(() => {
  runClaude.mockReset();
  killTree.mockReset();
  finalize.mockClear();
  for (const t of [
    'incidents',
    'lessons',
    'questions',
    'runs',
    'tasks',
    'comments',
    'task_activity',
    'run_messages',
    'run_interventions',
  ])
    dbRun(`DELETE FROM ${t}`);
});

test('a live stage takes the words on its own stdin', async () => {
  const { taskId, workflowId, repoId } = setUp();
  const plan = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(plan.handle);

  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));

  const result = await runner.sayToStage(run.id, 'plan', 'use the existing helper', 7);

  assert.equal(result.delivery, 'now');
  assert.deepEqual(result.restarted, []);
  assert.ok(result.message_id, 'the message is on the record');
  assert.equal(plan.handle.send.mock.calls.length, 1, 'it went to the agent');
  assert.match(String(plan.handle.send.mock.calls[0][0]), /use the existing helper/);
});

test('a running stage with no live handle queues the words for the next boundary', async () => {
  const { taskId, projectId, repoId } = setUp();
  const run = makeRun(taskId, projectId, repoId, {
    workflowDef: workflowDef(),
    status: 'running',
    stageIndex: 0,
    stages: [stageState('plan', { status: 'running' }), stageState('implement'), stageState('verify')],
  });

  const result = await runner.sayToStage(run.id, 'plan', 'watch the migration', 7);

  assert.equal(result.delivery, 'boundary');
  const message = one<{ status: string; body: string }>(
    'SELECT status, body FROM run_messages WHERE run_id = ?',
    run.id,
  );
  assert.equal(message?.status, 'pending', 'it waits on the record until something can read it');
});

test('a stage that has not started holds the words until it does', async () => {
  const { taskId, workflowId, repoId } = setUp();
  const plan = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(plan.handle);
  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));

  const result = await runner.sayToStage(run.id, 'verify', 'check it on a phone too', 7);

  assert.equal(result.delivery, 'held');
  assert.ok(result.intervention_id);
  const row = one<{ stage_id: string; status: string; mode: string; body: string }>(
    'SELECT stage_id, status, mode, body FROM run_interventions WHERE id = ?',
    result.intervention_id,
  );
  assert.deepEqual(
    { ...row },
    { stage_id: 'verify', status: 'pending', mode: 'append', body: 'check it on a phone too' },
  );

  const held = readRunEvents(run.id).find(e => e.type === 'stage_held');
  assert.ok(held, 'a stage_held event was written');
  assert.equal(held.stage, 'verify');
  assert.equal(held.delivered, false);
  assert.equal(held.by, 7);
});

test('a held message reaches its own stage and no earlier one', async () => {
  const { taskId, workflowId, repoId } = setUp();
  const plan = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(plan.handle);
  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));

  const held = await runner.sayToStage(run.id, 'verify', 'check it on a phone too', 7);

  const implement = liveHandle('implement-session');
  runClaude.mockReturnValueOnce(implement.handle);
  plan.finish(DONE('planned'));

  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'Implement started'));
  const implementPrompt = String((runClaude.mock.calls[1][0] as { prompt: string }).prompt);
  assert.ok(!/phone/.test(implementPrompt), 'a message addressed to Verify must not reach Implement');
  assert.equal(
    one<{ status: string }>('SELECT status FROM run_interventions WHERE id = ?', held.intervention_id!)!.status,
    'pending',
    'and it is not drained at an earlier boundary',
  );

  const verify = liveHandle('verify-session');
  runClaude.mockReturnValueOnce(verify.handle);
  implement.finish(DONE('implemented'));
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 3, 'Verify started'));

  const verifyPrompt = String((runClaude.mock.calls[2][0] as { prompt: string }).prompt);
  assert.match(verifyPrompt, /check it on a phone too/, 'the words reach the stage as its first user turn');
  assert.equal(
    one<{ status: string }>('SELECT status FROM run_interventions WHERE id = ?', held.intervention_id!)!.status,
    'applied',
  );
  const delivered = readRunEvents(run.id).filter(e => e.type === 'stage_held' && e.delivered === true);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].intervention_id, held.intervention_id);
});

test('a held message can be withdrawn, and never reaches the stage', async () => {
  const { taskId, workflowId, repoId } = setUp();
  const plan = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(plan.handle);
  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));
  const held = await runner.sayToStage(run.id, 'implement', 'never mind this', 7);

  runner.withdrawHeld(run.id, held.intervention_id!, 7);

  assert.equal(
    one<{ status: string }>('SELECT status FROM run_interventions WHERE id = ?', held.intervention_id!)!.status,
    'withdrawn',
  );
  const event = readRunEvents(run.id)
    .filter(e => e.type === 'stage_held')
    .at(-1)!;
  assert.equal(event.withdrawn, true);
  assert.equal(event.delivered, false);

  runClaude.mockReturnValueOnce(liveHandle('implement-session').handle);
  plan.finish(DONE('planned'));
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'Implement started'));
  assert.ok(
    !/never mind this/.test(String((runClaude.mock.calls[1][0] as { prompt: string }).prompt)),
    'a withdrawn message is never delivered',
  );

  assert.throws(() => runner.withdrawHeld(run.id, held.intervention_id!, 7), /withdrawn/);
  assert.throws(() => runner.withdrawHeld(run.id, 9999, 7), /not found/);
});

test('typing into a finished stage revises it: the gate is superseded and what followed is reset', async () => {
  const { taskId, projectId, repoId } = setUp();
  const run = makeRun(taskId, projectId, repoId, {
    workflowDef: workflowDef(),
    status: 'waiting',
    stageIndex: 0,
    stages: [
      stageState('plan', { status: 'done', summary: 'A plan.', session_id: 'plan-session' }),
      stageState('implement', {
        status: 'done',
        summary: 'Implemented.',
        session_id: 'implement-session',
        rounds: [
          {
            round: 1,
            kind: 'judge',
            verdict: 'pass',
            summary: 'looks right',
            started_at: '2026-09-13T00:00:00.000Z',
            finished_at: '2026-09-13T00:00:01.000Z',
          },
        ],
      }),
      stageState('verify'),
    ],
  });
  const gate = makeQuestion(taskId, run.id, { stageId: 'plan', stageIndex: 0, kind: 'gate' });
  // A gate standing on a stage this revise is about to wipe. Left open it would
  // keep asking about work that no longer exists, and Implement would park on a
  // second one the moment it ran again.
  const staleGate = makeQuestion(taskId, run.id, { stageId: 'implement', stageIndex: 1, kind: 'gate' });

  const revised = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(revised.handle);

  const result = await runner.sayToStage(run.id, 'plan', 'plan it with the queue instead', 7);

  assert.equal(result.delivery, 'revise');
  assert.deepEqual(result.restarted, ['implement', 'verify']);
  assert.ok(
    one<{ answer: string | null }>('SELECT answer FROM questions WHERE id = ?', staleGate.id)!.answer,
    'a question on a reset stage is settled too',
  );

  const answered = one<{ answer: string | null; answered_by: number | null }>(
    'SELECT answer, answered_by FROM questions WHERE id = ?',
    gate.id,
  )!;
  assert.ok(answered.answer, 'the open gate no longer waits on anyone');
  assert.equal(answered.answered_by, 7);

  const after = stages(run.id);
  assert.equal(after[0].status, 'running');
  assert.equal(after[0].session_id, 'plan-session', 'the revised stage keeps its session');
  assert.equal(after[1].status, 'pending');
  assert.equal(after[1].session_id, null);
  assert.equal(after[1].rounds, undefined, "a revised stage's later rounds are not history any more");
  assert.equal(after[2].status, 'pending');

  const event = readRunEvents(run.id).find(e => e.type === 'stage_revised')!;
  assert.equal(event.stage, 'plan');
  assert.equal(event.by, 7);
  assert.equal(event.text, 'plan it with the queue instead');
  assert.deepEqual(event.restarted, ['implement', 'verify']);

  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1, 'the revised stage started again'));
  const opts = runClaude.mock.calls[0][0] as { resume: string | null; prompt: string };
  assert.equal(opts.resume, 'plan-session');
  assert.equal(opts.prompt, 'plan it with the queue instead', 'the words are the user turn, not a rewritten brief');
  assert.equal(one<{ status: string }>('SELECT status FROM runs WHERE id = ?', run.id)!.status, 'running');
});

test('a revise of a stage with no session of its own still carries the words', async () => {
  const { taskId, projectId, repoId } = setUp();
  const run = makeRun(taskId, projectId, repoId, {
    workflowDef: workflowDef(),
    status: 'waiting',
    stageIndex: 0,
    stages: [stageState('plan', { status: 'skipped' }), stageState('implement'), stageState('verify')],
  });
  runClaude.mockReturnValueOnce(liveHandle('plan-session').handle);

  const result = await runner.sayToStage(run.id, 'plan', 'plan it after all', 7);

  assert.equal(result.delivery, 'revise');
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));
  const opts = runClaude.mock.calls[0][0] as { resume: string | null; prompt: string };
  assert.equal(opts.resume, null, 'a skipped stage has no session to resume');
  assert.match(opts.prompt, /do plan/, 'so it starts cold, with its full brief');
  assert.match(opts.prompt, /plan it after all/, 'and the words are still what the person said');
});

test('a revise waits for the stage in flight to die before restarting anything', async () => {
  const { taskId, workflowId, repoId } = setUp();
  runClaude.mockReturnValueOnce(doneHandle('plan-session', DONE('planned')));
  const implement = liveHandle('implement-session', { dying: true });
  runClaude.mockReturnValueOnce(implement.handle);

  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'Implement is running'));

  const revised = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(revised.handle);
  const saying = runner.sayToStage(run.id, 'plan', 'plan it with the queue instead', 7);

  await new Promise(r => setTimeout(r, 20));
  assert.equal(implement.handle.cancel.mock.calls.length, 1, 'the stage in flight was told to stop');
  assert.equal(runClaude.mock.calls.length, 2, 'nothing restarts while the old process is still dying');

  implement.exit();
  const result = await saying;
  assert.equal(result.delivery, 'revise');

  await vi.waitFor(() =>
    assert.equal(runClaude.mock.calls.length, 3, 'the revised stage started once the loop returned'),
  );
  assert.equal(runLoops.get(run.id)?.size ?? 0, 1, 'exactly one execute loop is driving the run');
});

// The lock covers the primitives' own writes, not just the revise's: a skip that
// lands while a revise is waiting for a process to die must not be applied to
// the state the revise is about to replace, and must not be lost either.
test('a skip issued during a revise is applied after it, never lost', async () => {
  const { taskId, workflowId, repoId } = setUp();
  runClaude.mockReturnValueOnce(doneHandle('plan-session', DONE('planned')));
  const implement = liveHandle('implement-session', { dying: true });
  runClaude.mockReturnValueOnce(implement.handle);

  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'Implement is running'));

  runClaude.mockReturnValueOnce(liveHandle('plan-session').handle);
  const saying = runner.sayToStage(run.id, 'plan', 'plan it with the queue instead', 7);
  await new Promise(r => setTimeout(r, 20));

  runner.skipStage(run.id, 'verify', 7);
  assert.equal(stages(run.id)[2].status, 'pending', 'the skip waits for the revise rather than racing it');

  implement.exit();
  await saying;

  await vi.waitFor(() =>
    assert.equal(stages(run.id)[2].status, 'skipped', 'and lands once the revise has reset what it was resetting'),
  );
});

test("a stage waiting on the agent's own question cannot be talked to", async () => {
  const { taskId, projectId, repoId } = setUp();
  const run = makeRun(taskId, projectId, repoId, {
    workflowDef: workflowDef(),
    status: 'waiting',
    stageIndex: 0,
    stages: [
      stageState('plan', { status: 'waiting', session_id: 'plan-session' }),
      stageState('implement'),
      stageState('verify'),
    ],
  });
  makeQuestion(taskId, run.id, { stageId: 'plan', stageIndex: 0, kind: 'agent', question: 'Which store?' });

  await assert.rejects(() => runner.sayToStage(run.id, 'plan', 'the left one', 7), /waiting on a question/);
});

test('two operations on one run queue rather than interleave', async () => {
  const { taskId, projectId, repoId } = setUp();
  const run = makeRun(taskId, projectId, repoId, {
    workflowDef: workflowDef(),
    status: 'waiting',
    stageIndex: 1,
    stages: [
      stageState('plan', { status: 'done', summary: 'A plan.', session_id: 'plan-session' }),
      stageState('implement', { status: 'done', summary: 'Implemented.', session_id: 'implement-session' }),
      stageState('verify'),
    ],
  });
  runClaude.mockReturnValue(liveHandle('plan-session').handle);

  // Both calls start against a run whose Implement stage is done. Revising Plan
  // resets Implement to pending, so the second call can only come back 'held' if
  // it waited for the first to finish - and 'revise' if it did not.
  const [first, second] = await Promise.all([
    runner.sayToStage(run.id, 'plan', 'plan it with the queue instead', 7),
    runner.sayToStage(run.id, 'implement', 'and keep the old column', 7),
  ]);

  assert.equal(first.delivery, 'revise');
  assert.equal(second.delivery, 'held', 'the second call sees the state the first left, not the one it started from');
});

// docs/task-chat-plan.md, I6: a revise resumes the stage's own session on the
// files it left behind, so the files have to still be there. taskChat.ts's
// reviseLastRun has always checked this from the other direction; sayToStage
// checked only the stage's status, so a run whose worktree had been cleaned up
// was silently recreated empty and its finishing stages rerun against nothing.
test('a revise of a settled run whose worktree is gone is refused', async () => {
  const { taskId, projectId, repoId } = setUp();
  const run = makeRun(taskId, projectId, repoId, {
    workflowDef: workflowDef(),
    status: 'done',
    stageIndex: 2,
    worktree: path.join(os.tmpdir(), `friday-gone-${Date.now()}`),
    stages: [
      stageState('plan', { status: 'done', session_id: 'plan-session' }),
      stageState('implement', { status: 'done', session_id: 'implement-session' }),
      stageState('verify', { status: 'done', session_id: 'verify-session' }),
    ],
  });

  await assert.rejects(
    () => runner.sayToStage(run.id, 'verify', 'check the empty state too', 7),
    /worktree is gone; rerun the task instead/,
  );
  assert.equal(runClaude.mock.calls.length, 0, 'nothing was started');
  assert.equal(stages(run.id)[2].status, 'done', 'and the run was left exactly as it was');
});

test('a revise of a settled run whose worktree is still on disk goes ahead', async () => {
  const { taskId, projectId, repoId } = setUp();
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-wt-'));
  const run = makeRun(taskId, projectId, repoId, {
    workflowDef: workflowDef(),
    status: 'done',
    stageIndex: 2,
    worktree,
    stages: [
      stageState('plan', { status: 'done', session_id: 'plan-session' }),
      stageState('implement', { status: 'done', session_id: 'implement-session' }),
      stageState('verify', { status: 'done', session_id: 'verify-session' }),
    ],
  });
  runClaude.mockReturnValueOnce(liveHandle('verify-session').handle);

  const result = await runner.sayToStage(run.id, 'verify', 'check the empty state too', 7);

  assert.equal(result.delivery, 'revise');
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1, 'the revised stage started again'));
  fs.rmSync(worktree, { recursive: true, force: true });
});

// docs/task-chat-plan.md, I7: a stage that will never run cannot ever read the
// words somebody is holding for it, so the promise has to be taken back rather
// than left standing for good.
test('words held for a stage a run never reached stop promising delivery', async () => {
  const { taskId, workflowId, repoId } = setUp();
  const plan = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(plan.handle);
  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));
  const held = await runner.sayToStage(run.id, 'verify', 'check it on a phone too', 7);

  // The run is canceled on its first stage: Verify is never reached.
  runner.abortRun(run.id, 'canceled by the human', { hold: true });

  assert.equal(
    one<{ status: string }>('SELECT status FROM run_interventions WHERE id = ?', held.intervention_id!)!.status,
    'expired',
  );
  const event = readRunEvents(run.id)
    .filter(e => e.type === 'stage_held')
    .at(-1)!;
  assert.equal(event.expired, true);
  assert.equal(event.delivered, false);
  assert.equal(event.stage, 'verify');
  assert.equal(event.intervention_id, held.intervention_id);
});

// docs/task-chat-plan.md, C1: a stop parks its run as 'waiting' rather than
// ending it, so "the task has an active run" was refusing exactly the rerun a
// person reaches for right after a Stop.
test('rerunFromStage takes a parked run of its own task, and settles the gate it was holding', async () => {
  const { taskId, workflowId, repoId } = setUp();
  const plan = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(plan.handle);
  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));
  runner.stopStage(run.id, 'plan', 7);
  await vi.waitFor(() => assert.equal(stages(run.id)[0].session_id, 'plan-session'));
  const stale = makeQuestion(taskId, run.id, { stageId: 'plan', stageIndex: 0, kind: 'gate' });
  assert.equal(one<{ status: string }>('SELECT status FROM runs WHERE id = ?', run.id)!.status, 'waiting');

  runClaude.mockReturnValueOnce(liveHandle('plan-2').handle);
  await runner.rerunFromStage(run.id, 0, 7);

  assert.equal(one<{ status: string }>('SELECT status FROM runs WHERE id = ?', run.id)!.status, 'running');
  assert.ok(
    one<{ answer: string | null }>('SELECT answer FROM questions WHERE id = ?', stale.id)!.answer,
    'the gate the stopped stage was holding no longer waits on anyone',
  );
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'the stage started again'));
});

test('rerunFromStage still refuses when a different run of the task is active', async () => {
  const { taskId, projectId, repoId, workflowId } = setUp();
  const old = makeRun(taskId, projectId, repoId, {
    workflowDef: workflowDef(),
    status: 'failed',
    stages: [stageState('plan', { status: 'failed' }), stageState('implement'), stageState('verify')],
  });
  runClaude.mockReturnValueOnce(liveHandle('plan-session').handle);
  runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));

  await assert.rejects(() => runner.rerunFromStage(old.id, 0, 7), /already has a run in progress/);
});

test('rerunFromStage refuses while a stage of the run itself is still running', async () => {
  const { taskId, projectId, repoId } = setUp();
  const run = makeRun(taskId, projectId, repoId, {
    workflowDef: workflowDef(),
    status: 'waiting',
    stageIndex: 1,
    stages: [
      stageState('plan', { status: 'done' }),
      stageState('implement', { status: 'running' }),
      stageState('verify'),
    ],
  });

  await assert.rejects(() => runner.rerunFromStage(run.id, 0, 7), /still running/);
  assert.equal(runClaude.mock.calls.length, 0);
});
