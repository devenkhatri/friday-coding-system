import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import { one, many, run as dbRun } from '../../db.js';
import type { TaskRow, RunRow } from '../../db/rows.js';
import type { ClaudeResult } from '../claude.js';
import * as runner from '../runner.js';
import { getStages } from './state.js';
import { readRunEvents } from './events.js';
import { workspaceDir } from './workspace.js';
import { slug } from '../../util.js';
import type { WorkflowDef, StageDef } from '../../workflow-schema.js';
import { makeProject, makeRepo, makeTask, makeWorkflow, mockClaude } from '../../test/fixtures.js';

// docs/product-tasks-plan.md, Phase 5c: a project-scope stage's own
// FRIDAY_STAGE_RESULT may propose "subtasks" instead of (or as well as)
// "repos" - the audit found too many gaps for one change, so the task
// becomes an umbrella of its own rather than fanning out to repositories.
// Driven the same way lead.test.ts drives the rest of the lead model: mock
// ./claude.js and ./gitops.js, script each cwd's FRIDAY_STAGE_RESULT, and
// poll for state with vi.waitFor rather than awaiting execute()'s own
// fire-and-forget promise chains directly.

const runClaude = mockClaude();
vi.mock('../claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

const createPr = vi.fn(async () => `https://github.com/acme/repo/pull/${Math.floor(Math.random() * 1000)}`);
vi.mock('../gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: async () => 'created',
  branchExists: async () => true,
  commitAll: async () => true,
  aheadCount: async () => 1,
  hasRemote: async () => true,
  push: async () => {},
  prUrlForBranch: async () => null,
  createPr: (...args: unknown[]) => createPr(...(args as [])),
  diffVsBase: async () => ({ diff: '', stat: ' 1 file changed, 2 insertions(+)\n', ahead: 1 }),
  conflictedFiles: async () => [],
  mergeInProgress: async () => false,
  concludeMerge: async () => {},
  abortMerge: async () => {},
  mergeBranch: async () => ({ ok: true, conflicts: [] }),
}));

vi.mock('../githubIdentity.js', () => ({
  writeIdentity: async () => ({ token: null, login: null, source: 'none' }),
  authorFor: async () => null,
  unresolvedNote: () => null,
}));

type Scripted = { kind: 'ok'; value: ClaudeResult } | { kind: 'err'; value: Error };

function scriptedClaude(): { queue: (cwd: string, ...results: ClaudeResult[]) => void } {
  const queues = new Map<string, Scripted[]>();
  let pid = 1000;
  runClaude.mockImplementation((opts: { cwd: string }) => {
    const q = queues.get(opts.cwd);
    const next = q?.shift();
    if (!next) throw new Error(`leadSpawn.test.ts: no scripted runClaude response queued for cwd ${opts.cwd}`);
    return {
      pid: pid++,
      outFile: 'x',
      cancel: vi.fn(),
      promise: next.kind === 'ok' ? Promise.resolve(next.value) : Promise.reject(next.value),
    };
  });
  return {
    queue: (cwd, ...results) =>
      queues.set(cwd, [...(queues.get(cwd) ?? []), ...results.map(value => ({ kind: 'ok' as const, value }))]),
  };
}

function doneResult(summary: string, extra: Record<string, unknown> = {}): ClaudeResult {
  return {
    ok: true,
    sessionId: `s-${Math.random().toString(36).slice(2)}`,
    costUsd: 0.01,
    resultText: `Working.\nFRIDAY_STAGE_RESULT ${JSON.stringify({ status: 'done', summary, ...extra })}`,
  };
}

function stageDef(id: string, title: string, opts: { scope?: 'project'; gate?: 'auto' | 'human' } = {}): StageDef {
  return {
    id,
    title,
    model: 'sonnet',
    permissionMode: 'acceptEdits',
    allowedTools: [],
    gate: opts.gate ?? 'auto',
    retry: 0,
    maxTurns: 30,
    timeoutMin: 15,
    prompt: `${title}, do it.`,
    ...(opts.scope ? { scope: opts.scope } : {}),
  };
}

// [project (scope), repo (implement)] - the shape the plan's own cross-repo
// seed opens with: a scope stage's result decides whether the rest of the
// workflow ever runs at all.
function scopeThenImplementWorkflow(gate: 'auto' | 'human' = 'auto'): WorkflowDef {
  return {
    name: 'Scope then implement',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [stageDef('scope', 'Scope', { scope: 'project', gate }), stageDef('implement', 'Implement')],
  };
}

function taskRow(taskId: number): TaskRow {
  return one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId)!;
}

