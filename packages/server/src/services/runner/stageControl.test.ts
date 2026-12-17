import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, many, run as dbRun } from '../../db.js';
import type { ClaudeResult } from '../claude.js';
import * as runner from '../runner.js';
import type { WorkflowDef, StageDef } from '../../workflow-schema.js';
import { makeProject, makeRepo, makeRun, makeTask, makeWorkflow, mockClaude } from '../../test/fixtures.js';
import { readRunEvents } from './events.js';
import { runLoops } from './live.js';
import type { StageState } from './state.js';

// The stage controls of the per-stage chat (docs/task-chat-plan.md, step 2):
// Stop, Skip and Resume as run operations rather than run-wide cancels. Each
// test starts a real run through startTask against a mocked claude.js, so the
// execute loop, the stage loop and the run rows are the real ones - only the
// agent process is fake.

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

// Finishing a run is a world of its own (commit, push, PR); the only question
// these tests ask of it is whether the loop reached it.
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

// A handle whose process only ends when the test (or a stop) says so, the way a
// real detached agent behaves: cancel() is what resolves the promise. `dying`
// keeps the gap a real kill leaves - the process is told to go, and its exit is
// noticed some time later.
function liveHandle(sessionId = 'sess-1', opts: { dying?: boolean } = {}) {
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
  return { handle, exit, finish: (text: string) => settle({ ok: true, resultText: text, sessionId, costUsd: 0 }) };
}

const DONE = (s: string) => `FRIDAY_STAGE_RESULT {"status":"done","summary":"${s}"}`;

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

// One stage of a run built by hand rather than run into place, for the cases
// that start from a state no short sequence of real stages reaches.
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

function runRow(runId: number): { status: string; stage_index: number } {
  return {
    ...one<{ status: string; stage_index: number }>('SELECT status, stage_index FROM runs WHERE id = ?', runId)!,
  };
}

function taskRow(taskId: number): { status: string; hold_run: number } {
  return { ...one<{ status: string; hold_run: number }>('SELECT status, hold_run FROM tasks WHERE id = ?', taskId)! };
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

test('stopStage kills the stage, parks the run and keeps the session', async () => {
  const { taskId, workflowId, repoId } = setUp();
  const first = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(first.handle);

  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));

  runner.stopStage(run.id, 'plan', 7);

  assert.equal(first.handle.cancel.mock.calls.length, 1, "the stage's process was killed");
  assert.equal(killTree.mock.calls.length, 1, 'and by pid too, for a process this server did not spawn');
  assert.equal(stages(run.id)[0].status, 'stopped');
  assert.equal(runRow(run.id).status, 'waiting', 'the run parks rather than ending');
  assert.equal(taskRow(taskId).hold_run, 0, 'a stopped stage never holds the task');

  const event = readRunEvents(run.id).find(e => e.type === 'stage_stopped');
  assert.ok(event, 'a stage_stopped event was written');
  assert.equal(event.stage, 'plan');
  assert.equal(event.by, 7);

  // The process is only actually gone a moment later, and its session id lands
  // with it - what a later resume or revise needs.
  await vi.waitFor(() => assert.equal(stages(run.id)[0].session_id, 'plan-session'));
  assert.equal(stages(run.id)[0].status, 'stopped', 'the settling stage must not undo the stop');
  assert.equal(runRow(run.id).status, 'waiting');
  assert.equal(many('SELECT id FROM questions WHERE run_id = ?', run.id).length, 0, 'a stop asks nothing');
});

test('stopStage refuses a stage that is not running', async () => {
  const { taskId, workflowId, repoId } = setUp();
  runClaude.mockReturnValueOnce(liveHandle().handle);
  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));

  assert.throws(() => runner.stopStage(run.id, 'verify', 7), /not running/);
  assert.throws(() => runner.stopStage(run.id, 'nope', 7), /not part of this run/);
});

