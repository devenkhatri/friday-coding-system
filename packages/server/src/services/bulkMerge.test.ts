import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, run as dbRun } from '../db.js';
import { nowIso } from '../util.js';
import { makeProject, makeRepo, makeRun, makeTask, mockClaude } from '../test/fixtures.js';
import * as bulkMerge from './bulkMerge.js';

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...(args as [])),
}));

const prState = vi.fn();
const prMergeable = vi.fn();
const mergePr = vi.fn();
const fetchOrigin = vi.fn(async () => {});
const mergeBranch = vi.fn();
const conflictedFiles = vi.fn(async () => [] as string[]);
const mergeInProgress = vi.fn(async () => false);
const concludeMerge = vi.fn(async () => {});
const abortMerge = vi.fn(async () => {});
const push = vi.fn(async () => {});
const defaultBranch = vi.fn(async () => 'main');
vi.mock('./gitops.js', () => ({
  prState: (...args: unknown[]) => prState(...(args as [])),
  prMergeable: (...args: unknown[]) => prMergeable(...(args as [])),
  mergePr: (...args: unknown[]) => mergePr(...(args as [])),
  fetchOrigin: (...args: unknown[]) => fetchOrigin(...(args as [])),
  mergeBranch: (...args: unknown[]) => mergeBranch(...(args as [])),
  conflictedFiles: (...args: unknown[]) => conflictedFiles(...(args as [])),
  mergeInProgress: (...args: unknown[]) => mergeInProgress(...(args as [])),
  concludeMerge: (...args: unknown[]) => concludeMerge(...(args as [])),
  abortMerge: (...args: unknown[]) => abortMerge(...(args as [])),
  push: (...args: unknown[]) => push(...(args as [])),
  defaultBranch: (...args: unknown[]) => defaultBranch(...(args as [])),
}));

const writeIdentity = vi.fn(async () => ({ token: null, login: null, source: 'none' as const }));
const authorFor = vi.fn(async () => null);
vi.mock('./githubIdentity.js', () => ({
  writeIdentity: (...args: unknown[]) => writeIdentity(...(args as [])),
  authorFor: (...args: unknown[]) => authorFor(...(args as [])),
}));

const activity = vi.fn();
const cleanupTaskWorktree = vi.fn(async () => {});
const ensureTaskWorktree = vi.fn();
vi.mock('./runner.js', () => ({
  activity: (...args: unknown[]) => activity(...(args as [])),
  cleanupTaskWorktree: (...args: unknown[]) => cleanupTaskWorktree(...(args as [])),
  ensureTaskWorktree: (...args: unknown[]) => ensureTaskWorktree(...(args as [])),
}));

function newProject(): number {
  return makeProject().id;
}

function newRepo(projectId: number): number {
  return makeRepo(projectId, { hasRemote: true }).id;
}

function makeReviewTask(projectId: number, title: string, position: number): number {
  return makeTask(projectId, { title, status: 'review', position }).id;
}

function newRun(taskId: number, projectId: number, repoId: number, prUrl: string): number {
  return makeRun(taskId, projectId, repoId, {
    branch: `friday/task-${taskId}`,
    worktree: `/tmp/wt-${taskId}`,
    prUrl,
    finishedAt: nowIso(),
  }).id;
}

beforeEach(() => {
  for (const fn of [
    runClaude,
    prState,
    prMergeable,
    mergePr,
    fetchOrigin,
    mergeBranch,
    conflictedFiles,
    mergeInProgress,
    concludeMerge,
    abortMerge,
    push,
    defaultBranch,
    writeIdentity,
    authorFor,
    activity,
    cleanupTaskWorktree,
    ensureTaskWorktree,
  ])
    fn.mockReset();
  conflictedFiles.mockResolvedValue([]);
  mergeInProgress.mockResolvedValue(false);
  fetchOrigin.mockResolvedValue(undefined);
  writeIdentity.mockResolvedValue({ token: null, login: null, source: 'none' });
  authorFor.mockResolvedValue(null);
  push.mockResolvedValue(undefined);
  for (const t of ['runs', 'tasks', 'comments', 'task_activity', 'repos', 'projects']) dbRun(`DELETE FROM ${t}`);
});

