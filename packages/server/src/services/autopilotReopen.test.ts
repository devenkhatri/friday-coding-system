import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, many, run as dbRun } from '../db.js';
import type { ClaudeResult } from './claude.js';
import type { WorkflowDef } from '../workflow-schema.js';
import * as runner from './runner.js';
import { reopenDecision, reopenable } from './autopilotReopen.js';
import {
  makeDecision,
  makeProject as newProject,
  makeRepo as newRepo,
  makeTask as newTask,
  makeWorkflow as makeWorkflowRow,
  makeQuestion,
  makeRun,
  mockClaude,
} from '../test/fixtures.js';

// docs/autopilot-plan.md, Chunk G3: a person takes back a call the counter agent
// made. The stage runs again and the question it asks the second time is theirs.

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

vi.mock('./gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: async () => 'created',
  hasRemote: async () => false,
  branchExists: async () => true,
  workingDiffVsBase: async () => ({ diff: '+++ b/src/a.ts\n+export const a = 1;\n', untracked: [] }),
}));

type Handle = { pid: number; outFile: string; cancel: ReturnType<typeof vi.fn>; promise: Promise<ClaudeResult> };
const reply = (resultText: string): Handle => ({
  pid: 11,
  outFile: 'x',
  cancel: vi.fn(),
  promise: Promise.resolve({ ok: true, sessionId: 'sess', costUsd: 0.5, resultText } as ClaudeResult),
});
const hang = (): Handle => ({ pid: 33, outFile: 'x', cancel: vi.fn(), promise: new Promise<ClaudeResult>(() => {}) });
const done = (summary: string) => reply(`${summary}\nFRIDAY_STAGE_RESULT {"status":"done","summary":"${summary}"}`);
const decision = (v: Record<string, unknown>) => reply(`Thought.\nFRIDAY_DECISION ${JSON.stringify(v)}`);
const isCounter = (opts: { prompt?: string }) => /Friday's counter agent/.test(opts.prompt ?? '');

const stage = (extra: Record<string, unknown>) => ({
  model: 'sonnet',
  permissionMode: 'acceptEdits',
  allowedTools: ['Read', 'Edit'],
  gate: 'auto',
  retry: 0,
  maxTurns: 100,
  timeoutMin: 5,
  ...extra,
});

beforeEach(() => {
  runClaude.mockReset();
  for (const t of ['decisions', 'questions', 'runs', 'task_activity', 'tasks', 'workflows', 'repos', 'projects'])
    dbRun(`DELETE FROM ${t}`);
});

test('reopening a gate the counter agent approved reruns the stage and leaves the new question with the person', async () => {
  const project = newProject({ dir: 'x' });
  const repo = newRepo(project.id, { name: 'repo', path: '/tmp/repo' });
  const task = newTask(project.id, { title: 'Add the dropdown', autopilot: true });
  const workflow = makeWorkflowRow(project.id, {
    definition: {
      name: 'Feature',
      description: '',
      finalize: { commit: true, pr: 'auto' },
      reflection: false,
      stages: [
        stage({ id: 'plan', title: 'Plan', gate: 'human', prompt: 'plan it' }),
        stage({ id: 'implement', title: 'Implement', prompt: 'implement it' }),
      ],
    } as unknown as WorkflowDef,
  });
  const workerQueue = [() => done('Planned v1.'), hang, () => done('Planned v2.'), hang];
  const counterQueue = [() => decision({ verdict: 'approve', reasoning: 'The plan matches the ticket.' })];
  runClaude.mockImplementation((opts: { prompt?: string }) => {
    const next = (isCounter(opts) ? counterQueue : workerQueue).shift();
    if (!next) throw new Error('no scripted reply left');
    return next();
  });

  const started = runner.startTask(task.id, workflow.id, repo.id, null);
  const decisionRows = () => many<any>('SELECT * FROM decisions WHERE task_id = ? ORDER BY id', task.id);
  await vi.waitFor(() => assert.equal(workerQueue.length, 2, 'implement started after the agent approved the gate'));
  const first = decisionRows()[0];
  assert.equal(first.verdict, 'approve');

  // Running: nothing to rerun beneath a live stage.
  await assert.rejects(() => reopenDecision(first.id, 1), /stop this run/);
  assert.equal(decisionRows()[0].reopened_at, null, 'a refused reopen leaves no mark');

  runner.cancelRun(started.id);
  await reopenDecision(first.id, 1);

  // The plan ran again, and this time its gate waits for a person.
  await vi.waitFor(() => assert.equal(one<any>('SELECT status FROM runs WHERE id = ?', started.id).status, 'waiting'));
  const open = many<any>('SELECT * FROM questions WHERE run_id = ? AND answer IS NULL', started.id);
  assert.equal(open.length, 1);
  assert.equal(open[0].stage_id, 'plan');
  await new Promise(r => setImmediate(r));
  assert.equal(counterQueue.length, 0, 'the counter agent was asked once, for the call that was taken back');
  assert.equal(decisionRows().length, 1, 'no second decision was opened on the reopened question');
  assert.ok(decisionRows()[0].reopened_at);
  assert.equal(
    many<any>(`SELECT id FROM task_activity WHERE task_id = ? AND type = 'autopilot_reopened'`, task.id).length,
    1,
  );

  // Once reopened it cannot be reopened again.
  await assert.rejects(() => reopenDecision(first.id, 1), /cannot be reopened/);
});

test('only a settled gate, question or check that has not been reopened is reopenable', () => {
  const base = { kind: 'gate', verdict: 'approve', reopened_at: null, question_id: 1, run_id: 1 };
  assert.equal(reopenable(base), true);
  assert.equal(reopenable({ ...base, kind: 'check', verdict: 'guide' }), true);
  assert.equal(reopenable({ ...base, kind: 'question', verdict: 'answer' }), true);
  assert.equal(reopenable({ ...base, verdict: 'park' }), false, 'a park is already the person’s');
  assert.equal(reopenable({ ...base, verdict: 'pending' }), false);
  assert.equal(reopenable({ ...base, kind: 'merge', verdict: 'merge' }), false, 'a merge cannot be rerun');
  assert.equal(reopenable({ ...base, kind: 'proposal' }), false);
  assert.equal(reopenable({ ...base, reopened_at: '2026-09-30T00:00:00Z' }), false);
  assert.equal(reopenable({ ...base, question_id: null }), false);
});

test('a decision whose question is gone cannot be reopened', async () => {
  const project = newProject({ dir: 'x' });
  const repo = newRepo(project.id, { name: 'repo', path: '/tmp/repo' });
  const task = newTask(project.id);
  const r = makeRun(task.id, project.id, repo.id, { status: 'done' });
  const q = makeQuestion(task.id, r.id, { answer: 'Approve and continue' });
  const d = makeDecision(project.id, task.id, { runId: r.id, questionId: q.id });
  dbRun('DELETE FROM questions WHERE id = ?', q.id);
  await assert.rejects(() => reopenDecision(d.id, 1), /cannot be reopened|no longer exists/);
  await assert.rejects(() => reopenDecision(999999, 1), /not found/);
});
