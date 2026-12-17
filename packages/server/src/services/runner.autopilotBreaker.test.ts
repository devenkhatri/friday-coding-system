import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, many, run as dbRun } from '../db.js';
import type { ClaudeResult } from './claude.js';
import type { ProjectRow } from '../db/rows.js';
import type { WorkflowDef } from '../workflow-schema.js';
import * as runner from './runner.js';
import { makeProject, makeRepo, makeTask, makeWorkflow, makeRun, mockClaude } from '../test/fixtures.js';

// docs/autopilot-plan.md, Chunk D, through the runner: a feature past its turn
// cap gets no automatic decision - the gate is parked for a person with the
// reason on a decisions row and the counter agent is never asked - and a counter
// agent's own park is a strike on the circuit breaker's streak.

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
  promise: Promise.resolve({ ok: true, sessionId: 's', costUsd: 0.5, turns: 3, resultText } as ClaudeResult),
});
const isCounter = (opts: { prompt?: string }) => /Friday's counter agent/.test(opts.prompt ?? '');

function setup(caps: { turns?: number } = {}) {
  const project = makeProject({ dir: 'x', autopilot: true, autopilotMaxTurns: caps.turns ?? null });
  const repo = makeRepo(project.id, { name: 'repo', path: '/tmp/repo' });
  const feature = makeTask(project.id, { title: 'Feature', status: 'backlog' });
  const child = makeTask(project.id, { title: 'Add the dropdown', parentId: feature.id });
  const stage = {
    model: 'sonnet',
    permissionMode: 'acceptEdits',
    allowedTools: ['Read'],
    gate: 'auto',
    retry: 0,
    maxTurns: 100,
    timeoutMin: 5,
  };
  const def = {
    name: 'Feature',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      { ...stage, id: 'plan', title: 'Plan', gate: 'human', prompt: 'plan it' },
      { ...stage, id: 'implement', title: 'Implement', prompt: 'implement it' },
    ],
  };
  const workflow = makeWorkflow(project.id, { definition: def as unknown as WorkflowDef });
  return { project, repo, feature, child, workflow };
}

const decisionsOf = (taskId: number) =>
  many<{ kind: string; verdict: string; reasoning: string }>(
    'SELECT kind, verdict, reasoning FROM decisions WHERE task_id = ? ORDER BY id',
    taskId,
  );
const runStatus = (runId: number) => one<{ status: string }>('SELECT status FROM runs WHERE id = ?', runId)!.status;

beforeEach(() => {
  runClaude.mockReset();
  for (const t of ['decisions', 'questions', 'runs', 'task_activity', 'tasks', 'workflows', 'repos', 'projects'])
    dbRun(`DELETE FROM ${t}`);
});

test('a feature at its turn cap parks the gate with the reason and never asks the counter agent', async () => {
  const { project, repo, feature, child, workflow } = setup({ turns: 10 });
  const sibling = makeTask(project.id, { parentId: feature.id });
  makeRun(sibling.id, project.id, repo.id, { turns: 10 });
  const counterCalls: number[] = [];
  runClaude.mockImplementation((opts: { prompt?: string }) => {
    if (isCounter(opts)) counterCalls.push(1);
    return reply('Planned.\nFRIDAY_STAGE_RESULT {"status":"done","summary":"Planned."}');
  });

  const started = runner.startTask(child.id, workflow.id, repo.id, null);
  await vi.waitFor(() => assert.equal(decisionsOf(child.id).length, 1));

  const [d] = decisionsOf(child.id);
  assert.equal(d.kind, 'gate');
  assert.equal(d.verdict, 'park');
  assert.match(d.reasoning, /used \d+ of its 10 agent turns/);
  assert.equal(counterCalls.length, 0);
  assert.equal(runStatus(started.id), 'waiting', 'the gate is left standing for a person');
  const strikes = JSON.parse(one<ProjectRow>('SELECT * FROM projects WHERE id = ?', project.id)!.autopilot_streak);
  assert.deepEqual(strikes, [], 'a budget park is not the counter agent failing');
});

test('a run charges the turns its worker used, so a feature can reach its cap', async () => {
  const { repo, child, workflow } = setup();
  runClaude.mockImplementation(() => reply('Planned.\nFRIDAY_STAGE_RESULT {"status":"done","summary":"Planned."}'));
  const started = runner.startTask(child.id, workflow.id, repo.id, null);
  await vi.waitFor(() => assert.equal(runStatus(started.id), 'waiting'));
  // Three from the plan stage's worker and three from the counter agent that was asked about its gate.
  await vi.waitFor(() =>
    assert.equal(one<{ turns: number }>('SELECT turns FROM runs WHERE id = ?', started.id)!.turns, 6),
  );
});

test('a counter agent that parks is a strike; a third distinct one pauses the project', async () => {
  const { project, repo, feature, child, workflow } = setup();
  const decision = 'Thought.\nFRIDAY_DECISION {"verdict":"park","reasoning":"Unsure."}';
  runClaude.mockImplementation((opts: { prompt?: string }) =>
    reply(isCounter(opts) ? decision : 'Planned.\nFRIDAY_STAGE_RESULT {"status":"done","summary":"Planned."}'),
  );
  const others = [1, 2].map(() => makeTask(project.id, { parentId: feature.id }));
  const strikes = () =>
    JSON.parse(one<ProjectRow>('SELECT * FROM projects WHERE id = ?', project.id)!.autopilot_streak) as number[];

  for (const [i, t] of [child, ...others].entries()) {
    runner.startTask(t.id, workflow.id, repo.id, null);
    await vi.waitFor(() =>
      assert.ok(
        i === 2
          ? one<ProjectRow>('SELECT * FROM projects WHERE id = ?', project.id)!.autopilot_paused_reason
          : strikes().includes(t.id),
      ),
    );
  }
  const paused = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', project.id)!;
  assert.match(paused.autopilot_paused_reason ?? '', /3 tasks in a row/);
});