test('resumeStage restarts the stopped stage on its own session with no new words', async () => {
  const { taskId, workflowId, repoId } = setUp();
  const first = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(first.handle);

  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));
  runner.stopStage(run.id, 'plan', 7);
  await vi.waitFor(() => assert.equal(stages(run.id)[0].session_id, 'plan-session'));

  const second = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(second.handle);
  runner.resumeStage(run.id, 'plan');

  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'the stage started again'));
  const opts = runClaude.mock.calls[1][0] as { resume: string | null; prompt: string };
  assert.equal(opts.resume, 'plan-session', 'it resumes the session it was stopped on');
  assert.ok(!/do plan/.test(opts.prompt), 'a resumed session is not re-briefed from scratch');
  assert.equal(stages(run.id)[0].status, 'running');
  assert.equal(runRow(run.id).status, 'running');

  assert.throws(() => runner.resumeStage(run.id, 'implement'), /not stopped/);
});

// A second Resume while the killed process is still dying must not queue behind
// the first and then wait out the whole run it started - which is what holding
// the lock across a settle of the new loop would do to every later operation.
test('a second resume while the stage is still dying is refused, and the run stays reachable', async () => {
  const { taskId, workflowId, repoId } = setUp();
  const plan = liveHandle('plan-session', { dying: true });
  runClaude.mockReturnValueOnce(plan.handle);

  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));
  runner.stopStage(run.id, 'plan', 7);
  assert.equal(stages(run.id)[0].status, 'stopped', 'the stop lands even though the process is still dying');

  const resumed = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(resumed.handle);
  runner.resumeStage(run.id, 'plan');
  runner.resumeStage(run.id, 'plan'); // the same click again, a moment later

  // Anything asked of the run in the meantime must come back as soon as that
  // dying process is gone - not when the stage the resume restarted finishes,
  // which is never for a stage still working.
  const saying = runner.sayToStage(run.id, 'plan', 'carry on then', 7);
  plan.exit();
  await saying;

  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'exactly one restart'));
  assert.equal((runClaude.mock.calls[1][0] as { resume: string | null }).resume, 'plan-session');
  assert.equal(stages(run.id)[0].status, 'running');
  assert.equal(runLoops.get(run.id)?.size ?? 0, 1, 'and one loop driving the run');
  assert.ok(
    readRunEvents(run.id).some(e => e.type === 'note' && /by the time that control was applied/.test(String(e.text))),
    'the second resume was dropped with a note rather than starting a second loop',
  );
});

// A stage the run has not reached is only marked: restarting for it would run
// the stages between here and there twice, or not at all. The loop is what
// honours the mark, when it gets there.
test('skipStage marks a stage the run has not reached, and the loop passes over it', async () => {
  const { taskId, workflowId, repoId } = setUp();
  const plan = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(plan.handle);

  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));

  runner.skipStage(run.id, 'verify', 7);

  assert.equal(stages(run.id)[2].status, 'skipped');
  const event = readRunEvents(run.id).find(e => e.type === 'stage_skipped');
  assert.ok(event, 'a stage_skipped event was written');
  assert.equal(event.stage, 'verify');
  assert.equal(event.by, 7);
  assert.equal(plan.handle.cancel.mock.calls.length, 0, 'the stage in flight is left alone');
  assert.equal(runRow(run.id).status, 'running', 'the run carries on where it was');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(runClaude.mock.calls.length, 1, 'nothing restarted the run');

  const implement = liveHandle('implement-session');
  runClaude.mockReturnValueOnce(implement.handle);
  plan.finish(DONE('planned'));
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'Implement started as usual'));

  implement.finish(DONE('implemented'));
  await vi.waitFor(() => assert.equal(finalize.mock.calls.length, 1, 'the run finished'));
  assert.equal(runClaude.mock.calls.length, 2, 'Verify never ran');
});

