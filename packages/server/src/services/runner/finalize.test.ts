import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, many, run as dbRun } from '../../db.js';
import type { ClaudeResult } from '../claude.js';
import * as runner from '../runner.js';
import { makeProject, makeRepo, makeTask, makeWorkflow, mockClaude } from '../../test/fixtures.js';
import type { StageDef, WorkflowDef } from '../../workflow-schema.js';
import { readRunEvents } from './events.js';
import type { StageState } from './state.js';

// docs/product-tasks-plan.md, Phase 4c: a task with more than one PR (a plain
// multi-repo task here; the children of a lead get the same behaviour through
// the same concludeTask/announceRunDone and publishBranch/syncCrossRepoSections
// code) carries a "Part of a change across repositories" section in every PR
// body, in repos.mergeOrder's dependency order, and states that same order in
// the summary comment the human reads once the task reaches review.
//
// And docs/workflow-simplification-plan.md, Phase 1a: bringing the branch up to
// date with its base is a finalize step rather than a stage every workflow
// copies into its own YAML. A clean merge costs no tokens; only a conflict (or
// a check that goes red after the merge) starts the "Sync with main" stage.

const runClaude = mockClaude();
vi.mock('../claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

const createPr = vi.fn(async () => `https://github.com/acme/repo/pull/${Math.floor(Math.random() * 100000)}`);
const commitAll = vi.fn(async () => true);
const prBody = vi.fn();
const editPrBody = vi.fn();
const fetchOrigin = vi.fn(async (_repoPath: string, _token?: string | null) => {});
const behindCount = vi.fn(async (_wt: string, _ref: string) => 1);
const mergeBranch = vi.fn(async (_wt: string, _ref: string, _message: string, _author?: unknown) => ({
  ok: true,
  conflicts: [] as string[],
}));
// The check after a clean merge goes through the same runCheck the stage layer
// uses, so it is mocked by stage id: 'sync' is the finalize sync's own check,
// anything else is a stage's own and passes.
type MockVerdict = { verdict: string; human?: string; summary?: string; [k: string]: unknown };
const runCheck = vi.fn(async (_runId: unknown, _wf: unknown, _stage: unknown): Promise<MockVerdict> => ({
  verdict: 'pass',
}));
vi.mock('./checks.js', () => ({
  runCheck: (...args: unknown[]) => runCheck(...(args as [unknown, unknown, unknown])),
}));
vi.mock('../gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: async () => 'created',
  branchExists: async () => true,
  commitAll: (...args: unknown[]) => commitAll(...(args as [])),
  aheadCount: async () => 1,
  hasRemote: async () => true,
  push: async () => {},
  prUrlForBranch: async () => null,
  createPr: (...args: unknown[]) => createPr(...(args as [])),
  prBody: (...args: unknown[]) => prBody(...(args as [])),
  editPrBody: (...args: unknown[]) => editPrBody(...(args as [])),
  diffVsBase: async () => ({ diff: '', stat: ' 1 file changed, 2 insertions(+)\n', ahead: 1 }),
  // finalize() checks for a merge left unresolved by the stage (task #80)
  // before every commit; none of these runs are merging anything.
  conflictedFiles: async () => [],
  mergeInProgress: async () => false,
  concludeMerge: async () => {},
  abortMerge: async () => {},
  // The finalize sync (docs/workflow-simplification-plan.md, Phase 1a).
  fetchOrigin: (...args: unknown[]) => fetchOrigin(...(args as [string, string | null])),
  refExists: async () => true,
  behindCount: (...args: unknown[]) => behindCount(...(args as [string, string])),
  mergeBranch: (...args: unknown[]) => mergeBranch(...(args as [string, string, string, unknown])),
}));

// No GitHub account is signed in during a test: the run acts as nobody, which
// is the ambient-gh path and keeps the PR step on its normal course.
vi.mock('../githubIdentity.js', () => ({
  writeIdentity: async () => ({ token: null, login: null, source: 'none' }),
  authorFor: async () => null,
  unresolvedNote: () => null,
}));

const DONE = 'FRIDAY_STAGE_RESULT {"status":"done","summary":"Done."}';

function newProject(): number {
  return makeProject({ dir: 'x' }).id;
}

function newTask(projectId: number): number {
  return makeTask(projectId, { title: 'Cross-repo change' }).id;
}

function stageDef(id: string, title: string): StageDef {
  return {
    id,
    title,
    model: 'sonnet',
    permissionMode: 'acceptEdits',
    allowedTools: ['Read', 'Edit'],
    gate: 'auto',
    retry: 0,
    maxTurns: 40,
    timeoutMin: 30,
    prompt: `${title.toLowerCase()} it`,
  };
}

