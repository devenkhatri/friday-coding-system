import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { one, run as dbRun } from '../db.js';
import type { ClaudeResult } from './claude.js';
import { normalizeWorkflow } from '../workflow-schema.js';
import { setLadder } from './modelLadder.js';
import * as runner from './runner.js';
import {
  makeProject as newProject,
  makeRepo as newRepo,
  makeTask as newTask,
  makeWorkflow as makeWorkflowRow,
  mockClaude,
} from '../test/fixtures.js';

// The model ladder at run time (docs/workflow-simplification-plan.md, Phase 3).
// A stage that names a rung instead of a model resolves both its model and its
// effort from the project's ladder as it starts, so a change in Settings reaches
// the next stage to begin without a workflow edit. What matters here: the rung
// reaches the CLI, the stage's own effort still wins over the rung's, a failed
// check round's escalation still wins over both, and a judge with no model of
// its own follows what its stage resolved to.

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
  workingDiffVsBase: async () => ({ diff: '+++ b/src/a.ts\n+export const a = 1;\n', untracked: [] }),
}));

function deferred<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

const makeProject = (): number => newProject({ dir: 'x' }).id;
const makeRepo = (projectId: number): number => newRepo(projectId, { name: 'repo', path: '/tmp/repo' }).id;
const makeTask = (projectId: number): number => newTask(projectId, { title: 'Add the dropdown' }).id;

// The stage under test, then a trailing stage whose agent stays in flight for
// the life of the test so the run never reaches finalize() and touches git.
function makeWorkflow(projectId: number, stage: Record<string, unknown>): number {
  const def = normalizeWorkflow({
    name: 'Feature',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      { id: 'implement', title: 'Implement', prompt: 'implement it', maxTurns: 100, timeoutMin: 5, ...stage },
      { id: 'sync', title: 'Sync with main', prompt: 'sync it' },
    ],
  });
  return makeWorkflowRow(projectId, { definition: def }).id;
}

const workerDone = (summary: string) => () => ({
  pid: 11,
  outFile: 'x',
  cancel: vi.fn(),
  promise: Promise.resolve({
    ok: true,
    sessionId: 'sess-impl',
    costUsd: 0.5,
    resultText: `${summary}\nFRIDAY_STAGE_RESULT {"status":"done","summary":"${summary}"}`,
  } as ClaudeResult),
});

// The first worker turn also creates the worktree directory, so anything the
// stage runs afterwards has somewhere to run.
const firstWorker = (summary: string) => () => {
  const r = one<{ worktree: string }>('SELECT worktree FROM runs ORDER BY id DESC LIMIT 1');
  if (r) fs.mkdirSync(r.worktree, { recursive: true });
  return workerDone(summary)();
};

const judgeSays = (marker: string) => () => ({
  pid: 22,
  outFile: 'x',
  cancel: vi.fn(),
  promise: Promise.resolve({
    ok: true,
    sessionId: 'sess-judge',
    costUsd: 0.25,
    resultText: `Looked at it.\n${marker}`,
  } as ClaudeResult),
});

const parked = () => ({ pid: 33, outFile: 'x', cancel: vi.fn(), promise: deferred<ClaudeResult>() });

const stagesOf = (runId: number) =>
  JSON.parse(one<{ stages: string }>('SELECT stages FROM runs WHERE id = ?', runId)!.stages);
const settled = (runId: number) =>
  vi.waitFor(
    () => {
      const s = stagesOf(runId)[0];
      assert.ok(['done', 'failed', 'waiting'].includes(s.status), `the stage has settled (still "${s.status}")`);
    },
    { timeout: 20_000 },
  );

const FAIL_ONCE =
  'FRIDAY_CHECK_RESULT {"verdict":"fail","summary":"Sign out is missing.","findings":[{"file":"src/a.ts","line":12,"issue":"no Sign out","expected":"a Sign out item"}]}';
const PASSES = 'FRIDAY_CHECK_RESULT {"verdict":"pass","summary":"Good."}';

const clearLadders = () => dbRun(`DELETE FROM settings WHERE key LIKE 'model_ladder:%'`);

beforeEach(() => {
  runClaude.mockReset();
  clearLadders();
  for (const t of ['incidents', 'lessons', 'questions', 'runs', 'tasks', 'task_activity', 'repos', 'workflows'])
    dbRun(`DELETE FROM ${t}`);
});
afterEach(clearLadders);

test("a stage with a rung runs on the ladder's model and effort, and says so on the timeline", async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, { rung: 'think' });

  runClaude.mockImplementationOnce(firstWorker('Planned it.')).mockImplementation(parked);
  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const first = runClaude.mock.calls[0][0];
  const start = runner.readRunEvents(started.id).find(e => e.type === 'stage_start')!;
  assert.deepEqual(
    { model: first.model, effort: first.effort, event: [start.model, start.effort, start.rung] },
    // The default ladder's think rung, since this project never chose one.
    { model: 'claude-fable-5-1', effort: 'high', event: ['claude-fable-5-1', 'high', 'think'] },
  );
  // The stage row shows what it actually ran as, not the schema's placeholder.
  assert.equal(stagesOf(started.id)[0].model, 'claude-fable-5-1');
});

