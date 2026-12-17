import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import { one, run as dbRun } from '../../db.js';
import type { TaskRow, RunRow } from '../../db/rows.js';
import type { ClaudeResult } from '../claude.js';
import * as runner from '../runner.js';
import { recoverActiveRuns } from './recovery.js';
import { getStages, type StageState } from './state.js';
import { workspaceDir } from './workspace.js';
import { setTaskRepos } from '../tasks.js';
import { slug } from '../../util.js';
import type { WorkflowDef, StageDef, CheckExhausted } from '../../workflow-schema.js';
import { makeProject, makeRepo, makeTask, makeWorkflow, makeRun, mockClaude } from '../../test/fixtures.js';

// docs/product-tasks-plan.md, Phase 4b: a project-scope stage's judge can send
// a specific repository's block back to redo its part instead of (or before)
// re-running the project-scope stage's own agent. These tests drive that
// model the same way lead.test.ts drives the lead-and-children model: mock
// ./claude.js and ./gitops.js, script each stage's result by cwd, and poll for
// state with vi.waitFor rather than awaiting execute()'s own fire-and-forget
// promise chains directly.

const runClaude = mockClaude();
vi.mock('../claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

const createPr = vi.fn(async () => `https://github.com/acme/repo/pull/${Math.floor(Math.random() * 1000)}`);
const commitAll = vi.fn(async () => true);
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
  diffVsBase: async () => ({ diff: '', stat: ' 1 file changed, 2 insertions(+)\n', ahead: 1 }),
  workingDiffVsBase: async () => ({ diff: '+++ b/src/api.ts\n+export const a = 1;\n', untracked: [] }),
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

// ---------- scripting runClaude by cwd (see lead.test.ts for the rationale) ----------

type Scripted = { kind: 'ok'; value: ClaudeResult } | { kind: 'err'; value: Error } | { kind: 'pending' };

function scriptedClaude(): {
  queue: (cwd: string, ...results: ClaudeResult[]) => void;
} {
  const queues = new Map<string, Scripted[]>();
  let pid = 1000;
  const push = (cwd: string, entry: Scripted) => queues.set(cwd, [...(queues.get(cwd) ?? []), entry]);
  runClaude.mockImplementation((opts: { cwd: string }) => {
    const q = queues.get(opts.cwd);
    const next = q?.shift();
    if (!next) throw new Error(`leadRetarget.test.ts: no scripted runClaude response queued for cwd ${opts.cwd}`);
    return {
      pid: pid++,
      outFile: 'x',
      cancel: vi.fn(),
      promise:
        next.kind === 'ok'
          ? Promise.resolve(next.value)
          : next.kind === 'err'
            ? Promise.reject(next.value)
            : new Promise<ClaudeResult>(() => {}),
    };
  });
  return { queue: (cwd, ...results) => results.forEach(r => push(cwd, { kind: 'ok', value: r })) };
}

function doneResult(summary: string, extra: Record<string, unknown> = {}): ClaudeResult {
  return {
    ok: true,
    sessionId: `s-${Math.random().toString(36).slice(2)}`,
    costUsd: 0.01,
    resultText: `Working.\nFRIDAY_STAGE_RESULT ${JSON.stringify({ status: 'done', summary, ...extra })}`,
  };
}

// A judge session ending the check round with a raw FRIDAY_CHECK_RESULT
// marker, verbatim - these tests build the marker by hand (rather than
// through checks.ts's own protocol text) since what is under test is how
// stage.ts and lead.ts react to a `repo`-carrying finding, not the prompt
// that asks a judge for one.
function judgeResult(marker: string): ClaudeResult {
  return {
    ok: true,
    sessionId: `judge-${Math.random().toString(36).slice(2)}`,
    costUsd: 0.05,
    resultText: `Looked at it.\n${marker}`,
  };
}

// ---------- workflow shape: [project scope, repo implement, project verify (judge)] ----------
//
// The plan's own worked example for this phase: a single repository-scope
// block ahead of a judged verify stage, with verify as the workflow's last
// stage so a pass concludes the task the same way lead.test.ts's
// `verifyLastWorkflow` does.

const JUDGE = {
  model: 'opus',
  prompt: 'judge it across every repository',
  allowedTools: ['Read', 'Glob', 'Grep', 'Bash'],
  maxTurns: 40,
  timeoutMin: 20,
};

function stageDef(id: string, title: string, scope?: 'project'): StageDef {
  return {
    id,
    title,
    model: 'sonnet',
    permissionMode: 'acceptEdits',
    allowedTools: [],
    gate: 'auto',
    retry: 0,
    maxTurns: 30,
    timeoutMin: 15,
    prompt: `${title}, do it.`,
    ...(scope ? { scope } : {}),
  };
}

function retargetWorkflow(rounds: number, onExhausted: CheckExhausted = 'human'): WorkflowDef {
  return {
    name: 'Cross-repo (retarget)',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      stageDef('scope', 'Scope', 'project'),
      stageDef('implement', 'Implement'),
      { ...stageDef('verify', 'Verify', 'project'), check: { judge: JUDGE, rounds, onExhausted } },
    ],
  };
}