test('a clean PR merges and moves its task to done', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = makeReviewTask(projectId, 'Clean merge', 1000);
  newRun(taskId, projectId, repoId, 'https://github.com/x/y/pull/1');

  prState.mockResolvedValue({ state: 'OPEN', mergedAt: null });
  prMergeable.mockResolvedValue({ mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' });
  mergePr.mockResolvedValue({ ok: true });

  const job = bulkMerge.startMergeAll(projectId, 1);
  assert.equal(job.items.length, 1);
  await vi.waitFor(() => assert.equal(bulkMerge.jobFor(projectId)?.status, 'done'));

  const finished = bulkMerge.jobFor(projectId)!;
  assert.equal(finished.items[0].status, 'merged');
  assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'done');
  assert.equal(cleanupTaskWorktree.mock.calls.length, 1);
  assert.equal(mergeBranch.mock.calls.length, 0, 'a clean PR never touches the worktree');
});

test('a conflicting PR is resolved in the worktree and then merges', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = makeReviewTask(projectId, 'Conflicted merge', 1000);
  const runId = newRun(taskId, projectId, repoId, 'https://github.com/x/y/pull/2');
  const run = one<any>('SELECT * FROM runs WHERE id = ?', runId);
  ensureTaskWorktree.mockResolvedValue(run);

  prState.mockResolvedValue({ state: 'OPEN', mergedAt: null });
  prMergeable.mockResolvedValueOnce({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' });
  mergeBranch.mockResolvedValueOnce({ ok: false, conflicts: ['a.txt'] });
  runClaude.mockReturnValueOnce({ promise: Promise.resolve({ ok: true, resultText: 'resolved' }) });
  // Conflicts are gone and the agent already concluded the merge itself.
  conflictedFiles.mockResolvedValueOnce([]);
  mergeInProgress.mockResolvedValueOnce(false);
  mergePr.mockResolvedValueOnce({ ok: true });

  bulkMerge.startMergeAll(projectId, 1);
  await vi.waitFor(() => assert.equal(bulkMerge.jobFor(projectId)?.status, 'done'));

  const finished = bulkMerge.jobFor(projectId)!;
  assert.equal(finished.items[0].status, 'merged');
  assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'done');
  assert.equal(runClaude.mock.calls.length, 1, 'the reconciler ran exactly once');
  assert.equal(push.mock.calls.length, 1, 'the resolved branch was pushed before retrying the merge');
  assert.equal(mergePr.mock.calls.length, 1);
});

test('a conflict the agent cannot resolve is left in review, not merged', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = makeReviewTask(projectId, 'Unresolvable', 1000);
  const runId = newRun(taskId, projectId, repoId, 'https://github.com/x/y/pull/3');
  const run = one<any>('SELECT * FROM runs WHERE id = ?', runId);
  ensureTaskWorktree.mockResolvedValue(run);

  prState.mockResolvedValue({ state: 'OPEN', mergedAt: null });
  prMergeable.mockResolvedValue({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' });
  mergeBranch.mockResolvedValueOnce({ ok: false, conflicts: ['a.txt'] });
  runClaude.mockReturnValueOnce({ promise: Promise.resolve({ ok: true, resultText: 'gave up' }) });
  conflictedFiles.mockResolvedValueOnce(['a.txt']); // still conflicted after the agent ran

  bulkMerge.startMergeAll(projectId, 1);
  await vi.waitFor(() => assert.equal(bulkMerge.jobFor(projectId)?.status, 'done'));

  const finished = bulkMerge.jobFor(projectId)!;
  assert.equal(finished.items[0].status, 'failed');
  assert.ok(finished.items[0].error?.includes('conflict'));
  assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'review');
  assert.equal(abortMerge.mock.calls.length, 1);
  assert.equal(mergePr.mock.calls.length, 0, 'never retries the merge once the conflict is unresolved');
  const comment = one<any>('SELECT body FROM comments WHERE task_id = ?', taskId);
  assert.ok(comment?.body.includes('pull/3'));
});

test('a merge that fails for a reason other than conflicts stays in review', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = makeReviewTask(projectId, 'Blocked by CI', 1000);
  newRun(taskId, projectId, repoId, 'https://github.com/x/y/pull/4');

  prState.mockResolvedValue({ state: 'OPEN', mergedAt: null });
  prMergeable.mockResolvedValue({ mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED' });
  mergePr.mockResolvedValue({ ok: false, error: 'required status check has not succeeded' });

  bulkMerge.startMergeAll(projectId, 1);
  await vi.waitFor(() => assert.equal(bulkMerge.jobFor(projectId)?.status, 'done'));

  const finished = bulkMerge.jobFor(projectId)!;
  assert.equal(finished.items[0].status, 'failed');
  assert.equal(finished.items[0].error, 'required status check has not succeeded');
  assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'review');
  assert.equal(mergeBranch.mock.calls.length, 0, 'a non-conflict failure never touches the worktree');
});

