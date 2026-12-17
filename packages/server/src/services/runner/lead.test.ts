import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import { one, many, run as dbRun } from '../../db.js';
import type { TaskRow, RunRow } from '../../db/rows.js';
import type { ClaudeResult } from '../claude.js';
import * as runner from '../runner.js';
import { recoverActiveRuns } from './recovery.js';
import { markRunFailed } from './lifecycle.js';
import { getStages, type StageState } from './state.js';
import { readRunEvents } from './events.js';
import { workspaceDir } from './workspace.js';
import { taskRepos, setTaskRepos } from '../tasks.js';
import { setRepoRole } from '../repos.js';
import { slug, str } from '../../util.js';
import type { WorkflowDef, StageDef } from '../../workflow-schema.js';
import { makeProject, makeRepo, makeTask, makeWorkflow, makeRun, mockClaude } from '../../test/fixtures.js';

// docs/product-tasks-plan.md, Phase 2d: a workflow with a project-scope stage
// runs as one lead rather than one run per repository - lifecycle.ts's
// startTaskForRepos/execute() and lead.ts's startLeadRun/startRepoBlock/
// childSettled/concludeLead. These tests drive that model the way the rest of
// the runner test suite drives an ordinary run: mock ./claude.js and
// ./gitops.js, script each stage's FRIDAY_STAGE_RESULT, and poll for state
// with vi.waitFor rather than awaiting execute()'s own fire-and-forget promise
// chains directly.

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
  // finalize() checks for a merge left unresolved by the stage before every
  // commit (task #80); none of these runs are merging anything.
  conflictedFiles: async () => [],
  mergeInProgress: async () => false,
  concludeMerge: async () => {},
  abortMerge: async () => {},
  mergeBranch: async () => ({ ok: true, conflicts: [] }),
}));

// No GitHub account is signed in during a test: the run acts as nobody, which
// is the ambient-gh path and keeps the PR step on its normal course.
vi.mock('../githubIdentity.js', () => ({
  writeIdentity: async () => ({ token: null, login: null, source: 'none' }),
  authorFor: async () => null,
  unresolvedNote: () => null,
}));

// ---------- scripting runClaude by cwd ----------
//
// A lead-driven task has several runs (the lead, and one child per repository)
// making runClaude calls at the same time, each in its own worktree/workspace
// (stage.ts's launchTarget passes that as `cwd`). Keying the script by cwd
// rather than by call order is what makes each run's own stage sequence
// independent of how the runner happens to interleave the others.
type Scripted = { kind: 'ok'; value: ClaudeResult } | { kind: 'err'; value: Error } | { kind: 'pending' };