function repoWorktree(taskId: number, repoName: string): string {
  return path.join(workspaceDir(taskRow(taskId)), slug(repoName));
}

function run(id: number): RunRow {
  return one<RunRow>('SELECT * FROM runs WHERE id = ?', id)!;
}

function children(taskId: number): TaskRow[] {
  return many<TaskRow>('SELECT * FROM tasks WHERE parent_id = ? ORDER BY id', taskId);
}

function depsOf(taskId: number): { depends_on_id: number; reason: string }[] {
  return many<{ depends_on_id: number; reason: string }>(
    'SELECT depends_on_id, reason FROM task_deps WHERE task_id = ?',
    taskId,
  );
}

beforeEach(() => {
  runClaude.mockReset();
  createPr.mockClear();
  for (const t of [
    'incidents',
    'lessons',
    'questions',
    'runs',
    'tasks',
    'comments',
    'task_activity',
    'task_deps',
    'followups',
    'task_repos',
    'repos',
    'workflows',
    'projects',
  ])
    dbRun(`DELETE FROM ${t}`);
});

test('a scope stage proposing subtasks, one depending on the other two, files them under the task and concludes the lead without fanning out', async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const task = makeTask(project.id, { title: 'Too big for one change' });
  const wfId = makeWorkflow(project.id, { name: 'Scope then implement', definition: scopeThenImplementWorkflow() }).id;
  const leadCwd = workspaceDir(taskRow(task.id));

  const scripted = scriptedClaude();
  scripted.queue(
    leadCwd,
    doneResult('This spans three separate changes.', {
      subtasks: [
        { title: 'Add the backend endpoint', description: 'Backend work.', depends_on: [] },
        { title: 'Call it from the web client', description: 'Web work.', depends_on: [] },
        { title: 'Wire up the mobile client', description: 'Mobile work.', depends_on: [0, 1] },
      ],
    }),
  );

  const [lead] = runner.startTaskForRepos(task.id, wfId, [backend.id], null);

  await vi.waitFor(() => assert.equal(run(lead.id).status, 'done'), { timeout: 10_000 });

  // No fan-out: the "implement" stage (repo-scope) never ran, so no child run
  // was ever created for it.
  assert.equal(
    one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND scope = 'repo'`, task.id),
    null,
    'the lead never fanned out once its scope stage proposed subtasks',
  );
  assert.equal(runClaude.mock.calls.length, 1, 'only the scope stage itself ever ran an agent');

  const kids = children(task.id);
  assert.equal(kids.length, 3);
  assert.deepEqual(
    kids.map(k => k.title),
    ['Add the backend endpoint', 'Call it from the web client', 'Wire up the mobile client'],
  );
  for (const k of kids) {
    assert.equal(k.parent_id, task.id);
    // Ready, not the ordinary backlog a hand-typed subtask gets - the scope
    // stage already did the scoping, so auto-run can pick these straight up.
    assert.equal(k.status, 'ready');
  }
  const [backendKid, webKid, mobileKid] = kids;
  assert.deepEqual(
    depsOf(mobileKid.id)
      .map(d => d.depends_on_id)
      .sort(),
    [backendKid.id, webKid.id].sort(),
  );
  assert.equal(depsOf(backendKid.id).length, 0);
  assert.equal(depsOf(webKid.id).length, 0);

  // The umbrella's own status is derived from its children by db/migrations.ts's
  // 0044 triggers - every child reads 'ready', so the umbrella does too, which
  // is what lets auto-run pick them up without anyone touching the board.
  assert.equal(taskRow(task.id).status, 'ready');

  const leadStages = getStages(run(lead.id));
  assert.equal(leadStages[1].status, 'done');
  assert.equal(leadStages[1].summary, 'Handed to 3 subtasks');

  const comment = one<{ body: string }>(
    `SELECT body FROM comments WHERE task_id = ? AND kind = 'friday' ORDER BY id DESC LIMIT 1`,
    task.id,
  )!;
  assert.match(comment.body, /handed to 3 subtasks/i);
  for (const k of kids) assert.match(comment.body, new RegExp(k.title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  const events = readRunEvents(lead.id);
  assert.ok(
    events.some(e => e.type === 'run_done'),
    "the lead reports run_done, not concludeTask's own summary",
  );

  // Chunk E1: one record of every task an agent drafted - these were created
  // without confirmation, so they read as accepted rows.
  const recorded = many<{
    source: string;
    status: string;
    created_task_id: number;
    umbrella_id: number;
    depends_on: string;
  }>('SELECT * FROM task_proposals WHERE source_task_id = ? ORDER BY id', task.id);
  assert.deepEqual(
    recorded.map(r => [r.source, r.status, r.created_task_id, r.umbrella_id]),
    kids.map(k => ['lead_spawn', 'accepted', k.id, task.id]),
  );
  assert.deepEqual(JSON.parse(recorded[2].depends_on), [backendKid.id, webKid.id]);
});

test('a result naming both repositories and subtasks spawns the subtasks and never fans out, noting the repositories were dropped', async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const task = makeTask(project.id, { title: 'Named both' });
  const wfId = makeWorkflow(project.id, { name: 'Scope then implement', definition: scopeThenImplementWorkflow() }).id;
  const leadCwd = workspaceDir(taskRow(task.id));

  const scripted = scriptedClaude();
  scripted.queue(
    leadCwd,
    doneResult('Actually this needs breaking down.', {
      repos: ['backend'],
      subtasks: [{ title: 'Just this one', description: '', depends_on: [] }],
    }),
  );

  const [lead] = runner.startTaskForRepos(task.id, wfId, [backend.id], null);

  await vi.waitFor(() => assert.equal(run(lead.id).status, 'done'), { timeout: 10_000 });

  assert.equal(children(task.id).length, 1, 'subtasks won over repos');
  assert.equal(
    one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND scope = 'repo'`, task.id),
    null,
    'repos never fanned out once subtasks were also named',
  );
  assert.equal(
    one(`SELECT 1 FROM task_repos WHERE task_id = ?`, task.id),
    null,
    'the repositories the result also named were never attached to the task',
  );

  const events = readRunEvents(lead.id);
  assert.ok(
    events.some(
      e => e.type === 'note' && /named both repositories and subtasks/i.test(String((e as { text?: string }).text)),
    ),
    'a note event says the repositories were dropped in favor of the subtasks',
  );
});

