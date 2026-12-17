import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, many, run as dbRun } from '../db.js';
import type { ClaudeResult } from './claude.js';
import type { TaskProposalRow, TaskRow } from '../db/rows.js';
import type { WorkflowDef } from '../workflow-schema.js';
import * as runner from './runner.js';
import * as proposals from './proposals.js';
import { releaseBlockedRuns } from './runner/proposalPark.js';
import { recoverPendingProposals } from './proposalCounter.js';
import {
  makeProject as newProject,
  makeProposal,
  makeRepo as newRepo,
  makeRun,
  makeTask as newTask,
  makeUser,
  makeWorkflow as makeWorkflowRow,
  mockClaude,
} from '../test/fixtures.js';

// Chunk E of docs/autopilot-plan.md: any stage may propose tasks through a
// `proposals` list in its FRIDAY_STAGE_RESULT. They land as pending rows under
// the task's umbrella (made around a plain task on its first proposal); a person
// decides them, or - when Autopilot drives the task - the counter_proposals
// agent does, through the same accept path. Driven like runner.autopilot.test.ts:
// mock the CLI, tell each call's role apart by its prompt, and poll with waitFor.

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
  workingDiffVsBase: async () => ({ diff: '', untracked: [] }),
}));

type Handle = { pid: number; outFile: string; cancel: ReturnType<typeof vi.fn>; promise: Promise<ClaudeResult> };
const reply = (resultText: string): Handle => ({
  pid: 11,
  outFile: 'x',
  cancel: vi.fn(),
  promise: Promise.resolve({ ok: true, sessionId: 'sess', costUsd: 0.5, resultText } as ClaudeResult),
});
const parked = (): Handle => ({ pid: 33, outFile: 'x', cancel: vi.fn(), promise: new Promise<ClaudeResult>(() => {}) });
const stageResult = (extra: Record<string, unknown> = {}): Handle =>
  reply(`Did it.\nFRIDAY_STAGE_RESULT ${JSON.stringify({ status: 'done', summary: 'Did the work.', ...extra })}`);
const verdicts = (v: Record<string, unknown>[]): Handle =>
  reply(`Weighed them.\nFRIDAY_DECISION ${JSON.stringify({ verdicts: v })}`);

const isCounter = (opts: { prompt?: string }) => /Friday's counter agent for proposed tasks/.test(opts.prompt ?? '');

function script(roles: { worker: (() => Handle)[]; counter?: (() => Handle)[] }) {
  const queues = { worker: [...roles.worker], counter: [...(roles.counter ?? [])] };
  const calls: { role: 'worker' | 'counter'; prompt: string; model?: string; effort?: string }[] = [];
  runClaude.mockImplementation((opts: { prompt?: string; model?: string; effort?: string }) => {
    const role = isCounter(opts) ? 'counter' : 'worker';
    calls.push({ role, prompt: opts.prompt ?? '', model: opts.model, effort: opts.effort });
    const next = queues[role].shift();
    if (!next) throw new Error(`no scripted ${role} reply left (call ${calls.length})`);
    return next();
  });
  return { calls, ofRole: (role: 'worker' | 'counter') => calls.filter(c => c.role === role) };
}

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

// Two stages: the first is where proposals are made; the second never finishes,
// so the run never reaches finalize() and touches git.
function makeWorkflow(projectId: number, firstGate: 'auto' | 'human' = 'auto'): number {
  const def = {
    name: 'Feature',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      stage({ id: 'implement', title: 'Implement', gate: firstGate, prompt: 'implement it' }),
      stage({ id: 'ship', title: 'Ship', prompt: 'ship it' }),
    ],
  };
  return makeWorkflowRow(projectId, { definition: def as unknown as WorkflowDef }).id;
}

const taskRow = (id: number): TaskRow => one<TaskRow>('SELECT * FROM tasks WHERE id = ?', id)!;
const rows = (): TaskProposalRow[] => many<TaskProposalRow>('SELECT * FROM task_proposals ORDER BY id');
const runStatus = (runId: number) => one<{ status: string }>('SELECT status FROM runs WHERE id = ?', runId)!.status;
const decisions = () =>
  many<{ kind: string; verdict: string; answer: string | null; task_id: number }>(
    'SELECT kind, verdict, answer, task_id FROM decisions ORDER BY id',
  );