function scriptedClaude(): {
  queue: (cwd: string, ...results: ClaudeResult[]) => void;
  reject: (cwd: string, err: Error) => void;
  pend: (cwd: string) => void;
} {
  const queues = new Map<string, Scripted[]>();
  let pid = 1000;
  const push = (cwd: string, entry: Scripted) => queues.set(cwd, [...(queues.get(cwd) ?? []), entry]);
  runClaude.mockImplementation((opts: { cwd: string }) => {
    const q = queues.get(opts.cwd);
    const next = q?.shift();
    if (!next) throw new Error(`lead.test.ts: no scripted runClaude response queued for cwd ${opts.cwd}`);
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
  return {
    queue: (cwd, ...results) => results.forEach(r => push(cwd, { kind: 'ok', value: r })),
    reject: (cwd, err) => push(cwd, { kind: 'err', value: err }),
    pend: cwd => push(cwd, { kind: 'pending' }),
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

// ---------- workflow shapes ----------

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

// [project, repo, repo, project, repo] - the shape the plan's own worked
// example uses: two repository-scope blocks either side of a middle
// project-scope stage.
function fanOutWorkflow(): WorkflowDef {
  return {
    name: 'Cross-repo',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      stageDef('scope', 'Scope', 'project'),
      stageDef('implement', 'Implement'),
      stageDef('test', 'Test'),
      stageDef('verify', 'Verify', 'project'),
      stageDef('sync', 'Sync with main'),
    ],
  };
}

// [project, repo, project] - the workflow's last stage is project-scope, so
// concludeLead has to finalize the parked children itself (item 5's second
// path) instead of a child ever reaching finalize() on its own.
function verifyLastWorkflow(): WorkflowDef {
  return {
    name: 'Scope then verify',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      stageDef('scope', 'Scope', 'project'),
      stageDef('implement', 'Implement'),
      stageDef('verify', 'Verify', 'project'),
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

// (a) project, repo, repo, project, repo on a three-repo project where the
// scope stage names two of the three: one lead, two children on the
// workspace's worktrees, the children stop at the middle project stage, the
// lead runs it and fans back out, and the task ends in review with the lead
// done.
test('a fan-out workflow runs one lead and one child per named repository, and ends in review', async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const web = makeRepo(project.id, { name: 'web' });
  const mobile = makeRepo(project.id, { name: 'mobile' });
  const task = makeTask(project.id, { title: 'Add the missing endpoints' });
  const wfId = makeWorkflow(project.id, { name: 'Cross-repo', definition: fanOutWorkflow() }).id;

  const leadCwd = workspaceDir(taskRow(task.id));
  const backendCwd = repoWorktree(task.id, 'backend');
  const webCwd = repoWorktree(task.id, 'web');

  // Every stage's response is queued up front: the mocked chain reaction runs
  // in microtasks, faster than a test could poll for an intermediate state and
  // then queue the next round in response to it.
  const scripted = scriptedClaude();
  scripted.queue(
    leadCwd,
    doneResult('Backend and web need changes.', { repos: ['backend', 'web'] }),
    doneResult('Everything lines up.'),
  );
  scripted.queue(
    backendCwd,
    doneResult('Implemented the endpoint.'),
    doneResult('Tests pass.'),
    doneResult('Synced with main.'),
  );
  scripted.queue(
    webCwd,
    doneResult('Implemented the client call.'),
    doneResult('Tests pass.'),
    doneResult('Synced with main.'),
  );

  const [lead] = runner.startTaskForRepos(task.id, wfId, [backend.id, web.id, mobile.id], null);
  assert.equal(lead.scope, 'project');
  assert.equal(lead.repo_id, null);

  // The scope stage's own result decided the task's repositories - not the
  // fallback list startTaskForRepos was called with, which named all three.
  await vi.waitFor(() => assert.deepEqual(taskRepos(task.id).sort(), [backend.id, web.id].sort()));

  const backendChild = await vi.waitFor(() => {
    const r = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, backend.id);
    assert.ok(r, 'no child run was created for backend');
    return r;
  });
  const webChild = await vi.waitFor(() => {
    const r = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, web.id);
    assert.ok(r, 'no child run was created for web');
    return r;
  });
  assert.equal(backendChild.scope, 'repo');
  assert.equal(backendChild.worktree, backendCwd, "the child's worktree is the workspace's own worktree for it");
  assert.equal(webChild.worktree, webCwd);
  assert.equal(
    one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, mobile.id),
    null,
    'mobile was never named, so it gets no run',
  );

  await vi.waitFor(() => assert.equal(one<TaskRow>('SELECT * FROM tasks WHERE id = ?', task.id)!.status, 'review'), {
    timeout: 10_000,
  });

  assert.equal(run(lead.id).status, 'done');
  assert.equal(run(backendChild.id).status, 'done');
  assert.equal(run(webChild.id).status, 'done');
  assert.equal(createPr.mock.calls.length, 2, 'one PR per repository the task fanned out to');

  const leadStages = getStages(run(lead.id));
  assert.match(leadStages[1].summary, /Done in/);
  assert.match(leadStages[1].summary, /backend/);
  assert.match(leadStages[1].summary, /web/);
});

// (b) a workflow with no project-scope stage still creates one run per repo,
// exactly as before this phase - the lead model must never engage for it.
test('a workflow with no project-scope stage still creates one run per repo, not a lead', () => {
  const project = makeProject();
  const a = makeRepo(project.id, { name: 'a' });
  const b = makeRepo(project.id, { name: 'b' });
  const task = makeTask(project.id, { title: 'Touch both repos' });
  const wfId = makeWorkflow(project.id).id; // defaultWorkflowDef: one plain, repo-scope stage

  runClaude.mockReturnValue({ promise: new Promise<ClaudeResult>(() => {}), cancel: vi.fn() });

  const runs = runner.startTaskForRepos(task.id, wfId, [a.id, b.id], null);

  assert.equal(runs.length, 2);
  assert.deepEqual(runs.map(r => r.scope).sort(), ['repo', 'repo']);
  assert.deepEqual(runs.map(r => r.repo_id).sort(), [a.id, b.id].sort());
  assert.equal(
    one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND scope = 'project'`, task.id),
    null,
    'no lead run for a workflow with no project-scope stage',
  );
});

// (c) a child failing its stage fails the lead, naming the repository and the
// stage it failed at - and the sibling that finished cleanly still gets its
// own PR, since its work is real regardless of what happened next door.
test('a child failure fails the lead, naming the repository', async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const web = makeRepo(project.id, { name: 'web' });
  const task = makeTask(project.id, { title: 'Touch two repos, one goes wrong' });
  const wfId = makeWorkflow(project.id, {
    name: 'Cross-repo',
    definition: {
      ...fanOutWorkflow(),
      stages: [stageDef('scope', 'Scope', 'project'), stageDef('implement', 'Implement')],
    },
  }).id;

  const leadCwd = workspaceDir(taskRow(task.id));
  const backendCwd = repoWorktree(task.id, 'backend');
  const webCwd = repoWorktree(task.id, 'web');

  const scripted = scriptedClaude();
  scripted.queue(leadCwd, doneResult('Both need changes.', { repos: ['backend', 'web'] }));
  scripted.reject(backendCwd, new Error('the agent process crashed'));
  scripted.queue(webCwd, doneResult('Implemented cleanly.'));

  const [lead] = runner.startTaskForRepos(task.id, wfId, [backend.id, web.id], null);

  await vi.waitFor(() => assert.equal(run(lead.id).status, 'failed'), { timeout: 10_000 });

  assert.match(run(lead.id).error ?? '', /repository backend failed/);
  assert.match(run(lead.id).error ?? '', /"Implement"/);

  const webChild = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, web.id)!;
  assert.equal(webChild.status, 'done', "the sibling's own finished work is not undone by the other repo's failure");
  assert.equal(createPr.mock.calls.length, 1, 'the sibling that actually finished still gets its PR');

  const backendChild = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, backend.id)!;
  assert.equal(backendChild.status, 'failed');
});

// (d) cancelling the lead cancels every child still active beside it.
test('cancelling the lead cancels its children', async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const web = makeRepo(project.id, { name: 'web' });
  const task = makeTask(project.id, { title: 'Cancel me mid-fan-out' });
  const wfId = makeWorkflow(project.id, { name: 'Cross-repo', definition: fanOutWorkflow() }).id;

  const leadCwd = workspaceDir(taskRow(task.id));
  const backendCwd = repoWorktree(task.id, 'backend');
  const webCwd = repoWorktree(task.id, 'web');

  const scripted = scriptedClaude();
  scripted.queue(leadCwd, doneResult('Both need changes.', { repos: ['backend', 'web'] }));
  scripted.pend(backendCwd);
  scripted.pend(webCwd);

  const [lead] = runner.startTaskForRepos(task.id, wfId, [backend.id, web.id], null);

  const backendChild = await vi.waitFor(() => {
    const r = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, backend.id);
    assert.ok(r);
    return r;
  });
  const webChild = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, web.id)!;
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 3, 'the lead and both children have all started'));

  runner.cancelRun(lead.id);

  assert.equal(run(lead.id).status, 'canceled');
  assert.equal(run(backendChild.id).status, 'canceled');
  assert.equal(run(webChild.id).status, 'canceled');
});

// ---------- Phase 4a: dependency order in the fan-out ----------
//
// docs/product-tasks-plan.md, Phase 4a: a repository-scope block starts its
// children in waves derived from `repos.consumes` rather than all at once - a
// repository that consumes a sibling this same block also names waits for
// that sibling to reach the block's end; an edge to a repository the block
// does not name, or a cycle, never makes anything wait forever.

// (a) three repos where two consume the third: the depended-on repo's child
// is created alone, and the lead's stage summary names who runs and who
// waits. backend's own stage is left pending forever (scripted.pend) so this
// state can be inspected without racing the mocked chain, which otherwise
// resolves through several stages before a test could ever poll for the
// moment in between - the same reason "cancelling the lead cancels its
// children" above pends both of its children rather than letting them run.
test('a repository consumed by two siblings is created alone while they wait on it', async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const web = makeRepo(project.id, { name: 'web', consumes: [backend.id] });
  const mobile = makeRepo(project.id, { name: 'mobile', consumes: [backend.id] });
  const task = makeTask(project.id, { title: 'Add the missing endpoints' });
  const wfId = makeWorkflow(project.id, { name: 'Cross-repo', definition: fanOutWorkflow() }).id;

  const leadCwd = workspaceDir(taskRow(task.id));
  const backendCwd = repoWorktree(task.id, 'backend');

  const scripted = scriptedClaude();
  scripted.queue(leadCwd, doneResult('All three need changes.', { repos: ['backend', 'web', 'mobile'] }));
  // Deliberately nothing queued for web or mobile's cwd: if the block ever
  // fanned out to either before backend settles, the mocked runClaude would
  // throw on the very first call for that cwd instead of silently succeeding.
  scripted.pend(backendCwd);

  const [lead] = runner.startTaskForRepos(task.id, wfId, [backend.id, web.id, mobile.id], null);

  const backendChild = await vi.waitFor(() => {
    const r = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, backend.id);
    assert.ok(r, 'no child run was created for backend');
    return r;
  });
  assert.equal(backendChild.status, 'running');
  assert.equal(
    one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, web.id),
    null,
    'web is waiting on backend, not a real run yet',
  );
  assert.equal(
    one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, mobile.id),
    null,
    'mobile is waiting on backend, not a real run yet',
  );
  const summary = getStages(run(lead.id))[1].summary;
  assert.match(summary, /In backend/);
  assert.match(summary, /web/);
  assert.match(summary, /mobile/);
  assert.match(summary, /wait(s)? for it/);
  assert.deepEqual(getStages(run(lead.id))[1].pending_repos?.slice().sort(), [web.id, mobile.id].sort());
});

// The other half of (a): once the depended-on repository actually reaches
// the block's end, both siblings that were waiting on it are created and the
// block runs to completion like any other.
test('two repos that consume a third are created once it settles, and the block completes', async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const web = makeRepo(project.id, { name: 'web', consumes: [backend.id] });
  const mobile = makeRepo(project.id, { name: 'mobile', consumes: [backend.id] });
  const task = makeTask(project.id, { title: 'Add the missing endpoints' });
  const wfId = makeWorkflow(project.id, { name: 'Cross-repo', definition: fanOutWorkflow() }).id;

  const leadCwd = workspaceDir(taskRow(task.id));
  const backendCwd = repoWorktree(task.id, 'backend');
  const webCwd = repoWorktree(task.id, 'web');
  const mobileCwd = repoWorktree(task.id, 'mobile');

  // Every stage's response is queued up front: the mocked chain reaction runs
  // in microtasks, faster than a test could poll for an intermediate state
  // and then queue the next round in response to it (see the test above,
  // which pends backend instead for exactly this reason).
  const scripted = scriptedClaude();
  scripted.queue(
    leadCwd,
    doneResult('All three need changes.', { repos: ['backend', 'web', 'mobile'] }),
    doneResult('Everything lines up.'),
  );
  scripted.queue(
    backendCwd,
    doneResult('Implemented the endpoint.'),
    doneResult('Tests pass.'),
    doneResult('Synced with main.'),
  );
  scripted.queue(
    webCwd,
    doneResult('Implemented the client call.'),
    doneResult('Tests pass.'),
    doneResult('Synced with main.'),
  );
  scripted.queue(
    mobileCwd,
    doneResult('Implemented the client call.'),
    doneResult('Tests pass.'),
    doneResult('Synced with main.'),
  );

  const [lead] = runner.startTaskForRepos(task.id, wfId, [backend.id, web.id, mobile.id], null);

  const backendChild = await vi.waitFor(() => {
    const r = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, backend.id);
    assert.ok(r, 'no child run was created for backend');
    return r;
  });
  const webChild = await vi.waitFor(() => {
    const r = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, web.id);
    assert.ok(r, 'no child run was created for web once backend settled');
    return r;
  });
  const mobileChild = await vi.waitFor(() => {
    const r = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, mobile.id);
    assert.ok(r, 'no child run was created for mobile once backend settled');
    return r;
  });
  assert.equal(webChild.worktree, webCwd);
  assert.equal(mobileChild.worktree, mobileCwd);

  // By the time both are created, the mocked chain has usually already run
  // them to completion too - so what is checked here is the end state: both
  // launched (proven above) and pending_repos empty once the block is done,
  // rather than trying to catch a "launched but not yet finished" moment the
  // instantly-resolving mocks make unobservable.
  await vi.waitFor(() => assert.equal(one<TaskRow>('SELECT * FROM tasks WHERE id = ?', task.id)!.status, 'review'), {
    timeout: 10_000,
  });
  assert.equal(run(lead.id).status, 'done');
  assert.equal(run(backendChild.id).status, 'done');
  assert.equal(run(webChild.id).status, 'done');
  assert.equal(run(mobileChild.id).status, 'done');
  assert.equal(getStages(run(lead.id))[1].pending_repos, undefined, 'nothing is left pending once the block is done');
  assert.match(getStages(run(lead.id))[1].summary, /Done in/);
  assert.equal(createPr.mock.calls.length, 3, 'one PR per repository the task fanned out to');
});

// (b) a consumes edge to a repository the block does not name is not a real
// ordering constraint - the repository it points at is not part of this
// fan-out at all, so nothing waits on it.
test('a consumes edge to a repository the block does not name never delays anything', async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const infra = makeRepo(project.id, { name: 'infra' });
  const web = makeRepo(project.id, { name: 'web', consumes: [infra.id] });
  const task = makeTask(project.id, { title: 'Touch web only; it names an outside dependency' });
  const wfId = makeWorkflow(project.id, {
    name: 'Cross-repo',
    definition: {
      ...fanOutWorkflow(),
      stages: [stageDef('scope', 'Scope', 'project'), stageDef('implement', 'Implement')],
    },
  }).id;

  const leadCwd = workspaceDir(taskRow(task.id));
  const backendCwd = repoWorktree(task.id, 'backend');
  const webCwd = repoWorktree(task.id, 'web');

  const scripted = scriptedClaude();
  // The scope stage names only backend and web - infra is a real repository
  // in the project, but this block never fans out to it.
  scripted.queue(leadCwd, doneResult('Backend and web need changes.', { repos: ['backend', 'web'] }));
  scripted.queue(backendCwd, doneResult('Implemented.'));
  scripted.queue(webCwd, doneResult('Implemented.'));

  const [lead] = runner.startTaskForRepos(task.id, wfId, [backend.id, web.id], null);

  const backendChild = await vi.waitFor(() => {
    const r = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, backend.id);
    assert.ok(r);
    return r;
  });
  const webChild = await vi.waitFor(() => {
    const r = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, web.id);
    assert.ok(r);
    return r;
  });
  assert.equal(getStages(run(lead.id))[1].pending_repos, undefined, 'nothing was ever left pending');

  await vi.waitFor(() => assert.equal(one<TaskRow>('SELECT * FROM tasks WHERE id = ?', task.id)!.status, 'review'), {
    timeout: 10_000,
  });
  assert.equal(run(backendChild.id).status, 'done');
  assert.equal(run(webChild.id).status, 'done');
  assert.equal(createPr.mock.calls.length, 2);
});

// (c) a cycle (a consumes b, b consumes a) would otherwise wait forever - the
// edge that closes it is dropped, logged as a note on the lead, and both
// repositories still start (one right away, the other once the first
// settles) rather than the block getting stuck.
test('a cycle between two repositories still starts both, with a note about it', async () => {
  const project = makeProject();
  const a = makeRepo(project.id, { name: 'aaa' });
  const b = makeRepo(project.id, { name: 'bbb', consumes: [a.id] });
  // a's own consumes edge is set after b exists, since makeRepo needs the id.
  setRepoRole(project.id, a.id, { consumes: [b.id] });
  const task = makeTask(project.id, { title: 'A cycle between two repos' });
  const wf = verifyLastWorkflow();
  const wfId = makeWorkflow(project.id, { name: wf.name, definition: wf }).id;

  const leadCwd = workspaceDir(taskRow(task.id));
  const aCwd = repoWorktree(task.id, 'aaa');
  const bCwd = repoWorktree(task.id, 'bbb');

  const scripted = scriptedClaude();
  scripted.queue(
    leadCwd,
    doneResult('Both need changes.', { repos: ['aaa', 'bbb'] }),
    doneResult('Everything lines up.'),
  );
  scripted.queue(aCwd, doneResult('Implemented.'));
  scripted.queue(bCwd, doneResult('Implemented.'));

  const [lead] = runner.startTaskForRepos(task.id, wfId, [a.id, b.id], null);

  await vi.waitFor(() => assert.equal(one<TaskRow>('SELECT * FROM tasks WHERE id = ?', task.id)!.status, 'review'), {
    timeout: 10_000,
  });
  assert.equal(run(lead.id).status, 'done');
  const aChild = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, a.id);
  const bChild = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, b.id);
  assert.ok(aChild, 'a still got a run despite the cycle');
  assert.ok(bChild, 'b still got a run despite the cycle');
  assert.equal(aChild.status, 'done');
  assert.equal(bChild.status, 'done');

  const events = readRunEvents(lead.id);
  assert.ok(
    events.some(
      e =>
        e.type === 'note' && /aaa/.test(str(e.text)) && /bbb/.test(str(e.text)) && /cycle|consume/i.test(str(e.text)),
    ),
    'a note event on the lead named the cycle',
  );
});

// (d) a repository others wait on failing takes down the whole block exactly
// as an ordinary child failure does - the repositories waiting on it never
// got a run row in the first place, so there is nothing to undo for them.
test('a failure in a repository others wait on fails the lead and never creates the waiting children', async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const web = makeRepo(project.id, { name: 'web', consumes: [backend.id] });
  const task = makeTask(project.id, { title: 'Backend breaks; web was waiting on it' });
  const wfId = makeWorkflow(project.id, {
    name: 'Cross-repo',
    definition: {
      ...fanOutWorkflow(),
      stages: [stageDef('scope', 'Scope', 'project'), stageDef('implement', 'Implement')],
    },
  }).id;

  const leadCwd = workspaceDir(taskRow(task.id));
  const backendCwd = repoWorktree(task.id, 'backend');

  const scripted = scriptedClaude();
  scripted.queue(leadCwd, doneResult('Both need changes.', { repos: ['backend', 'web'] }));
  scripted.reject(backendCwd, new Error('the agent process crashed'));

  const [lead] = runner.startTaskForRepos(task.id, wfId, [backend.id, web.id], null);

  await vi.waitFor(() => assert.equal(run(lead.id).status, 'failed'), { timeout: 10_000 });
  assert.match(run(lead.id).error ?? '', /repository backend failed/);

  assert.equal(
    one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, web.id),
    null,
    'web was waiting on backend and never got a run at all',
  );
});

// (e) a restart landing mid-wave must neither duplicate the repository
// already running nor lose track of the one still waiting on it.
test('restarting mid-wave creates nothing new and keeps the pending list', async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const web = makeRepo(project.id, { name: 'web', consumes: [backend.id] });
  const task = makeTask(project.id, { title: 'Backend still running, web waits on it' });
  const wf = verifyLastWorkflow();
  const leadCwd = workspaceDir(taskRow(task.id));
  const backendCwd = repoWorktree(task.id, 'backend');
  setTaskRepos(task.id, [backend.id, web.id], project.id);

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
    workflowId: undefined,
    workflowName: wf.name,
    workflowDef: wf,
    status: 'running',
    stageIndex: 1,
    stages: [
      stage('scope', 'done', 'Backend and web need changes.'),
      { ...stage('implement', 'running', 'In backend; web waits for it'), pending_repos: [web.id] },
      stage('verify', 'pending'),
    ],
    branch: `friday/1-mid-wave`,
    worktree: leadCwd,
    baseBranch: null,
  }).id;

  makeRun(task.id, project.id, backend.id, {
    scope: 'repo',
    workspace: null,
    workflowName: wf.name,
    workflowDef: wf,
    status: 'running',
    stageIndex: 1,
    stages: [
      stage('scope', 'done', 'Handled by the project stage'),
      stage('implement', 'running'),
      stage('verify', 'pending'),
    ],
    branch: `friday/1-mid-wave-backend`,
    worktree: backendCwd,
    baseBranch: 'main',
  });

  const scripted = scriptedClaude();
  scripted.pend(backendCwd); // backend's stage restarts and is left running - nothing about it resolves in this test

  recoverActiveRuns();

  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1, "only backend's own stage was (re)started"));

  assert.equal(
    one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, web.id),
    null,
    'web is still only pending, not a real run',
  );
  assert.deepEqual(getStages(run(leadId))[1].pending_repos, [web.id], 'the pending list survived the restart');
  assert.equal(run(leadId).status, 'running');
});

// (e)+(f) share a workflow whose last stage is project-scope, so concluding
// the task means finalizing every parked child and then concluding once -
// item 5's second path. (e) reaches that state through a restart instead of a
// live run: recoverActiveRuns() is what has to notice the block already ended
// and carry the lead forward.
function seedVerifyLastLead(): {
  taskId: number;
  wf: WorkflowDef;
  leadCwd: string;
  backendCwd: string;
  webCwd: string;
  leadId: number;
  backendId: number;
  webId: number;
} {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const web = makeRepo(project.id, { name: 'web' });
  const task = makeTask(project.id, { title: 'Scope then verify across two repos' });
  const wf = verifyLastWorkflow();
  const leadCwd = workspaceDir(taskRow(task.id));
  const backendCwd = repoWorktree(task.id, 'backend');
  const webCwd = repoWorktree(task.id, 'web');
  setTaskRepos(task.id, [backend.id, web.id], project.id);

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
    workflowId: undefined,
    workflowName: wf.name,
    workflowDef: wf,
    status: 'running',
    stageIndex: 1,
    stages: [
      stage('scope', 'done', 'Backend and web need changes.'),
      stage('implement', 'running', 'In the repositories'),
      stage('verify', 'pending'),
    ],
    branch: `friday/1-scope-then-verify`,
    worktree: leadCwd,
    baseBranch: null,
  }).id;

  const childStages = (repoName: string) => [
    stage('scope', 'done', 'Handled by the project stage'),
    stage('implement', 'done', `Implemented for ${repoName}.`),
    stage('verify', 'pending'),
  ];
  const backendId = makeRun(task.id, project.id, backend.id, {
    scope: 'repo',
    workspace: null,
    workflowName: wf.name,
    workflowDef: wf,
    status: 'running',
    stageIndex: 2,
    stages: childStages('backend'),
    branch: `friday/1-scope-then-verify-backend`,
    worktree: backendCwd,
    baseBranch: 'main',
  }).id;
  const webId = makeRun(task.id, project.id, web.id, {
    scope: 'repo',
    workspace: null,
    workflowName: wf.name,
    workflowDef: wf,
    status: 'running',
    stageIndex: 2,
    stages: childStages('web'),
    branch: `friday/1-scope-then-verify-web`,
    worktree: webCwd,
    baseBranch: 'main',
  }).id;

  return { taskId: task.id, wf, leadCwd, backendCwd, webCwd, leadId, backendId, webId };
}

test("a project-scope stage as the workflow's last stage finalizes the children then concludes once", async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const web = makeRepo(project.id, { name: 'web' });
  const task = makeTask(project.id, { title: 'Scope then verify, live' });
  const wfId = makeWorkflow(project.id, { name: 'Scope then verify', definition: verifyLastWorkflow() }).id;

  const leadCwd = workspaceDir(taskRow(task.id));
  const backendCwd = repoWorktree(task.id, 'backend');
  const webCwd = repoWorktree(task.id, 'web');

  const scripted = scriptedClaude();
  scripted.queue(leadCwd, doneResult('Both need changes.', { repos: ['backend', 'web'] }));
  scripted.queue(backendCwd, doneResult('Implemented.'));
  scripted.queue(webCwd, doneResult('Implemented.'));
  scripted.queue(leadCwd, doneResult('Everything lines up.'));

  const [lead] = runner.startTaskForRepos(task.id, wfId, [backend.id, web.id], null);

  await vi.waitFor(() => assert.equal(run(lead.id).status, 'done'), { timeout: 10_000 });
  assert.equal(one<TaskRow>('SELECT * FROM tasks WHERE id = ?', task.id)!.status, 'review');

  const conclusions = many<{ body: string }>(
    `SELECT body FROM comments WHERE task_id = ? AND kind = 'friday' AND body LIKE 'Run #%complete (workflow%'`,
    task.id,
  );
  assert.equal(conclusions.length, 1, 'the task concludes with exactly one summary comment, not one per child');
});

// Board bug: a child's own copy of the stages array is initialized once, at
// creation, and never touched again for a project-scope stage - which is the
// lead's to run, not the child's - so without mirrorLeadStage (lead.ts calls
// it from lifecycle.ts's execute() once runStage returns 'done') a stage the
// lead already completed on the task's behalf sat "pending" forever in a
// child's own board strip.
test("a completed project-scope stage mirrors its done state onto every child's own stage array", async () => {
  const project = makeProject();
  const backend = makeRepo(project.id, { name: 'backend' });
  const web = makeRepo(project.id, { name: 'web' });
  const task = makeTask(project.id, { title: 'Scope then verify across two repos' });
  const wfId = makeWorkflow(project.id, { name: 'Scope then verify', definition: verifyLastWorkflow() }).id;

  const leadCwd = workspaceDir(taskRow(task.id));
  const backendCwd = repoWorktree(task.id, 'backend');
  const webCwd = repoWorktree(task.id, 'web');

  const scripted = scriptedClaude();
  scripted.queue(leadCwd, doneResult('Both need changes.', { repos: ['backend', 'web'] }));
  scripted.queue(backendCwd, doneResult('Implemented.'));
  scripted.queue(webCwd, doneResult('Implemented.'));
  scripted.queue(leadCwd, doneResult('Everything lines up.'));

  const [lead] = runner.startTaskForRepos(task.id, wfId, [backend.id, web.id], null);

  await vi.waitFor(() => assert.equal(run(lead.id).status, 'done'), { timeout: 10_000 });

  // verifyLastWorkflow is [scope(project,0), implement(repo,1), verify(project,2)] -
  // the lead runs "verify" itself, at index 2, once both children reach the
  // block's end.
  const leadStages = getStages(run(lead.id));
  const backendChild = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, backend.id)!;
  const webChild = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND repo_id = ?`, task.id, web.id)!;
  const backendStages = getStages(backendChild);
  const webStages = getStages(webChild);

  assert.equal(backendStages[2].status, 'done', "the child's own copy of the verify stage mirrors the lead's");
  assert.equal(webStages[2].status, 'done');
  assert.equal(backendStages[2].summary, leadStages[2].summary);
  assert.equal(webStages[2].summary, leadStages[2].summary);
});

test('recovery advances a lead whose children are all already at the block end', async () => {
  const seed = seedVerifyLastLead();
  const scripted = scriptedClaude();
  scripted.queue(seed.leadCwd, doneResult('Everything lines up.'));

  recoverActiveRuns();

  await vi.waitFor(() => assert.equal(run(seed.leadId).status, 'done'), { timeout: 10_000 });
  assert.equal(one<TaskRow>('SELECT * FROM tasks WHERE id = ?', seed.taskId)!.status, 'review');
  assert.match(getStages(run(seed.leadId))[1].summary, /Done in/);
  assert.equal(run(seed.backendId).status, 'done');
  assert.equal(run(seed.webId).status, 'done');
});

// A sanity check that markRunFailed on an ordinary (non-lead) run never
// touches childSettled's queries in a way that throws - it is a no-op for a
// task that has no lead.
test('markRunFailed on an ordinary run is unaffected by the lead machinery', () => {
  const project = makeProject();
  const repo = makeRepo(project.id);
  const task = makeTask(project.id);
  const wf = makeWorkflow(project.id).id;
  const r = makeRun(task.id, project.id, repo.id, { workflowId: wf, status: 'running' });
  markRunFailed(r.id, 'boom');
  assert.equal(run(r.id).status, 'failed');
});
