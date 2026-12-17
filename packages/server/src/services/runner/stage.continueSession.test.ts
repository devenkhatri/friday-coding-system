import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { str } from '../../util.js';
import type { WorkflowDef, StageDef } from '../../workflow-schema.js';
import { makeOwner, makeProject, makeRepo, makeTask, makeRun, mockClaude } from '../../test/fixtures.js';
import type { StageState } from './state.js';
import { readRunEvents } from './events.js';
import { runStage } from './stage.js';

// Warm hand-off between stages (docs/workflow-speed-plan.md, Phase 3): a stage
// marked `continueSession` skips its cold start, on its very first attempt
// only, and resumes the immediately preceding stage's session instead - so
// the worker keeps what it already learned rather than rediscovering it from
// scratch. These tests drive runStage() directly against a mocked claude.js,
// the same way stage.test.ts does, starting each run already sitting at its
// second stage so the first stage's own finished state can be fixed in
// advance rather than actually run.

const runClaude = mockClaude();
vi.mock('../claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
}));

function fakeHandle(resultText: string) {
  return {
    pid: 4242,
    outFile: '',
    promise: Promise.resolve({ ok: true, resultText, sessionId: 's2', costUsd: 0 }),
    cancel: vi.fn(),
    send: vi.fn(() => false),
    interrupt: vi.fn(() => false),
    endInput: vi.fn(),
    extendTimeout: vi.fn(),
  };
}

const implementStage = (model = 'sonnet'): StageDef => ({
  id: 'implement',
  title: 'Implement',
  model,
  permissionMode: 'acceptEdits',
  allowedTools: [],
  gate: 'auto',
  retry: 0,
  maxTurns: 40,
  timeoutMin: 25,
  prompt: 'implement the plan',
});

const verifyStage = (opts: { continueSession?: true; model?: string } = {}): StageDef => ({
  id: 'verify',
  title: 'Verify',
  model: opts.model ?? 'sonnet',
  permissionMode: 'acceptEdits',
  allowedTools: [],
  gate: 'auto',
  retry: 0,
  maxTurns: 40,
  timeoutMin: 25,
  prompt: 'verify it in the browser',
  ...(opts.continueSession ? { continueSession: true as const } : {}),
});

function workflowOf(verify: StageDef, implement: StageDef = implementStage()): WorkflowDef {
  return {
    name: 'Feature',
    description: '',
    stages: [implement, verify],
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
  };
}

// Sets up a repo-scope run already past its first ("implement") stage, with
// the given status/session_id/model recorded for it, and about to run its
// second ("verify") stage.
function setUp(verify: StageDef, implementState: Partial<StageState> = {}) {
  const implement = implementStage(implementState.model ?? 'sonnet');
  const wf = workflowOf(verify, implement);
  const ownerId = makeOwner().id;
  const projectId = makeProject({ owner: ownerId }).id;
  const repo = makeRepo(projectId, { name: 'repo' });
  const task = makeTask(projectId, { title: 'Add a flow', status: 'running', createdBy: ownerId });
  const run = makeRun(task.id, projectId, repo.id, {
    workflowName: wf.name,
    workflowDef: wf,
    status: 'running',
    stageIndex: 1,
    stages: [
      {
        id: implement.id,
        title: implement.title,
        status: 'done',
        summary: 'Implemented it.',
        session_id: 's1',
        attempts: 0,
        model: implement.model,
        ...implementState,
      },
      {
        id: verify.id,
        title: verify.title,
        status: 'pending',
        summary: '',
        session_id: null,
        attempts: 0,
        model: verify.model,
      },
    ],
  });
  return { wf, run };
}

beforeEach(() => {
  runClaude.mockReset();
});

test("continueSession resumes the previous stage's session on the same model", async () => {
  const { wf, run } = setUp(verifyStage({ continueSession: true }));

  let captured: any = null;
  runClaude.mockImplementation((opts: unknown) => {
    captured = opts;
    return fakeHandle('FRIDAY_STAGE_RESULT {"status":"done","summary":"verified"}');
  });

  const outcome = await runStage(run.id, wf, 1, null);

  assert.equal(outcome.outcome, 'done');
  assert.ok(captured, 'runClaude was called');
  assert.equal(captured.resume, 's1', "the verify stage resumed the implement stage's session");
  assert.ok(
    String(captured.prompt).includes('verify it in the browser'),
    "the resumed session still gets the new stage's own full brief",
  );

  const events = readRunEvents(run.id);
  assert.ok(
    events.some(e => e.type === 'note' && /Continuing the Implement session/.test(str(e.text))),
    'a note announced the warm hand-off',
  );
});

test('without continueSession the stage starts cold even though a previous session exists', async () => {
  const { wf, run } = setUp(verifyStage());

  let captured: any = null;
  runClaude.mockImplementation((opts: unknown) => {
    captured = opts;
    return fakeHandle('FRIDAY_STAGE_RESULT {"status":"done","summary":"verified"}');
  });

  await runStage(run.id, wf, 1, null);

  assert.ok(captured, 'runClaude was called');
  assert.equal(captured.resume, null, 'no continueSession means no resume, regardless of what the run left behind');
});

test('a failed previous stage is never resumed even with continueSession set', async () => {
  const { wf, run } = setUp(verifyStage({ continueSession: true }), { status: 'failed' });

  let captured: any = null;
  runClaude.mockImplementation((opts: unknown) => {
    captured = opts;
    return fakeHandle('FRIDAY_STAGE_RESULT {"status":"done","summary":"verified"}');
  });

  await runStage(run.id, wf, 1, null);

  assert.ok(captured, 'runClaude was called');
  assert.equal(captured.resume, null, "a failed stage's session is never resumed");

  const events = readRunEvents(run.id);
  assert.ok(
    !events.some(e => e.type === 'note' && /Continuing the/.test(str(e.text))),
    'no hand-off note when there was nothing usable to resume',
  );
});

test('a different model on the previous stage skips the hand-off and says why', async () => {
  const { wf, run } = setUp(verifyStage({ continueSession: true, model: 'sonnet' }), { model: 'opus' });

  let captured: any = null;
  runClaude.mockImplementation((opts: unknown) => {
    captured = opts;
    return fakeHandle('FRIDAY_STAGE_RESULT {"status":"done","summary":"verified"}');
  });

  await runStage(run.id, wf, 1, null);

  assert.ok(captured, 'runClaude was called');
  assert.equal(captured.resume, null, 'a session cannot be handed off across a model change');

  const events = readRunEvents(run.id);
  assert.ok(
    events.some(e => e.type === 'note' && /Not continuing the "Implement" session/.test(str(e.text))),
    'a note explains why the hand-off did not happen',
  );
});