test('a task moved out of Review before its turn is skipped, not merged', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const first = makeReviewTask(projectId, 'First', 1000);
  const second = makeReviewTask(projectId, 'Second', 2000);
  newRun(first, projectId, repoId, 'https://github.com/x/y/pull/7');
  newRun(second, projectId, repoId, 'https://github.com/x/y/pull/8');

  prState.mockResolvedValue({ state: 'OPEN', mergedAt: null });
  prMergeable.mockResolvedValue({ mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' });
  const deferredMerge = { resolve: (_v: unknown) => {} };
  mergePr.mockReturnValueOnce(
    new Promise(res => {
      deferredMerge.resolve = res;
    }),
  );

  bulkMerge.startMergeAll(projectId, 1);
  // While the first item is still in flight, the second task gets dragged out of Review by hand.
  dbRun(`UPDATE tasks SET status = 'backlog' WHERE id = ?`, second);
  deferredMerge.resolve({ ok: true });
  mergePr.mockResolvedValue({ ok: true });

  await vi.waitFor(() => assert.equal(bulkMerge.jobFor(projectId)?.status, 'done'));

  const finished = bulkMerge.jobFor(projectId)!;
  assert.equal(finished.items[0].status, 'merged');
  assert.equal(finished.items[1].status, 'failed');
  assert.equal(finished.items[1].error, 'no longer in review');
  assert.equal(
    one<any>('SELECT status FROM tasks WHERE id = ?', second)!.status,
    'backlog',
    'left exactly where the human put it',
  );
});

test('a Review task with no pull request on it fails without touching git', async () => {
  const projectId = newProject();
  makeReviewTask(projectId, 'Never ran', 1000);

  bulkMerge.startMergeAll(projectId, 1);
  await vi.waitFor(() => assert.equal(bulkMerge.jobFor(projectId)?.status, 'done'));

  const finished = bulkMerge.jobFor(projectId)!;
  assert.equal(finished.items[0].status, 'failed');
  assert.equal(finished.items[0].error, 'no pull request found for this task');
  assert.equal(prState.mock.calls.length, 0);
});

test('a conflict whose worktree cannot be prepared is left in review', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = makeReviewTask(projectId, 'No worktree', 1000);
  newRun(taskId, projectId, repoId, 'https://github.com/x/y/pull/9');
  ensureTaskWorktree.mockResolvedValue(null);

  prState.mockResolvedValue({ state: 'OPEN', mergedAt: null });
  prMergeable.mockResolvedValue({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' });

  bulkMerge.startMergeAll(projectId, 1);
  await vi.waitFor(() => assert.equal(bulkMerge.jobFor(projectId)?.status, 'done'));

  const finished = bulkMerge.jobFor(projectId)!;
  assert.equal(finished.items[0].status, 'failed');
  assert.ok(finished.items[0].error?.includes('conflict'));
  assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'review');
  assert.equal(runClaude.mock.calls.length, 0, 'never spins up an agent with nowhere to run it');
  assert.equal(mergeBranch.mock.calls.length, 0);
});

test('a resolved conflict that fails to push is left in review, not retried against a stale PR', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const taskId = makeReviewTask(projectId, 'Push fails', 1000);
  const runId = newRun(taskId, projectId, repoId, 'https://github.com/x/y/pull/10');
  const run = one<any>('SELECT * FROM runs WHERE id = ?', runId);
  ensureTaskWorktree.mockResolvedValue(run);

  prState.mockResolvedValue({ state: 'OPEN', mergedAt: null });
  prMergeable.mockResolvedValueOnce({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' });
  mergeBranch.mockResolvedValueOnce({ ok: false, conflicts: ['a.txt'] });
  runClaude.mockReturnValueOnce({ promise: Promise.resolve({ ok: true, resultText: 'resolved' }) });
  conflictedFiles.mockResolvedValueOnce([]);
  mergeInProgress.mockResolvedValueOnce(false);
  push.mockRejectedValueOnce(new Error('remote rejected'));

  bulkMerge.startMergeAll(projectId, 1);
  await vi.waitFor(() => assert.equal(bulkMerge.jobFor(projectId)?.status, 'done'));

  const finished = bulkMerge.jobFor(projectId)!;
  assert.equal(finished.items[0].status, 'failed');
  assert.ok(finished.items[0].error?.includes('conflict'));
  assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'review');
  assert.equal(mergePr.mock.calls.length, 0, 'never retries the merge once the push failed');
});

test('review tasks are queued in board order, and a second press reuses the running job', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const second = makeReviewTask(projectId, 'Second in line', 2000);
  const first = makeReviewTask(projectId, 'First in line', 1000);
  newRun(first, projectId, repoId, 'https://github.com/x/y/pull/5');
  newRun(second, projectId, repoId, 'https://github.com/x/y/pull/6');

  prState.mockResolvedValue({ state: 'OPEN', mergedAt: null });
  prMergeable.mockResolvedValue({ mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' });
  const deferredMerge = { resolve: (_v: unknown) => {} };
  mergePr.mockReturnValueOnce(
    new Promise(res => {
      deferredMerge.resolve = res;
    }),
  );

  const job = bulkMerge.startMergeAll(projectId, 1);
  assert.deepEqual(
    job.items.map(i => i.task_id),
    [first, second],
    'queued in board (position) order',
  );

  const again = bulkMerge.startMergeAll(projectId, 1);
  assert.equal(again, job, 'a second press while running returns the same job, not a new one');

  deferredMerge.resolve({ ok: true });
  mergePr.mockResolvedValue({ ok: true });
  await vi.waitFor(() => assert.equal(bulkMerge.jobFor(projectId)?.status, 'done'));
});

test('a taskIds scope merges only those tasks, leaving other Review tasks untouched', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  const chosen = makeReviewTask(projectId, 'In the filtered view', 1000);
  const other = makeReviewTask(projectId, 'Filtered out', 2000);
  newRun(chosen, projectId, repoId, 'https://github.com/x/y/pull/11');
  newRun(other, projectId, repoId, 'https://github.com/x/y/pull/12');

  prState.mockResolvedValue({ state: 'OPEN', mergedAt: null });
  prMergeable.mockResolvedValue({ mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' });
  mergePr.mockResolvedValue({ ok: true });

  const job = bulkMerge.startMergeAll(projectId, 1, [chosen]);
  assert.deepEqual(
    job.items.map(i => i.task_id),
    [chosen],
    'only the scoped task is queued',
  );

  await vi.waitFor(() => assert.equal(bulkMerge.jobFor(projectId)?.status, 'done'));

  assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', chosen)!.status, 'done');
  assert.equal(
    one<any>('SELECT status FROM tasks WHERE id = ?', other)!.status,
    'review',
    'left alone; it was never in scope',
  );
});

// docs/product-tasks-plan.md, Phase 4c: a task can carry more than one PR (a
// plain multi-repo task, or the children of a lead), merged in
// repos.mergeOrder's dependency order rather than only ever the newest run.

test('a multi-repo task merges its PRs in dependency order, and states that order up front', async () => {
  const projectId = newProject();
  const backend = makeRepo(projectId, { name: 'backend', hasRemote: true });
  const web = makeRepo(projectId, { name: 'web', hasRemote: true, consumes: [backend.id] });
  const taskId = makeReviewTask(projectId, 'Cross-repo change', 1000);
  // The web run was created (and so has the higher run id) before the backend
  // one finished its own PR - order must come from repos.consumes, never run id.
  makeRun(taskId, projectId, web.id, {
    branch: `friday/${taskId}-web`,
    worktree: `/tmp/wt-${taskId}-web`,
    prUrl: 'https://github.com/x/y/pull/20',
    finishedAt: nowIso(),
  });
  makeRun(taskId, projectId, backend.id, {
    branch: `friday/${taskId}-backend`,
    worktree: `/tmp/wt-${taskId}-backend`,
    prUrl: 'https://github.com/x/y/pull/21',
    finishedAt: nowIso(),
  });

  prState.mockResolvedValue({ state: 'OPEN', mergedAt: null });
  prMergeable.mockResolvedValue({ mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' });
  mergePr.mockResolvedValue({ ok: true });

  const job = bulkMerge.startMergeAll(projectId, 1);
  assert.deepEqual(job.items[0].repos, ['backend', 'web'], 'the order is known before merging even starts');

  await vi.waitFor(() => assert.equal(bulkMerge.jobFor(projectId)?.status, 'done'));

  const finished = bulkMerge.jobFor(projectId)!;
  assert.equal(finished.items[0].status, 'merged');
  assert.deepEqual(
    mergePr.mock.calls.map(c => c[1]),
    ['https://github.com/x/y/pull/21', 'https://github.com/x/y/pull/20'],
    'backend (which web consumes) merges before web',
  );
  assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'done');
});

test('the order follows repos.consumes, not alphabetical accident', async () => {
  const projectId = newProject();
  // Alphabetically "alpha" sorts before "zebra" - deliberately naming the
  // consumer before the one it consumes proves the order genuinely comes from
  // repos.consumes, not from a mergeOrder that quietly only ever sorted by name.
  const zebra = makeRepo(projectId, { name: 'zebra', hasRemote: true });
  const alpha = makeRepo(projectId, { name: 'alpha', hasRemote: true, consumes: [zebra.id] });
  const taskId = makeReviewTask(projectId, 'Reversed alphabetically', 1000);
  makeRun(taskId, projectId, alpha.id, {
    branch: `friday/${taskId}-alpha`,
    worktree: `/tmp/wt-${taskId}-alpha`,
    prUrl: 'https://github.com/x/y/pull/40',
    finishedAt: nowIso(),
  });
  makeRun(taskId, projectId, zebra.id, {
    branch: `friday/${taskId}-zebra`,
    worktree: `/tmp/wt-${taskId}-zebra`,
    prUrl: 'https://github.com/x/y/pull/41',
    finishedAt: nowIso(),
  });

  prState.mockResolvedValue({ state: 'OPEN', mergedAt: null });
  prMergeable.mockResolvedValue({ mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' });
  mergePr.mockResolvedValue({ ok: true });

  const job = bulkMerge.startMergeAll(projectId, 1);
  assert.deepEqual(job.items[0].repos, ['zebra', 'alpha'], 'zebra first, even though it sorts after alpha by name');

  await vi.waitFor(() => assert.equal(bulkMerge.jobFor(projectId)?.status, 'done'));
  assert.deepEqual(
    mergePr.mock.calls.map(c => c[1]),
    ['https://github.com/x/y/pull/41', 'https://github.com/x/y/pull/40'],
  );
});

test('a failed merge on an earlier repository stops a later one from being attempted, and names which one failed', async () => {
  const projectId = newProject();
  const backend = makeRepo(projectId, { name: 'backend', hasRemote: true });
  const web = makeRepo(projectId, { name: 'web', hasRemote: true, consumes: [backend.id] });
  const taskId = makeReviewTask(projectId, 'Cross-repo change', 1000);
  makeRun(taskId, projectId, backend.id, {
    branch: `friday/${taskId}-backend`,
    worktree: `/tmp/wt-${taskId}-backend`,
    prUrl: 'https://github.com/x/y/pull/30',
    finishedAt: nowIso(),
  });
  makeRun(taskId, projectId, web.id, {
    branch: `friday/${taskId}-web`,
    worktree: `/tmp/wt-${taskId}-web`,
    prUrl: 'https://github.com/x/y/pull/31',
    finishedAt: nowIso(),
  });

  prState.mockResolvedValue({ state: 'OPEN', mergedAt: null });
  prMergeable.mockResolvedValue({ mergeable: 'MERGEABLE', mergeStateStatus: 'BLOCKED' });
  mergePr.mockResolvedValue({ ok: false, error: 'required status check has not succeeded' });

  bulkMerge.startMergeAll(projectId, 1);
  await vi.waitFor(() => assert.equal(bulkMerge.jobFor(projectId)?.status, 'done'));

  const finished = bulkMerge.jobFor(projectId)!;
  assert.equal(finished.items[0].status, 'failed');
  assert.equal(finished.items[0].error, 'backend: required status check has not succeeded');
  assert.equal(mergePr.mock.calls.length, 1, 'web is never attempted once backend fails');
  assert.equal(
    one<any>('SELECT status FROM tasks WHERE id = ?', taskId)!.status,
    'review',
    'left in review rather than partially merged',
  );
});

// docs/product-tasks-plan.md, Phase 4c gap fix: ensureTaskWorktree(taskId, repoId)
// lets Merge All revive the conflicting repository's own worktree rather than only
// ever the task's newest run overall, so the second (or third) PR of a multi-repo
// task can have its conflict resolved instead of being refused.
test("a conflict on the second repository of a multi-repo task is resolved in that repository's own worktree", async () => {
  const projectId = newProject();
  const backend = makeRepo(projectId, { name: 'backend', hasRemote: true });
  const web = makeRepo(projectId, { name: 'web', hasRemote: true, consumes: [backend.id] });
  const taskId = makeReviewTask(projectId, 'Cross-repo change', 1000);
  makeRun(taskId, projectId, backend.id, {
    branch: `friday/${taskId}-backend`,
    worktree: `/tmp/wt-${taskId}-backend`,
    prUrl: 'https://github.com/x/y/pull/50',
    finishedAt: nowIso(),
  });
  const webRunId = makeRun(taskId, projectId, web.id, {
    branch: `friday/${taskId}-web`,
    worktree: `/tmp/wt-${taskId}-web`,
    prUrl: 'https://github.com/x/y/pull/51',
    finishedAt: nowIso(),
  }).id;
  const webRun = one<any>('SELECT * FROM runs WHERE id = ?', webRunId);

  // Only the web run is ever handed back, and only when asked for web's own
  // repo_id - proving the resolution never reaches for backend's worktree by
  // mistake just because backend's run happens to be older.
  ensureTaskWorktree.mockImplementation(async (_taskId: unknown, repoId: unknown) =>
    repoId === web.id ? webRun : null,
  );

  prState.mockResolvedValue({ state: 'OPEN', mergedAt: null });
  // backend (merged first, since web consumes it) is clean throughout; web
  // conflicts on its first mergeability check and is clean on the retry after
  // the conflict is resolved, the way GitHub would report it once the branch
  // no longer conflicts with the base branch.
  let webChecks = 0;
  prMergeable.mockImplementation(async (_repoPath: string, url: string) => {
    if (url !== 'https://github.com/x/y/pull/51') return { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' };
    webChecks += 1;
    return webChecks === 1
      ? { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }
      : { mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' };
  });
  mergeBranch.mockResolvedValueOnce({ ok: false, conflicts: ['a.txt'] });
  runClaude.mockReturnValueOnce({ promise: Promise.resolve({ ok: true, resultText: 'resolved' }) });
  conflictedFiles.mockResolvedValueOnce([]);
  mergeInProgress.mockResolvedValueOnce(false);
  mergePr.mockResolvedValue({ ok: true });

  const job = bulkMerge.startMergeAll(projectId, 1);
  assert.deepEqual(job.items[0].repos, ['backend', 'web']);

  await vi.waitFor(() => assert.equal(bulkMerge.jobFor(projectId)?.status, 'done'));

  const finished = bulkMerge.jobFor(projectId)!;
  assert.equal(finished.items[0].status, 'merged');
  assert.equal(ensureTaskWorktree.mock.calls.length, 1, 'only the conflicting repository ever asks for a worktree');
  assert.deepEqual(
    ensureTaskWorktree.mock.calls[0],
    [taskId, web.id],
    "asked ensureTaskWorktree for web's own repository, not backend's",
  );
  assert.equal(mergeBranch.mock.calls[0]?.[0], webRun.worktree, 'the conflict was resolved in the web worktree');
  assert.deepEqual(
    push.mock.calls[0]?.slice(0, 2),
    [webRun.worktree, webRun.branch],
    "the resolved web branch was pushed, not backend's",
  );
  assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'done');
});

test('Merge All merges with the project merge method and a squash message from the task', async () => {
  const projectId = newProject();
  const repoId = newRepo(projectId);
  dbRun(`UPDATE projects SET merge_method = 'rebase' WHERE id = ?`, projectId);
  const taskId = makeReviewTask(projectId, 'Method task', 1000);
  newRun(taskId, projectId, repoId, 'https://github.com/x/y/pull/40');
  prState.mockResolvedValue({ state: 'OPEN', mergedAt: null });
  prMergeable.mockResolvedValue({ mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' });
  mergePr.mockResolvedValue({ ok: true });

  bulkMerge.startMergeAll(projectId, 1);
  await vi.waitFor(() => assert.equal(bulkMerge.jobFor(projectId)?.status, 'done'));
  assert.equal((mergePr.mock.calls[0][3] as { method: string }).method, 'rebase');

  // A project nobody configured squashes, with the task's title as the subject.
  const other = newProject();
  const otherRepo = newRepo(other);
  const otherTask = makeReviewTask(other, 'Squashed task', 1000);
  newRun(otherTask, other, otherRepo, 'https://github.com/x/y/pull/41');
  mergePr.mockClear();
  bulkMerge.startMergeAll(other, 1);
  await vi.waitFor(() => assert.equal(bulkMerge.jobFor(other)?.status, 'done'));
  assert.deepEqual(
    (({ method, subject }) => ({ method, subject }))(mergePr.mock.calls[0][3] as { method: string; subject: string }),
    { method: 'squash', subject: 'Squashed task' },
  );
});