function newWorkflow(projectId: number, patch: Partial<WorkflowDef> = {}): number {
  const def: WorkflowDef = {
    name: 'Feature',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [stageDef('implement', 'Implement')],
    ...patch,
  };
  return makeWorkflow(projectId, { name: 'Feature', definition: def }).id;
}

function runIdFor(taskId: number): number {
  return one<{ id: number }>('SELECT id FROM runs WHERE task_id = ? ORDER BY id', taskId)!.id;
}

function syncEvents(taskId: number): Record<string, unknown>[] {
  return readRunEvents(runIdFor(taskId)).filter(e => e.type === 'finalize_sync');
}

function stagesOf(taskId: number): StageState[] {
  return JSON.parse(one<{ stages: string }>('SELECT stages FROM runs WHERE id = ?', runIdFor(taskId))!.stages);
}

function alwaysDone(): void {
  runClaude.mockReturnValue({
    promise: Promise.resolve({ ok: true, resultText: DONE, sessionId: 's1', costUsd: 0.1 } as ClaudeResult),
    cancel: vi.fn(),
  });
}

// Runs one single-repo task to completion and hands back its ids.
async function runToReview(patch: Partial<WorkflowDef> = {}): Promise<{ taskId: number; repoId: number }> {
  const projectId = newProject();
  const repo = makeRepo(projectId, { name: 'solo', hasRemote: true });
  const workflowId = newWorkflow(projectId, patch);
  const taskId = newTask(projectId);
  alwaysDone();
  runner.startTask(taskId, workflowId, repo.id, null);
  await vi.waitFor(() =>
    assert.equal(one<{ status: string }>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'review'),
  );
  return { taskId, repoId: repo.id };
}

function prUrlFor(taskId: number, repoId: number): string {
  return one<{ pr_url: string }>('SELECT pr_url FROM runs WHERE task_id = ? AND repo_id = ?', taskId, repoId)!.pr_url;
}

function commentsFor(taskId: number): string[] {
  return many<{ body: string }>('SELECT body FROM comments WHERE task_id = ? ORDER BY id', taskId).map(c => c.body);
}

beforeEach(() => {
  runClaude.mockReset();
  createPr.mockClear();
  commitAll.mockClear();
  prBody.mockReset().mockResolvedValue('Original PR body.\n');
  editPrBody.mockReset().mockResolvedValue(undefined);
  fetchOrigin.mockClear();
  behindCount.mockReset().mockResolvedValue(1);
  mergeBranch.mockReset().mockResolvedValue({ ok: true, conflicts: [] });
  runCheck.mockReset().mockResolvedValue({ verdict: 'pass' });
  for (const t of [
    'attachments',
    'incidents',
    'lessons',
    'questions',
    'runs',
    'tasks',
    'comments',
    'task_activity',
    'followups',
    'run_interventions',
    'repos',
    'workflows',
    'projects',
  ])
    dbRun(`DELETE FROM ${t}`);
});