test('an empty subtasks list behaves exactly as a stage that named none, falling through to repos and fanning out', async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const task = makeTask(project.id, { title: 'Ordinary fan-out' });
  const wfId = makeWorkflow(project.id, { name: 'Scope then implement', definition: scopeThenImplementWorkflow() }).id;
  const leadCwd = workspaceDir(taskRow(task.id));
  const backendCwd = repoWorktree(task.id, 'backend');

  const scripted = scriptedClaude();
  scripted.queue(leadCwd, doneResult('Backend needs changes.', { repos: ['backend'], subtasks: [] }));
  scripted.queue(backendCwd, doneResult('Implemented.'));

  const [lead] = runner.startTaskForRepos(task.id, wfId, [backend.id], null);

  const backendChild = await vi.waitFor(() => {
    const r = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, backend.id);
    assert.ok(r, 'the ordinary fan-out still happened');
    return r;
  });
  assert.equal(backendChild.scope, 'repo');

  await vi.waitFor(() => assert.equal(run(lead.id).status, 'done'), { timeout: 10_000 });
  assert.equal(run(backendChild.id).status, 'done');
  assert.equal(createPr.mock.calls.length, 1);
  assert.equal(children(task.id).length, 0, 'an empty subtasks list creates nothing');
});

test("a scope stage that is the workflow's only stage still spawns its subtasks and concludes once its human gate is approved", async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const task = makeTask(project.id, { title: 'Scope alone, gated' });
  const wf: WorkflowDef = {
    name: 'Scope only',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [stageDef('scope', 'Scope', { scope: 'project', gate: 'human' })],
  };
  const wfId = makeWorkflow(project.id, { name: wf.name, definition: wf }).id;
  const leadCwd = workspaceDir(taskRow(task.id));

  const scripted = scriptedClaude();
  scripted.queue(
    leadCwd,
    doneResult('This is really three changes.', {
      subtasks: [{ title: 'One piece', description: '', depends_on: [] }],
    }),
  );

  const [lead] = runner.startTaskForRepos(task.id, wfId, [backend.id], null);

  const gate = await vi.waitFor(() => {
    const q = one<{ id: number }>(`SELECT id FROM questions WHERE run_id = ? AND kind = 'gate'`, lead.id);
    assert.ok(q, 'the scope stage parks on its human gate before anything is spawned');
    return q;
  });
  assert.equal(children(task.id).length, 0, 'nothing is created before the gate is approved');

  runner.answerQuestion(gate.id, 'Approve and continue', 1);

  await vi.waitFor(() => assert.equal(run(lead.id).status, 'done'), { timeout: 10_000 });
  assert.equal(children(task.id).length, 1);
});