const settled = () => decisions().length > 0 && decisions().every(d => d.verdict !== 'pending');

// One project, one repo, one workflow, one task: the ordinary starting point.
function setup(opts: { autopilot?: boolean; gate?: 'auto' | 'human' } = {}) {
  const project = newProject({ dir: 'x' });
  const repo = newRepo(project.id, { name: 'repo', path: '/tmp/repo' });
  const task = newTask(project.id, { title: 'Add the dropdown', autopilot: opts.autopilot });
  const workflowId = makeWorkflow(project.id, opts.gate);
  return { projectId: project.id, repoId: repo.id, taskId: task.id, workflowId };
}

beforeEach(() => {
  runClaude.mockReset();
  for (const t of [
    'task_proposals',
    'decisions',
    'questions',
    'runs',
    'comments',
    'task_deps',
    'task_activity',
    'tasks',
    'workflows',
    'repos',
    'projects',
  ])
    dbRun(`DELETE FROM ${t}`);
});

test('a stage result with proposals records pending rows, makes an umbrella around a plain task, caps at six and carries on', async () => {
  const { taskId, workflowId, repoId } = setup();
  const seven: Record<string, unknown>[] = Array.from({ length: 7 }, (_, i) => ({
    title: `Proposal ${i}`,
    description: `Why ${i}`,
  }));
  seven[1] = { ...seven[1], depends_on: [0, 'nonsense', 5, '#999'] };
  const s = script({
    worker: [
      () =>
        stageResult({
          proposals: seven,
          proposed_task: { title: 'Follow up on the cache', description: 'Later.' },
        }),
      parked,
    ],
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() =>
    assert.equal(s.ofRole('worker').length, 2, 'a proposal that does not block lets the run carry on'),
  );

  const umbrellaId = taskRow(taskId).parent_id!;
  assert.ok(umbrellaId, 'the task now has an umbrella');
  const umbrella = taskRow(umbrellaId);
  assert.deepEqual([umbrella.title, umbrella.parent_id], ['Add the dropdown', null]);
  const stageRows = rows().filter(r => r.source === 'stage');
  assert.equal(stageRows.length, 6, 'at most six are read from one result');
  assert.deepEqual(
    stageRows.map(r => [r.status, r.umbrella_id, r.source_task_id, r.source_run_id, r.source_stage_id]),
    stageRows.map(() => ['pending', umbrellaId, taskId, started.id, 'implement']),
  );
  // Position 5 is not earlier than 1, so it is dropped; #999 is kept until accept checks it is a sibling.
  assert.deepEqual(JSON.parse(stageRows[1].depends_on), [`proposal:${stageRows[0].id}`, 999]);
  assert.equal(
    many('SELECT 1 FROM tasks WHERE parent_id = ?', umbrellaId).length,
    1,
    'nothing is created until a proposal is accepted',
  );
  assert.deepEqual(
    rows()
      .filter(r => r.source === 'follow_up')
      .map(r => [r.title, r.status, r.created_task_id]),
    [['Follow up on the cache', 'accepted', null]],
  );
  const comment = one<{ body: string }>(
    `SELECT body FROM comments WHERE task_id = ? AND kind = 'friday' AND body LIKE '%proposed%' ORDER BY id DESC LIMIT 1`,
    umbrellaId,
  )!;
  assert.match(comment.body, /proposed 6 tasks/);
  assert.equal(s.ofRole('counter').length, 0, 'with Autopilot off nobody but a person decides');
});

test('a proposal that blocks its proposer parks the run on a proposal question until the new task is done', async () => {
  const { taskId, workflowId, repoId } = setup();
  const s = script({
    worker: [() => stageResult({ proposals: [{ title: 'Add the migration', blocks_me: true }] }), parked],
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(runStatus(started.id), 'waiting'));
  const q = one<{ id: number; kind: string }>('SELECT * FROM questions WHERE run_id = ?', started.id)!;
  assert.equal(q.kind, 'proposal');
  assert.equal(s.ofRole('worker').length, 1, 'the next stage has not started');

  const proposal = rows()[0];
  const accepted = proposals.accept(proposal.id, { userId: makeUser().id, via: 'person' });
  const created = accepted.created_task_id!;
  assert.deepEqual(
    [taskRow(created).status, taskRow(created).parent_id],
    ['ready', proposal.umbrella_id],
    'accepted through createTask, ready, beside the proposer',
  );
  assert.deepEqual(
    many<{ task_id: number; depends_on_id: number }>('SELECT task_id, depends_on_id FROM task_deps').map(d => ({
      ...d,
    })),
    [{ task_id: taskId, depends_on_id: created }],
    'the proposer now waits on the new task',
  );
  releaseBlockedRuns();
  assert.equal(runStatus(started.id), 'waiting', 'the new task is not done yet');

  dbRun(`UPDATE tasks SET status = 'done' WHERE id = ?`, created);
  releaseBlockedRuns();
  await vi.waitFor(() => assert.equal(s.ofRole('worker').length, 2, 'the run carried on once the task was done'));
  assert.notEqual(one<{ answer: string | null }>('SELECT answer FROM questions WHERE id = ?', q.id)!.answer, null);
});

test('rejecting a blocking proposal resumes the run at once, through the stage gate when it has one', async () => {
  const { taskId, workflowId, repoId } = setup({ gate: 'human' });
  const s = script({
    worker: [() => stageResult({ proposals: [{ title: 'Optional polish', blocks_me: true }] }), parked],
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(runStatus(started.id), 'waiting'));
  proposals.reject(rows()[0].id, { userId: null, via: 'person' }, 'Not needed.');

  await vi.waitFor(() =>
    assert.deepEqual(
      many<{ kind: string }>('SELECT kind FROM questions WHERE run_id = ? ORDER BY id', started.id).map(q => q.kind),
      ['proposal', 'gate'],
    ),
  );
  assert.equal(s.ofRole('worker').length, 1, 'the human gate of the finished stage still stands in the way');
  assert.deepEqual([rows()[0].status, rows()[0].reason, rows()[0].decided_via], ['rejected', 'Not needed.', 'person']);
});

test('under Autopilot the counter agent accepts, rejects and merges, each a proposal decision', async () => {
  const { projectId, taskId, workflowId, repoId } = setup({ autopilot: true });
  // An existing umbrella with a sibling the third proposal duplicates.
  const umbrella = newTask(projectId, { title: 'The feature' });
  dbRun('UPDATE tasks SET parent_id = ? WHERE id = ?', umbrella.id, taskId);
  const sibling = newTask(projectId, { title: 'Add the CSV endpoint', parentId: umbrella.id });
  const s = script({
    worker: [
      () =>
        stageResult({
          proposals: [
            { title: 'Add the retry helper', description: 'Needed by the dropdown.' },
            { title: 'Rewrite the whole app', description: 'Would be tidier.' },
            { title: 'CSV endpoint again', description: 'Export as CSV.' },
          ],
        }),
      parked,
    ],
    counter: [
      () => {
        const [a, b, c] = rows();
        return verdicts([
          { id: a.id, verdict: 'accept', reasoning: 'Necessary and new.' },
          { id: b.id, verdict: 'reject', reasoning: 'Out of scope.' },
          { id: c.id, verdict: 'merge', task_id: sibling.id, reasoning: 'Same as the CSV task.' },
        ]);
      },
    ],
  });

  runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.ok(settled()));

  const [a, b, c] = rows();
  assert.deepEqual(
    [a.status, b.status, c.status, a.decided_via, b.reason, c.merged_into_task_id],
    ['accepted', 'rejected', 'merged', 'counter', 'Out of scope.', sibling.id],
  );
  const created = taskRow(a.created_task_id!);
  assert.deepEqual([created.title, created.status, created.parent_id], ['Add the retry helper', 'ready', umbrella.id]);
  assert.match(
    one<{ body: string }>(`SELECT body FROM comments WHERE task_id = ? AND kind = 'friday'`, sibling.id)!.body,
    /CSV endpoint again/,
    'the duplicate became a comment on the existing task',
  );
  assert.deepEqual(
    decisions().map(d => [d.kind, d.verdict, d.task_id]),
    [
      ['proposal', 'approve', taskId],
      ['proposal', 'reject', taskId],
      ['proposal', 'merge', taskId],
    ],
  );
  const counter = s.ofRole('counter')[0];
  assert.deepEqual([counter.model, counter.effort], ['sonnet', 'low']);
  assert.match(counter.prompt, /Add the CSV endpoint/, "the counter agent sees the feature's existing tasks");
  assert.equal(
    many('SELECT 1 FROM task_activity WHERE type = ?', 'autopilot_decided').length,
    3,
    'each verdict is on the timeline',
  );
});

test('a proposal the counter agent parks stays pending for a person', async () => {
  const { taskId, workflowId, repoId } = setup({ autopilot: true });
  script({
    worker: [() => stageResult({ proposals: [{ title: 'Maybe a rewrite' }] }), parked],
    counter: [() => verdicts([{ id: rows()[0].id, verdict: 'park', reasoning: 'Cannot tell.' }])],
  });

  runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.ok(settled()));

  assert.deepEqual([rows()[0].status, decisions()[0].verdict], ['pending', 'park']);
});

test('beyond twenty tasks the counter agent is not asked and the proposals park, and even a person cannot accept', async () => {
  const { projectId, taskId, workflowId, repoId } = setup({ autopilot: true });
  const umbrella = newTask(projectId, { title: 'A big feature' });
  dbRun('UPDATE tasks SET parent_id = ? WHERE id = ?', umbrella.id, taskId);
  for (let i = 0; i < 19; i++) newTask(projectId, { title: `Child ${i}`, parentId: umbrella.id });
  const s = script({ worker: [() => stageResult({ proposals: [{ title: 'One too many' }] }), parked] });

  runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.ok(settled()));

  assert.equal(s.ofRole('counter').length, 0);
  assert.deepEqual([rows()[0].status, decisions()[0].verdict], ['pending', 'park']);
  assert.throws(() => proposals.accept(rows()[0].id, { userId: null, via: 'person' }), /most it may hold/);
});