function taskRow(taskId: number): TaskRow {
  return one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId)!;
}

function run(id: number): RunRow {
  return one<RunRow>('SELECT * FROM runs WHERE id = ?', id)!;
}

function repoWorktree(taskId: number, repoName: string): string {
  return path.join(workspaceDir(taskRow(taskId)), slug(repoName));
}

beforeEach(() => {
  runClaude.mockReset();
  createPr.mockClear();
  commitAll.mockClear();
  for (const t of [
    'incidents',
    'lessons',
    'questions',
    'runs',
    'tasks',
    'comments',
    'task_activity',
    'followups',
    'task_repos',
    'repos',
    'workflows',
    'projects',
  ])
    dbRun(`DELETE FROM ${t}`);
});

// (a) the verify judge fails its first round naming a repository with a live
// child run: that child alone redoes its implement stage with the finding as
// its brief, its sibling is never touched again, and the second verify round
// passes and concludes the task.
test('a project-scope verify sends a named repository back to redo its part, then passes', async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const web = makeRepo(project.id, { name: 'web' });
  const task = makeTask(project.id, { title: 'Cross-repo change with a bad web implementation' });
  const wf = retargetWorkflow(2);
  const wfId = makeWorkflow(project.id, { name: wf.name, definition: wf }).id;

  const leadCwd = workspaceDir(taskRow(task.id));
  const backendCwd = repoWorktree(task.id, 'backend');
  const webCwd = repoWorktree(task.id, 'web');

  const scripted = scriptedClaude();
  scripted.queue(
    leadCwd,
    doneResult('Backend and web need changes.', { repos: ['backend', 'web'] }),
    doneResult('Looks consistent so far.'),
    judgeResult(
      'FRIDAY_CHECK_RESULT {"verdict":"fail","summary":"The web client calls a shape the backend does not serve.","findings":[{"file":"src/api.ts","line":10,"issue":"wrong request shape","expected":"match the backend response shape","repo":"web"}]}',
    ),
    doneResult('Everything lines up now.'),
    judgeResult('FRIDAY_CHECK_RESULT {"verdict":"pass","summary":"Consistent now."}'),
  );
  scripted.queue(backendCwd, doneResult('Implemented the endpoint.'));
  scripted.queue(webCwd, doneResult('Implemented the client call.'), doneResult('Fixed the shape mismatch.'));

  const [lead] = runner.startTaskForRepos(task.id, wfId, [backend.id, web.id], null);

  await vi.waitFor(() => assert.equal(one<TaskRow>('SELECT * FROM tasks WHERE id = ?', task.id)!.status, 'review'), {
    timeout: 10_000,
  });

  const backendChild = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, backend.id)!;
  const webChild = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, web.id)!;
  assert.equal(run(lead.id).status, 'done');
  assert.equal(backendChild.status, 'done');
  assert.equal(webChild.status, 'done');
  assert.equal(createPr.mock.calls.length, 2, 'one PR per repository, backend included');

  const backendCalls = runClaude.mock.calls.filter(c => (c[0] as { cwd: string }).cwd === backendCwd);
  assert.equal(backendCalls.length, 1, "backend's child was never sent back");

  const webCalls = runClaude.mock.calls.filter(c => (c[0] as { cwd: string }).cwd === webCwd);
  assert.equal(webCalls.length, 2, "web's child redid its implement stage exactly once");
  assert.ok(webCalls[1][0].resume, "web's redo continued its own implement session");
  assert.match(
    webCalls[1][0].prompt ?? '',
    /wrong request shape/,
    "web's redo carried the judge's finding as its brief",
  );

  const verifyStage = getStages(run(lead.id))[2];
  assert.deepEqual(
    verifyStage.rounds?.map(r => r.verdict),
    ['fail', 'pass'],
  );
  assert.match(verifyStage.summary, /Everything lines up now/);
});