// The same rule from the other side: skipping a stage beyond a gate the run is
// parked on must not skip the stages between them.
test('a stage skipped past a gate still lets the stages before it run', async () => {
  const projectId = makeProject({ dir: 'x' }).id;
  const repoId = makeRepo(projectId).id;
  const taskId = makeTask(projectId, { title: 'Add the thing' }).id;
  const gated = workflowDef();
  gated.stages[0] = { ...gated.stages[0], gate: 'human' };
  const workflowId = makeWorkflow(projectId, { definition: gated }).id;

  const plan = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(plan.handle);
  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));

  // Plan finishes and the run parks on its human gate, at stage 0.
  plan.finish(DONE('planned'));
  await vi.waitFor(() => assert.equal(runRow(run.id).status, 'waiting'));
  const gate = one<{ id: number }>(`SELECT id FROM questions WHERE run_id = ? AND kind = 'gate'`, run.id)!;

  runner.skipStage(run.id, 'verify', 7);
  assert.equal(stages(run.id)[2].status, 'skipped');
  assert.equal(stages(run.id)[1].status, 'pending', 'the stage in between is untouched');
  assert.equal(runClaude.mock.calls.length, 1, 'and the parked run stays parked');

  const implement = liveHandle('implement-session');
  runClaude.mockReturnValueOnce(implement.handle);
  runner.answerQuestion(gate.id, 'Approve and continue', 7);

  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'Implement still ran'));
  assert.match(String((runClaude.mock.calls[1][0] as { prompt: string }).prompt), /do implement/);

  implement.finish(DONE('implemented'));
  await vi.waitFor(() => assert.equal(finalize.mock.calls.length, 1, 'and Verify was passed over'));
  assert.equal(runClaude.mock.calls.length, 2);
});

test('skipStage from a stopped stage carries the run on to the next one', async () => {
  const { taskId, workflowId, repoId } = setUp();
  runClaude.mockReturnValueOnce(liveHandle('plan-session').handle);

  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));
  runner.stopStage(run.id, 'plan', 7);
  await vi.waitFor(() => assert.equal(stages(run.id)[0].session_id, 'plan-session'));

  runClaude.mockReturnValueOnce(liveHandle('implement-session').handle);
  runner.skipStage(run.id, 'plan', 7);

  assert.equal(stages(run.id)[0].status, 'skipped');
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'the run carried on at the next stage'));
  assert.equal(runRow(run.id).stage_index, 1);
});

test('skipStage stops a running stage first, and skipping the last one finishes the run', async () => {
  const { taskId, workflowId, repoId } = setUp();
  const plan = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(plan.handle);

  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));

  const implement = liveHandle('implement-session');
  runClaude.mockReturnValueOnce(implement.handle);
  runner.skipStage(run.id, 'plan', 7);

  assert.equal(plan.handle.cancel.mock.calls.length, 1, 'a running stage is stopped before it is skipped');
  assert.equal(stages(run.id)[0].status, 'skipped');
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'Implement started'));

  implement.finish(DONE('implemented'));
  const verify = liveHandle('verify-session');
  runClaude.mockReturnValueOnce(verify.handle);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 3, 'Verify started'));

  runner.skipStage(run.id, 'verify', 7);
  assert.equal(stages(run.id)[2].status, 'skipped');
  await vi.waitFor(() => assert.equal(finalize.mock.calls.length, 1, 'skipping the last stage finishes the run'));
  assert.equal(finalize.mock.calls[0][0], run.id);
});

// docs/task-chat-plan.md, I3: every note the controls write is read in the
// chat of the stage the person is looking at, so each one has to name that
// stage - an untagged note lands in the Runs tab and nowhere else.
test('every note a stage control writes names its stage', async () => {
  const { taskId, workflowId, repoId } = setUp();
  const plan = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(plan.handle);
  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));

  runner.stopStage(run.id, 'plan', 7);
  await vi.waitFor(() => assert.equal(stages(run.id)[0].session_id, 'plan-session'));
  // The stage's own process reports its exit, which is the note stage.ts writes.
  const exit = readRunEvents(run.id).find(e => e.type === 'note' && /was stopped/.test(String(e.text)))!;
  assert.equal(exit.stage, 'plan', "the stopped stage's exit note names it");

  runClaude.mockReturnValueOnce(liveHandle('plan-session').handle);
  runner.resumeStage(run.id, 'plan');
  await vi.waitFor(() => assert.ok(readRunEvents(run.id).some(e => /Resuming the/.test(String(e.text)))));
  const resuming = readRunEvents(run.id).find(e => /Resuming the/.test(String(e.text)))!;
  assert.equal(resuming.stage, 'plan');
});