test('switching Autopilot on hands the proposals already waiting to the counter agent', async () => {
  const { taskId, workflowId, repoId } = setup({ autopilot: false });
  const s = script({
    worker: [() => stageResult({ proposals: [{ title: 'Add the retry helper' }] }), parked],
    counter: [() => verdicts([{ id: rows()[0].id, verdict: 'accept', reasoning: 'Fine.' }])],
  });
  runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(s.ofRole('worker').length, 2));
  assert.equal(rows()[0].status, 'pending');

  runner.setTaskAutopilot(taskId, true, null);
  await vi.waitFor(() => assert.equal(rows()[0].status, 'accepted'));
});

test('after a restart a proposal whose decision was cut short is asked about again', async () => {
  const project = newProject({ dir: 'x' });
  const umbrella = newTask(project.id, { title: 'Feature' });
  const task = newTask(project.id, { title: 'Child', parentId: umbrella.id, autopilot: true });
  // The counter agent's session is filed under the run that proposed the task.
  const sourceRunId = makeRun(task.id, project.id, null, { status: 'done' }).id;
  const p = makeProposal(project.id, task.id, { umbrellaId: umbrella.id, sourceRunId });
  const d = dbRun(
    `INSERT INTO decisions (project_id, task_id, stage_id, kind, verdict, reasoning, created_at) VALUES (?, ?, 'implement', 'proposal', 'pending', '', ?)`,
    project.id,
    task.id,
    '2026-09-08T00:00:00.000Z',
  );
  dbRun('UPDATE task_proposals SET decision_id = ? WHERE id = ?', Number(d.lastInsertRowid), p.id);
  const s = script({ worker: [], counter: [() => verdicts([{ id: p.id, verdict: 'reject', reasoning: 'No.' }])] });

  recoverPendingProposals();
  await vi.waitFor(() => assert.equal(rows()[0].status, 'rejected'));
  assert.equal(s.ofRole('counter').length, 1);
  assert.equal(decisions().length, 1, 'the pending row was settled, not duplicated');
});