// (b) a finding that names no repository is not a retarget at all - it briefs
// the verify stage's own agent within the same check loop, exactly as a
// check's rejection does for any other stage today.
test('a finding naming no repository briefs the verify agent itself, as today', async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const task = makeTask(project.id, { title: 'Single-repository verify' });
  const wf = retargetWorkflow(2);
  const wfId = makeWorkflow(project.id, { name: wf.name, definition: wf }).id;

  const leadCwd = workspaceDir(taskRow(task.id));
  const backendCwd = repoWorktree(task.id, 'backend');

  const scripted = scriptedClaude();
  scripted.queue(
    leadCwd,
    doneResult('Backend needs changes.', { repos: ['backend'] }),
    doneResult('Looks consistent so far.'),
    judgeResult(
      'FRIDAY_CHECK_RESULT {"verdict":"fail","summary":"The report is missing an overview.","findings":[{"file":"docs/overview.md","line":1,"issue":"missing an overview note","expected":"add one"}]}',
    ),
    doneResult('Added the note.'),
    judgeResult('FRIDAY_CHECK_RESULT {"verdict":"pass","summary":"Good now."}'),
  );
  scripted.queue(backendCwd, doneResult('Implemented.'));

  const [lead] = runner.startTaskForRepos(task.id, wfId, [backend.id], null);

  await vi.waitFor(() => assert.equal(one<TaskRow>('SELECT * FROM tasks WHERE id = ?', task.id)!.status, 'review'), {
    timeout: 10_000,
  });

  assert.equal(run(lead.id).status, 'done');
  const backendChild = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, backend.id)!;
  assert.equal(backendChild.status, 'done');

  const backendCalls = runClaude.mock.calls.filter(c => (c[0] as { cwd: string }).cwd === backendCwd);
  assert.equal(backendCalls.length, 1, 'nothing was ever sent back to backend');

  const leadCalls = runClaude.mock.calls.filter(c => (c[0] as { cwd: string }).cwd === leadCwd);
  assert.equal(leadCalls.length, 5, 'scope, then the whole check loop, ran on the lead itself');
  assert.ok(leadCalls[3][0].resume, "the verify agent's own session resumed, in the same runStage call");
  assert.match(leadCalls[3][0].prompt ?? '', /missing an overview note/);

  const verifyStage = getStages(run(lead.id))[2];
  assert.deepEqual(
    verifyStage.rounds?.map(r => r.verdict),
    ['fail', 'pass'],
  );
});

// (c) two retargets in a row, both naming the same repository with different
// findings, use up the check's rounds exactly as an ordinary rejection would
// - the third round never happens; the stage's onExhausted policy (a human
// gate) takes over instead.
test('rounds exhausted after two retargets ends in the onExhausted policy, not a third retarget', async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const web = makeRepo(project.id, { name: 'web' });
  const task = makeTask(project.id, { title: 'Cross-repo change that never converges' });
  const wf = retargetWorkflow(2, 'human');
  const wfId = makeWorkflow(project.id, { name: wf.name, definition: wf }).id;

  const leadCwd = workspaceDir(taskRow(task.id));
  const backendCwd = repoWorktree(task.id, 'backend');
  const webCwd = repoWorktree(task.id, 'web');

  const scripted = scriptedClaude();
  scripted.queue(
    leadCwd,
    doneResult('Backend and web need changes.', { repos: ['backend', 'web'] }),
    doneResult('Looks okay so far.'),
    judgeResult(
      'FRIDAY_CHECK_RESULT {"verdict":"fail","summary":"First mismatch.","findings":[{"file":"src/api.ts","line":5,"issue":"wrong shape v1","expected":"fix v1","repo":"web"}]}',
    ),
    doneResult('Looks okay now.'),
    judgeResult(
      'FRIDAY_CHECK_RESULT {"verdict":"fail","summary":"Second mismatch.","findings":[{"file":"src/api2.ts","line":9,"issue":"wrong shape v2","expected":"fix v2","repo":"web"}]}',
    ),
  );
  scripted.queue(backendCwd, doneResult('Implemented the endpoint.'));
  scripted.queue(webCwd, doneResult('Implemented the client call.'), doneResult('Fixed v1.'));

  const [lead] = runner.startTaskForRepos(task.id, wfId, [backend.id, web.id], null);

  await vi.waitFor(() => assert.equal(run(lead.id).status, 'waiting'), { timeout: 10_000 });
  assert.equal(one<TaskRow>('SELECT * FROM tasks WHERE id = ?', task.id)!.status, 'waiting');

  const question = one<{ kind: string; run_id: number }>(
    `SELECT * FROM questions WHERE run_id = ? ORDER BY id DESC LIMIT 1`,
    lead.id,
  );
  assert.equal(question?.kind, 'check');

  const webCalls = runClaude.mock.calls.filter(c => (c[0] as { cwd: string }).cwd === webCwd);
  assert.equal(webCalls.length, 2, 'web was sent back exactly once, not a second time');

  const verifyStage = getStages(run(lead.id))[2];
  assert.deepEqual(
    verifyStage.rounds?.map(r => r.verdict),
    ['fail', 'fail'],
  );
  assert.equal(verifyStage.status, 'waiting');
});