test('a control that no longer applies says so in the stage it named', async () => {
  const { taskId, workflowId, repoId } = setUp();
  runClaude.mockReturnValueOnce(liveHandle('plan-session').handle);
  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));

  // Two stops in a row: the second finds a stage that is no longer running by
  // the time its turn under the lock comes.
  runner.stopStage(run.id, 'plan', 7);
  runner.skipStage(run.id, 'plan', 7);
  runClaude.mockReturnValueOnce(liveHandle('implement-session').handle);
  runner.skipStage(run.id, 'plan', 7);

  await vi.waitFor(() =>
    assert.ok(
      readRunEvents(run.id).some(e => e.type === 'note' && /by the time that control was applied/.test(String(e.text))),
    ),
  );
  const note = readRunEvents(run.id).find(e => /by the time that control was applied/.test(String(e.text)))!;
  assert.equal(note.stage, 'plan');
});

// docs/task-chat-plan.md, I7: a skipped stage never enters the loop, so
// drainInterventions is never reached for it - words held for it would promise
// delivery for good.
test('skipping a stage takes back the promise made to the words held for it', async () => {
  const { taskId, workflowId, repoId } = setUp();
  const plan = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(plan.handle);
  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));
  const held = await runner.sayToStage(run.id, 'verify', 'check it on a phone too', 7);

  runner.skipStage(run.id, 'verify', 7);

  // The skip queues behind the say that is still holding the run's lock, so its
  // writes land a turn later.
  await vi.waitFor(() =>
    assert.equal(
      one<{ status: string }>('SELECT status FROM run_interventions WHERE id = ?', held.intervention_id!)!.status,
      'expired',
    ),
  );
  const event = readRunEvents(run.id)
    .filter(e => e.type === 'stage_held')
    .at(-1)!;
  assert.equal(event.expired, true);
  assert.equal(event.delivered, false);
  assert.equal(event.stage, 'verify');
  assert.equal(event.intervention_id, held.intervention_id);
});

// docs/task-chat-plan.md, I4: a lead marks every stage of a repository block
// 'running' on itself while its children actually hold the worktrees, so a
// stage control aimed at the lead would kill nothing, park the lead and the
// task, and leave the children working.
test('the stage controls refuse a lead whose repository runs are working', () => {
  const { taskId, projectId, repoId } = setUp();
  const lead = makeRun(taskId, projectId, null, {
    scope: 'project',
    workflowDef: workflowDef(),
    status: 'running',
    stageIndex: 1,
    stages: [
      stageState('plan', { status: 'done' }),
      stageState('implement', { status: 'running' }),
      stageState('verify', { status: 'pending' }),
    ],
  });
  makeRun(taskId, projectId, repoId, {
    workflowDef: workflowDef(),
    status: 'running',
    stages: [stageState('implement', { status: 'running' })],
  });

  assert.throws(() => runner.stopStage(lead.id, 'implement', 7), /repository runs are working on this step/);
  assert.throws(() => runner.skipStage(lead.id, 'verify', 7), /repository runs are working on this step/);
  assert.equal(stages(lead.id)[1].status, 'running', 'and nothing about the lead changed');
  assert.equal(stages(lead.id)[2].status, 'pending');
});

test('the stage controls are the lead run’s own again once its children have settled', () => {
  const { taskId, projectId, repoId } = setUp();
  const lead = makeRun(taskId, projectId, null, {
    scope: 'project',
    workflowDef: workflowDef(),
    status: 'waiting',
    stageIndex: 1,
    stages: [
      stageState('plan', { status: 'done' }),
      stageState('implement', { status: 'stopped', session_id: 'lead-session' }),
      stageState('verify', { status: 'pending' }),
    ],
  });
  makeRun(taskId, projectId, repoId, {
    workflowDef: workflowDef(),
    status: 'done',
    stages: [stageState('implement', { status: 'done' })],
  });

  runner.skipStage(lead.id, 'verify', 7);

  assert.equal(stages(lead.id)[2].status, 'skipped');
});
