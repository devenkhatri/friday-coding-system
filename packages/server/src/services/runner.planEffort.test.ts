import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, many, run as dbRun } from '../db.js';
import type { ClaudeResult } from './claude.js';
import { normalizeWorkflow } from '../workflow-schema.js';
import * as runner from './runner.js';
import { planEffortFrom } from './runner/planEffort.js';
import {
  makeOwner,
  makeProject,
  makeRepo,
  makeTask,
  makeWorkflow as makeWorkflowRow,
  mockClaude,
} from '../test/fixtures.js';

// The plan stage's "Effort:" line, and what approving the plan does with it
// (docs/workflow-simplification-plan.md, Phase 3). The planner has read the
// repository, so it is the most reliable of the three sources of a task's effort
// level: an approved plan that disagrees with the task wins, says why on the
// task's activity trail, and the stage that starts next runs on the shifted rung.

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

function deferred<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

function planWorkflow(projectId: number): number {
  const def = normalizeWorkflow({
    name: 'Feature',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      { id: 'plan', title: 'Plan', prompt: 'plan it', rung: 'think', gate: 'human', maxTurns: 40, timeoutMin: 25 },
      { id: 'implement', title: 'Implement', prompt: 'implement it', rung: 'build', maxTurns: 100, timeoutMin: 30 },
    ],
  });
  return makeWorkflowRow(projectId, { name: 'Feature', definition: def }).id;
}

// The overview block a plan stage is asked to lead with, with an Effort line.
const planWith = (effort: string): string =>
  [
    '```overview',
    'Headline: Rework the scheduler',
    'Goal: pick the next task without a full table scan',
    'What changes: the queue, the sweep, the board',
    'Key decisions: keep the existing column',
    'Risks: a stuck task if the sweep misses',
    'How it will be checked: the suite, plus a run on a copy',
    `Effort: ${effort}`,
    '```',
    '',
    'The long version follows.',
    'FRIDAY_STAGE_RESULT {"status":"done","summary":"Plan ready."}',
  ].join('\n');

const planStage = (text: string) => ({
  pid: 11,
  outFile: 'x',
  cancel: vi.fn(),
  promise: Promise.resolve({ ok: true, sessionId: 's1', costUsd: 0, resultText: text } as ClaudeResult),
});
const parked = () => ({ pid: 22, outFile: 'x', cancel: vi.fn(), promise: deferred<ClaudeResult>() });

const effortOf = (taskId: number) =>
  one<{ effort_level: string }>('SELECT effort_level FROM tasks WHERE id = ?', taskId)!.effort_level;

const effortActivity = (taskId: number) =>
  many<{ data: string }>(
    `SELECT data FROM task_activity WHERE task_id = ? AND type = 'effort_level_changed'`,
    taskId,
  ).map(a => JSON.parse(a.data) as { from: string; to: string; reason: string; source: string });

beforeEach(() => {
  runClaude.mockReset();
  dbRun(`DELETE FROM settings WHERE key LIKE 'model_ladder:%'`);
  for (const t of ['incidents', 'lessons', 'questions', 'runs', 'tasks', 'task_activity', 'repos', 'workflows'])
    dbRun(`DELETE FROM ${t}`);
});

test('the Effort line is read out of the overview block, and only when it names one of the three', () => {
  assert.deepEqual(
    {
      withReason: planEffortFrom(planWith('deep - three subsystems change')),
      bare: planEffortFrom(planWith('light')),
      junk: planEffortFrom(planWith('enormous - very big')),
      absent: planEffortFrom('No overview here at all.'),
    },
    {
      withReason: { level: 'deep', reason: 'three subsystems change' },
      bare: { level: 'light', reason: '' },
      junk: null,
      absent: null,
    },
  );
});

test('approving a plan whose Effort differs writes it onto the task, says why, and shifts the next stage', async () => {
  const owner = makeOwner();
  const projectId = makeProject({ dir: 'x', owner: owner.id }).id;
  const repoId = makeRepo(projectId).id;
  const taskId = makeTask(projectId, { title: 'Rework the scheduler' }).id;
  const workflowId = planWorkflow(projectId);

  runClaude
    .mockImplementationOnce(() => planStage(planWith('deep - it spans the queue, the sweep and the board')))
    .mockImplementation(parked);

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() =>
    assert.equal(one<{ status: string }>('SELECT status FROM runs WHERE id = ?', started.id)!.status, 'waiting'),
  );

  const gate = one<{ id: number }>(`SELECT id FROM questions WHERE run_id = ? AND kind = 'gate'`, started.id)!;
  assert.equal(effortOf(taskId), 'standard', 'the plan does not move the level until it is approved');

  runner.answerQuestion(gate.id, 'Approve and continue', owner.id);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'the implement stage started'));

  assert.deepEqual(
    {
      level: effortOf(taskId),
      trail: effortActivity(taskId),
      // build shifted up to think by the level the plan just set.
      implement: [runClaude.mock.calls[1][0].model, runClaude.mock.calls[1][0].effort],
    },
    {
      level: 'deep',
      trail: [
        {
          from: 'standard',
          to: 'deep',
          reason: 'it spans the queue, the sweep and the board',
          source: 'plan',
        },
      ],
      implement: ['claude-fable-5-1', 'high'],
    },
  );
});

test('a plan whose Effort matches the task changes nothing and writes no line', async () => {
  const owner = makeOwner();
  const projectId = makeProject({ dir: 'x', owner: owner.id }).id;
  const repoId = makeRepo(projectId).id;
  const taskId = makeTask(projectId, { title: 'Fix the typo', effortLevel: 'light' }).id;
  const workflowId = planWorkflow(projectId);

  runClaude.mockImplementationOnce(() => planStage(planWith('light - one line of copy'))).mockImplementation(parked);

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() =>
    assert.equal(one<{ status: string }>('SELECT status FROM runs WHERE id = ?', started.id)!.status, 'waiting'),
  );
  const gate = one<{ id: number }>(`SELECT id FROM questions WHERE run_id = ? AND kind = 'gate'`, started.id)!;
  runner.answerQuestion(gate.id, 'Approve and continue', owner.id);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'the implement stage started'));

  assert.deepEqual({ level: effortOf(taskId), trail: effortActivity(taskId) }, { level: 'light', trail: [] });
});