test('a multi-repo task folds a cross-repository section into every PR body, in dependency order', async () => {
  const projectId = newProject();
  const backend = makeRepo(projectId, { name: 'backend', hasRemote: true });
  const web = makeRepo(projectId, { name: 'web', hasRemote: true, consumes: [backend.id] });
  const workflowId = newWorkflow(projectId);
  const taskId = newTask(projectId);

  runClaude.mockReturnValue({
    promise: Promise.resolve({ ok: true, resultText: DONE, sessionId: 's1', costUsd: 0.1 } as ClaudeResult),
    cancel: vi.fn(),
  });
  // Deliberately web-then-backend: the order in every PR body and in the
  // summary must come from repos.consumes, never from which run was created
  // first or which one happens to finish first.
  runner.startTaskForRepos(taskId, workflowId, [web.id, backend.id], null);

  await vi.waitFor(() => assert.equal(createPr.mock.calls.length, 2, 'both runs reached their PR step'));
  await vi.waitFor(() => {
    const statuses = many<{ status: string }>('SELECT status FROM runs WHERE task_id = ?', taskId);
    assert.ok(statuses.length === 2 && statuses.every(r => r.status === 'done'), 'both runs finished');
  });

  const backendUrl = prUrlFor(taskId, backend.id);
  const webUrl = prUrlFor(taskId, web.id);

  const editsFor = (url: string) => editPrBody.mock.calls.filter(c => c[1] === url);
  assert.ok(editsFor(backendUrl).length >= 1, 'the backend PR body was updated with the cross-repository section');
  assert.ok(editsFor(webUrl).length >= 1, 'the web PR body was updated with the cross-repository section');

  const backendBody = String(editsFor(backendUrl).at(-1)![2]);
  const webBody = String(editsFor(webUrl).at(-1)![2]);

  assert.match(backendBody, /## Part of a change across repositories/);
  assert.match(backendBody, new RegExp(`\\*\\*backend\\*\\*: ${backendUrl} - merge first`));
  assert.match(backendBody, new RegExp(`\\*\\*web\\*\\*: ${webUrl} - merge second`));
  assert.match(backendBody, /This is the first pull request to merge\./);

  assert.match(webBody, /## Part of a change across repositories/);
  assert.match(webBody, new RegExp(`\\*\\*backend\\*\\*: ${backendUrl} - merge first`));
  assert.match(webBody, /This is the second pull request to merge\./);

  // The original body text (everything before the section) survives the edit.
  assert.match(backendBody, /^Original PR body\./);

  const comments = commentsFor(taskId);
  const summary = comments.find(c => c.includes('Merge in this order'));
  assert.ok(summary, 'the review summary states the merge order');
  assert.match(summary, /PR \(backend\): /);
  assert.match(summary, /PR \(web\): /);
  assert.match(summary, /Merge in this order: backend, web\./);

  assert.equal(one<{ status: string }>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'review');
});

test('a single-repo task carries no cross-repository section and no ordering line', async () => {
  const projectId = newProject();
  const repo = makeRepo(projectId, { name: 'solo', hasRemote: true });
  const workflowId = newWorkflow(projectId);
  const taskId = newTask(projectId);

  runClaude.mockReturnValue({
    promise: Promise.resolve({ ok: true, resultText: DONE, sessionId: 's1', costUsd: 0.1 } as ClaudeResult),
    cancel: vi.fn(),
  });
  runner.startTask(taskId, workflowId, repo.id, null);

  await vi.waitFor(() => assert.equal(createPr.mock.calls.length, 1));
  await vi.waitFor(() =>
    assert.equal(one<{ status: string }>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'review'),
  );

  assert.equal(prBody.mock.calls.length, 0, 'a single PR has nothing to coordinate, so its body is never read back');
  assert.equal(editPrBody.mock.calls.length, 0, 'and never edited');

  const summary = commentsFor(taskId).find(c => c.includes('PR:'));
  assert.ok(summary);
  assert.doesNotMatch(summary, /Merge in this order/);
  assert.doesNotMatch(summary, /Part of a change across repositories/);
});

test('a PR body Friday can no longer edit is a note on the run, never a failed finalize', async () => {
  const projectId = newProject();
  const backend = makeRepo(projectId, { name: 'backend', hasRemote: true });
  const web = makeRepo(projectId, { name: 'web', hasRemote: true, consumes: [backend.id] });
  const workflowId = newWorkflow(projectId);
  const taskId = newTask(projectId);

  // The web repository's own PR can no longer be read (closed, or gh
  // unreachable) - keyed by repo path, which is known up front, rather than by
  // PR url, which is not assigned until createPr resolves mid-test.
  prBody.mockImplementation(async (cwd: unknown) => {
    if (cwd === web.path) throw new Error('gh: could not resolve to a PullRequest');
    return 'Original PR body.\n';
  });

  runClaude.mockReturnValue({
    promise: Promise.resolve({ ok: true, resultText: DONE, sessionId: 's1', costUsd: 0.1 } as ClaudeResult),
    cancel: vi.fn(),
  });
  runner.startTaskForRepos(taskId, workflowId, [backend.id, web.id], null);

  await vi.waitFor(() => assert.equal(createPr.mock.calls.length, 2));
  await vi.waitFor(() => {
    const statuses = many<{ status: string }>('SELECT status FROM runs WHERE task_id = ?', taskId);
    assert.ok(statuses.length === 2 && statuses.every(r => r.status === 'done'));
  });

  // Both runs still finished and the task still reached review - the failed
  // edit never turned into a failed run.
  assert.equal(one<{ status: string }>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'review');

  const backendUrl = prUrlFor(taskId, backend.id);
  assert.ok(
    editPrBody.mock.calls.some(c => c[1] === backendUrl),
    'the backend PR body, which could still be read, was still updated',
  );

  const comments = commentsFor(taskId);
  assert.ok(
    comments.some(c => c.includes('Could not update the "web" pull request') && c.includes('gh: could not resolve')),
    'the failure to update the web PR is a note, somewhere on the ticket',
  );
});

// ---------- the finalize sync (docs/workflow-simplification-plan.md, Phase 1a) ----------

test('a clean merge of the base branch costs no tokens and goes straight on to the PR', async () => {
  const { taskId } = await runToReview();

  assert.equal(fetchOrigin.mock.calls.length, 1, 'the base branch was fetched before the merge');
  assert.equal(mergeBranch.mock.calls.length, 1, 'and merged in once');
  assert.equal(mergeBranch.mock.calls[0][1], 'origin/main', 'from the fetched remote base, not the stale local one');
  assert.equal(createPr.mock.calls.length, 1, 'the run went on to open its PR');

  const [event] = syncEvents(taskId);
  assert.ok(event, 'the timeline carries a finalize_sync event');
  assert.equal(event.merged, true);
  assert.equal(event.conflicted, false);
  assert.equal(event.already_up_to_date, false);

  // No agent was started for the merge: only the workflow's own stage ran.
  assert.equal(runClaude.mock.calls.length, 1);
  assert.deepEqual(
    stagesOf(taskId).map(s => s.id),
    ['implement'],
  );
});

test('a branch already up to date with its base records that and merges nothing', async () => {
  behindCount.mockResolvedValue(0);
  const { taskId } = await runToReview();

  assert.equal(mergeBranch.mock.calls.length, 0, 'there was nothing to merge');
  assert.equal(createPr.mock.calls.length, 1);

  const [event] = syncEvents(taskId);
  assert.ok(event);
  assert.equal(event.already_up_to_date, true);
  assert.equal(event.merged, false);
  assert.equal(event.conflicted, false);
});

test('a conflicting merge starts the sync stage, which resolves it and the run reaches its PR', async () => {
  mergeBranch.mockResolvedValue({ ok: false, conflicts: ['src/a.ts', 'src/b.ts'] });
  const { taskId } = await runToReview();

  // One agent for the workflow's own stage, a second for the conflict.
  assert.equal(runClaude.mock.calls.length, 2, 'the conflict, and only the conflict, started an agent');
  const prompt = String(runClaude.mock.calls[1][0].prompt);
  assert.match(prompt, /src\/a\.ts/);
  assert.match(prompt, /src\/b\.ts/);
  assert.match(prompt, /keeping both behaviours|both behaviours working together/i);

  // It shows on the timeline as an ordinary stage, appended to this run's own
  // copy of the workflow, so the board's stage strip and a rerun both see it.
  const stages = stagesOf(taskId);
  assert.deepEqual(
    stages.map(s => s.id),
    ['implement', 'sync'],
  );
  assert.equal(stages[1].title, 'Sync with main');
  assert.equal(stages[1].status, 'done');
  const def = JSON.parse(
    one<{ workflow_def: string }>('SELECT workflow_def FROM runs WHERE id = ?', runIdFor(taskId))!.workflow_def,
  ) as WorkflowDef;
  assert.equal(def.stages.at(-1)!.id, 'sync');
  assert.equal(def.stages.at(-1)!.maxTurns, 60);
  assert.equal(def.stages.at(-1)!.timeoutMin, 25);
  assert.equal(def.stages.at(-1)!.model, 'sonnet');

  const conflicted = syncEvents(taskId).filter(e => e.conflicted === true);
  assert.ok(conflicted.length >= 1, 'the conflict is on the timeline');
  assert.equal(conflicted.at(-1)!.merged, true, 'and the stage settled it');
  assert.equal(createPr.mock.calls.length, 1, 'the run still opened its PR');
});

test('a check that goes red after a clean merge starts the same sync stage', async () => {
  // The check the merged tree has to pass is the command from the last stage
  // of the workflow that has one; the sync's own call is the one to fail.
  runCheck.mockImplementation(async (_runId: unknown, _wf: unknown, stage: unknown) =>
    (stage as StageDef).id === 'sync'
      ? { verdict: 'fail', brief: '', human: '"npm test" exited with code 1', key: 'k', findings: [], decision: null }
      : { verdict: 'pass' },
  );
  const implement = {
    ...stageDef('implement', 'Implement'),
    check: { command: 'npm test', rounds: 2, onExhausted: 'continue' as const },
  };
  const { taskId } = await runToReview({ stages: [implement] });

  const syncCall = runCheck.mock.calls.find(c => (c[2] as StageDef).id === 'sync');
  assert.ok(syncCall, 'the merged tree was checked');
  assert.equal((syncCall[2] as StageDef).check!.command, 'npm test', "with the workflow's own check command");

  assert.equal(runClaude.mock.calls.length, 2, 'the red check started the sync stage');
  assert.match(String(runClaude.mock.calls[1][0].prompt), /npm test/);
  assert.deepEqual(
    stagesOf(taskId).map(s => s.id),
    ['implement', 'sync'],
  );
});

test('finalize.sync false merges nothing at all', async () => {
  const { taskId } = await runToReview({ finalize: { commit: true, pr: 'auto', sync: false } });

  assert.equal(fetchOrigin.mock.calls.length, 0);
  assert.equal(mergeBranch.mock.calls.length, 0);
  assert.equal(syncEvents(taskId).length, 0, 'and says nothing about a sync that never happened');
  assert.equal(createPr.mock.calls.length, 1);
});

test('a workflow whose last stage is its own sync stage is never merged a second time', async () => {
  const { taskId } = await runToReview({
    stages: [stageDef('implement', 'Implement'), stageDef('sync', 'Sync with main')],
  });

  assert.equal(runClaude.mock.calls.length, 2, "both of the workflow's own stages ran");
  assert.equal(mergeBranch.mock.calls.length, 0, 'and finalize left the merge to the stage that already did it');
  assert.equal(syncEvents(taskId).length, 0);
  assert.deepEqual(
    stagesOf(taskId).map(s => s.id),
    ['implement', 'sync'],
  );
});

// docs/task-chat-plan.md, I7: the run is over, so a stage it never reached
// never will - words still held for one can never be delivered, and the chat
// has to stop saying they will be.
test('a run that finishes expires the words still held for a stage it never reached', async () => {
  const projectId = newProject();
  const repo = makeRepo(projectId, { name: 'solo', hasRemote: true });
  const workflowId = newWorkflow(projectId, { stages: [stageDef('implement', 'Implement'), stageDef('ship', 'Ship')] });
  const taskId = newTask(projectId);

  // The first stage waits on the test, so the words can be held for the second
  // one before the run has any chance to reach it.
  let settle!: (r: ClaudeResult) => void;
  runClaude.mockReturnValueOnce({
    pid: 1,
    promise: new Promise<ClaudeResult>(r => {
      settle = r;
    }),
    cancel: vi.fn(),
    send: vi.fn(() => true),
    interrupt: vi.fn(() => true),
    endInput: vi.fn(),
    extendTimeout: vi.fn(),
  });
  const run = runner.startTask(taskId, workflowId, repo.id, null);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));

  const held = await runner.sayToStage(run.id, 'ship', 'ship it behind a flag', null);
  // Ship is skipped, so the run walks straight past it to its conclusion.
  runner.skipStage(run.id, 'ship', null);
  alwaysDone();
  settle({ ok: true, resultText: DONE, sessionId: 's1', costUsd: 0.1 });

  await vi.waitFor(() =>
    assert.equal(one<{ status: string }>('SELECT status FROM runs WHERE id = ?', run.id)!.status, 'done'),
  );
  assert.equal(
    one<{ status: string }>('SELECT status FROM run_interventions WHERE id = ?', held.intervention_id!)!.status,
    'expired',
  );
  const event = readRunEvents(run.id)
    .filter(e => e.type === 'stage_held')
    .at(-1)!;
  assert.equal(event.expired, true);
  assert.equal(event.delivered, false);
  assert.equal(event.stage, 'ship');
});

// docs/video-plan.md, step 6: a video has no pull request and no diff to read;
// approving the cut at Produce's gate was its review, so the run ending closes
// the task instead of asking a second time.
test('a video run ends with the task done, and a code run still ends in review', async () => {
  const projectId = newProject();
  const repo = makeRepo(projectId, { name: 'video', hasRemote: false });
  const workflowId = newWorkflow(projectId, { target: 'video', finalize: { commit: true, pr: 'skip', sync: false } });
  const taskId = newTask(projectId);
  alwaysDone();
  runner.startTask(taskId, workflowId, repo.id, null);
  await vi.waitFor(() =>
    assert.equal(one<{ status: string }>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'done'),
  );
  assert.deepEqual(
    many<{ data: string }>("SELECT data FROM task_activity WHERE task_id = ? AND type = 'approved'", taskId).map(
      a => JSON.parse(a.data).via,
    ),
    ['produce-gate'],
  );

  const { taskId: codeTask } = await runToReview();
  assert.equal(one<{ status: string }>('SELECT status FROM tasks WHERE id = ?', codeTask)!.status, 'review');
});