// (d) a restart landing mid-retarget: recovery reattaches the redoing
// repository like any other running child - the lead's own verify stage,
// sitting `pending` with a retarget recorded, is left alone rather than
// re-run early - and settling that child resumes verify from a fresh attempt.
test('a retarget survives a restart: recovery reattaches the redoing repository, and settling it resumes verify', async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const web = makeRepo(project.id, { name: 'web' });
  const task = makeTask(project.id, { title: 'Cross-repo change, restarted mid-retarget' });
  const wf = retargetWorkflow(2);
  setTaskRepos(task.id, [backend.id, web.id], project.id);

  const leadCwd = workspaceDir(taskRow(task.id));
  const backendCwd = repoWorktree(task.id, 'backend');
  const webCwd = repoWorktree(task.id, 'web');

  const stage = (id: string, status: StageState['status'], summary = ''): StageState => ({
    id,
    title: id,
    status,
    summary,
    session_id: null,
    attempts: 0,
    model: 'sonnet',
  });

  const leadId = makeRun(task.id, project.id, null, {
    scope: 'project',
    workspace: leadCwd,
    workflowName: wf.name,
    workflowDef: wf,
    status: 'running',
    stageIndex: 2,
    stages: [
      stage('scope', 'done', 'Backend and web need changes.'),
      stage('implement', 'done', 'Handled by the project stage'),
      {
        ...stage('verify', 'pending', ''),
        retarget_repos: [web.id],
        retarget_carry: { rejections: 1, lastCheckKey: 'k1', escalated: false },
      },
    ],
    branch: `friday/1-retarget-restart`,
    worktree: leadCwd,
    baseBranch: null,
  }).id;

  makeRun(task.id, project.id, backend.id, {
    scope: 'repo',
    workflowName: wf.name,
    workflowDef: wf,
    status: 'running',
    stageIndex: 2,
    stages: [
      stage('scope', 'done', 'Handled by the project stage'),
      stage('implement', 'done', 'Implemented for backend.'),
      stage('verify', 'pending'),
    ],
    branch: `friday/1-retarget-restart-backend`,
    worktree: backendCwd,
    baseBranch: 'main',
  });

  makeRun(task.id, project.id, web.id, {
    scope: 'repo',
    workflowName: wf.name,
    workflowDef: wf,
    status: 'running',
    stageIndex: 1,
    stages: [
      stage('scope', 'done', 'Handled by the project stage'),
      { ...stage('implement', 'running', ''), session_id: 'sess-web-implement', out_file: 'x', pid: 4242 },
      stage('verify', 'pending'),
    ],
    branch: `friday/1-retarget-restart-web`,
    worktree: webCwd,
    baseBranch: 'main',
  });

  // Web's own reattached call is held open by hand (rather than through
  // scriptedClaude's plain queue) so the moment in between - reattached, but
  // not yet settled - can be inspected without racing a mock that resolves
  // on its own microtask, the way every other test in this file lets its
  // mocked calls do.
  let resolveWeb!: (v: ClaudeResult) => void;
  const webPromise = new Promise<ClaudeResult>(r => (resolveWeb = r));
  const leadQueue: ClaudeResult[] = [
    doneResult('Everything lines up now.'),
    judgeResult('FRIDAY_CHECK_RESULT {"verdict":"pass","summary":"Good now."}'),
  ];
  let pid = 5000;
  runClaude.mockImplementation((opts: { cwd: string }) => {
    if (opts.cwd === webCwd) return { pid: pid++, outFile: 'x', cancel: vi.fn(), promise: webPromise };
    if (opts.cwd === leadCwd) {
      const next = leadQueue.shift();
      if (!next) throw new Error('leadRetarget.test.ts: no scripted response left for the lead');
      return { pid: pid++, outFile: 'x', cancel: vi.fn(), promise: Promise.resolve(next) };
    }
    throw new Error(`leadRetarget.test.ts: unexpected cwd ${opts.cwd}`);
  });

  recoverActiveRuns();

  // Web's own reattached stage is the only thing that (re)started - the
  // lead's verify stage, pending on that same repository, is left alone.
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1, "only web's own stage was reattached"));
  assert.equal(run(leadId).status, 'running');
  assert.deepEqual(getStages(run(leadId))[2].retarget_repos, [web.id]);

  // Web finishes its redo; childSettled notices every named repository is
  // back and resumes the lead at verify - fresh, seeded with the round
  // already spent.
  resolveWeb(doneResult('Fixed the mismatch.'));
  await vi.waitFor(() => assert.equal(run(leadId).status, 'done'), { timeout: 10_000 });
  assert.equal(one<TaskRow>('SELECT * FROM tasks WHERE id = ?', task.id)!.status, 'review');
  assert.equal(getStages(run(leadId))[2].retarget_repos, undefined);
  const leadCalls = runClaude.mock.calls.filter(c => (c[0] as { cwd: string }).cwd === leadCwd);
  assert.equal(leadCalls.length, 2, "verify's fresh attempt ran its worker turn and one judge round");
});