test("the project's own ladder wins, and a stage's own effort wins over the rung's", async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  setLadder(projectId, { build: { model: 'claude-opus-4-8', effort: 'medium' } });
  const workflowId = makeWorkflow(projectId, { rung: 'build', effort: 'max' });

  runClaude.mockImplementationOnce(firstWorker('Built it.')).mockImplementation(parked);
  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const first = runClaude.mock.calls[0][0];
  assert.deepEqual([first.model, first.effort], ['claude-opus-4-8', 'max']);
});

test("a failed check round's escalation still wins over the rung on the retry", async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, {
    rung: 'mechanical',
    check: { judge: { prompt: 'judge it' }, rounds: 3, escalate: { model: 'opus', effort: 'high' } },
  });

  runClaude
    .mockImplementationOnce(firstWorker('Added the dropdown.'))
    .mockImplementationOnce(judgeSays(FAIL_ONCE))
    .mockImplementationOnce(workerDone('Added Sign out.'))
    .mockImplementationOnce(judgeSays(PASSES))
    .mockImplementation(parked);

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const first = runClaude.mock.calls[0][0];
  const judge = runClaude.mock.calls[1][0];
  const revise = runClaude.mock.calls[2][0];
  assert.deepEqual(
    {
      firstRound: [first.model, first.effort],
      // A judge that named no model of its own follows what its stage resolved
      // to, not the placeholder model the schema wrote into the definition.
      judge: judge.model,
      secondRound: [revise.model, revise.effort],
      told: /^This round you are running on opus, at high effort,/.test(revise.prompt),
      status: stagesOf(started.id)[0].status,
    },
    {
      firstRound: ['sonnet', 'medium'],
      judge: 'sonnet',
      secondRound: ['opus', 'high'],
      told: true,
      status: 'done',
    },
  );
});

// The task's effort level shifts the rung (docs/workflow-simplification-plan.md,
// "The effort level shifts the rung"). A light task drops a step, a deep task
// climbs one, the mechanical rung never moves, and nothing above `think` exists
// so a deep task on `think` raises the effort instead.

const taskAt = (projectId: number, effortLevel: string): number =>
  newTask(projectId, { title: 'Add the dropdown', effortLevel }).id;

test("a deep task's build stage climbs to the think rung", async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = taskAt(projectId, 'deep');
  const workflowId = makeWorkflow(projectId, { rung: 'build' });

  runClaude.mockImplementationOnce(firstWorker('Built it.')).mockImplementation(parked);
  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const first = runClaude.mock.calls[0][0];
  const start = runner.readRunEvents(started.id).find(e => e.type === 'stage_start')!;
  assert.deepEqual(
    { model: first.model, effort: first.effort, level: start.effort_level, rung: start.rung },
    // The default ladder's think rung, reached from build. The rung on the event
    // is still the one the workflow named - what changed is what it resolved to.
    { model: 'claude-fable-5-1', effort: 'high', level: 'deep', rung: 'build' },
  );
});

test("a light task's build stage drops to the mechanical rung, and a mechanical stage never moves", async () => {
  // A project each: two workflows in one project cannot share a name.
  const buildProject = makeProject();
  const choreProject = makeProject();
  const build = makeWorkflow(buildProject, { rung: 'build' });
  const mechanical = makeWorkflow(choreProject, { rung: 'mechanical' });

  runClaude.mockImplementationOnce(firstWorker('Built it.')).mockImplementation(parked);
  const light = runner.startTask(taskAt(buildProject, 'light'), build, makeRepo(buildProject), null);
  await settled(light.id);
  const onBuild = runClaude.mock.calls[0][0];

  runClaude.mockReset();
  runClaude.mockImplementationOnce(firstWorker('Merged it.')).mockImplementation(parked);
  const chore = runner.startTask(taskAt(choreProject, 'light'), mechanical, makeRepo(choreProject), null);
  await settled(chore.id);
  const onMechanical = runClaude.mock.calls[0][0];

  assert.deepEqual(
    { build: [onBuild.model, onBuild.effort], mechanical: [onMechanical.model, onMechanical.effort] },
    { build: ['sonnet', 'medium'], mechanical: ['sonnet', 'medium'] },
  );
});

test('a deep task on the top rung raises the effort instead, and a standard task changes nothing', async () => {
  const deepProject = makeProject();
  const standardProject = makeProject();
  const deepThink = makeWorkflow(deepProject, { rung: 'think' });
  const standardThink = makeWorkflow(standardProject, { rung: 'think' });

  runClaude.mockImplementationOnce(firstWorker('Planned it.')).mockImplementation(parked);
  const deep = runner.startTask(taskAt(deepProject, 'deep'), deepThink, makeRepo(deepProject), null);
  await settled(deep.id);
  const onDeep = runClaude.mock.calls[0][0];

  runClaude.mockReset();
  runClaude.mockImplementationOnce(firstWorker('Planned it.')).mockImplementation(parked);
  const standard = runner.startTask(
    taskAt(standardProject, 'standard'),
    standardThink,
    makeRepo(standardProject),
    null,
  );
  await settled(standard.id);
  const onStandard = runClaude.mock.calls[0][0];

  assert.deepEqual(
    { deep: [onDeep.model, onDeep.effort], standard: [onStandard.model, onStandard.effort] },
    // think is the top rung, so deep buys one step of effort - not a fourth rung.
    { deep: ['claude-fable-5-1', 'xhigh'], standard: ['claude-fable-5-1', 'high'] },
  );
});
