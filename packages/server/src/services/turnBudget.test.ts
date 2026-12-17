import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, many, run as dbRun } from '../db.js';
import type { ClaudeResult } from './claude.js';
import * as runner from './runner.js';
import { makeProject, makeRepo, makeTask, makeWorkflow, mockClaude } from '../test/fixtures.js';
import type { WorkflowDef } from '../workflow-schema.js';

// Task #76. Runs 79, 82, 83 (and later 84, 87, 88) all failed their "Implement"
// stage with the same symptom:
//
//   error max turns - terminal reason: max_turns - Reached maximum number of turns (100)
//
// In every one of those runs the agent was mid-progress when the CLI cut it off
// (num_turns 101, stop_reason "tool_use", edits still landing on the last turn),
// and in every one of them the very next attempt resumed the same session and
// reported done. Not one was an agent defect: the stage simply ran past the
// `--max-turns 100` ceiling that seed-workflows/feature.yaml sets on it.
//
// Friday nonetheless books that ceiling as a stage FAILURE - it burns a retry,
// emits stage_failed, and records a learning incident whose fingerprint the loop
// escalated into this very ticket. Rate limits, the other resource ceiling, are
// already handled correctly one branch above (runner.ts: "the platform pushing
// back, not the agent failing" - back off, resume, spend no retry). Turn
// exhaustion belongs in that same class and is not in it.
//
// These tests drive the real runStage loop with runClaude mocked, so they see
// exactly what a run sees.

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
}));

// The result claude.ts hands the runner when the CLI stops on --max-turns. The
// error string is verbatim from incidents 20/21/22 in data/friday.db, which
// claude.ts's describeResultFailure() built from the `result` line at the end of
// data/runs/run-79-implement-a1-1788265987435.jsonl.
const TURN_CEILING: ClaudeResult = {
  ok: false,
  resultText: '',
  sessionId: 'sess-implement',
  costUsd: 6.02,
  error: 'error max turns - terminal reason: max_turns - Reached maximum number of turns (100)',
  terminalReason: 'max_turns',
};

const FINISHED: ClaudeResult = {
  ok: true,
  resultText:
    'Wired the last of the frontend and the suite is green.\n' +
    'FRIDAY_STAGE_RESULT {"status":"done","summary":"Implemented the plan; 334/334 tests pass."}',
  sessionId: 'sess-implement',
  costUsd: 2.23,
  error: null,
};

function settled(res: ClaudeResult) {
  return { pid: 1234, outFile: '', promise: Promise.resolve(res), cancel: vi.fn() };
}

// The stage after Implement never settles, so the run parks there and finalize()
// (commit, push, PR) is never reached. What Implement did is already decided.
function pending() {
  return { pid: 1235, outFile: '', promise: new Promise<ClaudeResult>(() => {}), cancel: vi.fn() };
}

// The Feature workflow's implement stage, copied from seed-workflows/feature.yaml
// (retry: 1, maxTurns: 100), followed by the verify stage it really is followed by.
function newFeatureWorkflow(projectId: number): number {
  const def: WorkflowDef = {
    name: 'Feature',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      {
        id: 'implement',
        title: 'Implement',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: ['Read', 'Edit', 'Bash'],
        gate: 'auto',
        retry: 1,
        maxTurns: 100,
        timeoutMin: 30,
        prompt: 'Implement the approved plan from the plan stage.',
      },
      {
        id: 'verify',
        title: 'Verify in browser',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: ['Read', 'Edit', 'Bash'],
        gate: 'auto',
        retry: 0,
        maxTurns: 60,
        timeoutMin: 20,
        prompt: 'Drive the product and attach evidence.',
      },
    ],
  };
  return makeWorkflow(projectId, { definition: def }).id;
}

function implementState(runId: number) {
  const stages = JSON.parse(one<any>('SELECT stages FROM runs WHERE id = ?', runId)!.stages);
  return stages[0] as { status: string; attempts: number; summary: string };
}

beforeEach(() => {
  runClaude.mockReset();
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

test('an implement stage cut off by the turn ceiling is a continuation, not a stage failure', async () => {
  const projectId = makeProject({ dir: 'x' }).id;
  const repoId = makeRepo(projectId).id;
  const taskId = makeTask(projectId, { title: 'Version every task spec change' }).id;
  const workflowId = newFeatureWorkflow(projectId);

  // Exactly the sequence of runs 79, 82 and 83: the ceiling, then a resumed
  // session that finishes the same work.
  runClaude
    .mockReturnValueOnce(settled(TURN_CEILING))
    .mockReturnValueOnce(settled(FINISHED))
    .mockReturnValue(pending());

  const started = runner.startTask(taskId, workflowId, repoId, null);

  await vi.waitFor(() => assert.equal(implementState(started.id).status, 'done', 'the implement stage finished'));
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 3, 'the run moved on to the Test stage'));

  const events = runner.readRunEvents(started.id);
  const incidents = many<any>(`SELECT * FROM incidents WHERE run_id = ?`, started.id);

  // The learning loop is what turned this into a recurring-failure ticket. A turn
  // ceiling is a budget the workflow set, not a mistake the agent made, so it must
  // never reach the incident log - there is no prompt that can fix it, which is
  // why lesson 15 was written twice and helped zero times.
  assert.deepEqual(
    incidents.map(i => `${i.kind}: ${i.symptom}`),
    [],
    'running out of turns must not be recorded as a stage_failed incident',
  );

  // Same contract the rate-limit branch already honours: the platform pushing back
  // does not spend the stage's retry budget. Burning it here means one genuine
  // agent mistake later in the same stage strands the run on a human question.
  assert.equal(
    implementState(started.id).attempts,
    0,
    "hitting the turn ceiling must not consume the stage's retry budget",
  );

  assert.deepEqual(
    events.filter(e => e.type === 'stage_failed').map(e => String((e.error as string | undefined) ?? '')),
    [],
    'the ticket, the board and the postmortem must not be told the stage failed',
  );

  // ...and the human should be able to see why the stage took two agent sessions.
  assert.ok(
    events.some(e => e.type === 'note' && /turn|continu/i.test(String((e.text as string | undefined) ?? ''))),
    'the run log should say the stage was continued past its turn ceiling',
  );
});

test('a stage that hits the turn ceiling twice keeps going instead of stranding the run on a human', async () => {
  const projectId = makeProject({ dir: 'x' }).id;
  const repoId = makeRepo(projectId).id;
  const taskId = makeTask(projectId, { title: 'Version every task spec change' }).id;
  const workflowId = newFeatureWorkflow(projectId);

  // Run 87's shape: the ceiling on attempt 1 and again on attempt 2. With
  // retry: 1 that exhausts the budget, so the run stops and asks a human to
  // "Retry stage" - and the retry then succeeds, because nothing was ever wrong.
  runClaude
    .mockReturnValueOnce(settled(TURN_CEILING))
    .mockReturnValueOnce(settled(TURN_CEILING))
    .mockReturnValueOnce(settled(FINISHED))
    .mockReturnValue(pending());

  const started = runner.startTask(taskId, workflowId, repoId, null);

  await vi.waitFor(() => assert.equal(implementState(started.id).status, 'done', 'the implement stage finished'));

  const questions = many<any>(`SELECT * FROM questions WHERE run_id = ?`, started.id);
  assert.deepEqual(
    questions.map(q => `${q.kind}: ${q.question}`),
    [],
    'a stage still making progress must not be parked on a "Stage failure: retry or abort?" question',
  );
  assert.equal(one<any>('SELECT status FROM runs WHERE id = ?', started.id)!.status, 'running', 'the run keeps moving');
});
