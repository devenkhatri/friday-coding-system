import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { run as dbRun } from '../db.js';
import { nowIso } from '../util.js';
import { makeProject, makeRepo, makeRun, makeTask } from '../test/fixtures.js';
import { settleMerged } from './pr-watch.js';

// Decision 5 (docs/code-map-plan.md): a merge Friday did not make is caught up
// on the base branch. settleMerged is where every path that notices a merged
// PR (the sweep, and Merge All) converges, so it is the one place that has to
// schedule the catch-up - fire and forget, after the worktree is cleaned up.

const activity = vi.fn();
const cleanupTaskWorktree = vi.fn(async () => {});
vi.mock('./runner.js', () => ({
  activity: (...args: unknown[]) => activity(...(args as [])),
  cleanupTaskWorktree: (...args: unknown[]) => cleanupTaskWorktree(...(args as [])),
}));

const afterMerge = vi.fn();
vi.mock('./codeMap.js', () => ({
  afterMerge: (...args: unknown[]) => afterMerge(...(args as [])),
}));

beforeEach(() => {
  activity.mockReset();
  cleanupTaskWorktree.mockReset().mockResolvedValue(undefined);
  afterMerge.mockReset();
  for (const t of ['runs', 'tasks', 'repos', 'projects']) dbRun(`DELETE FROM ${t}`);
});

test('settling a merged task schedules a base-branch code map catch-up for its repository, after the worktree is cleaned up', async () => {
  const projectId = makeProject().id;
  const repoId = makeRepo(projectId, { hasRemote: true }).id;
  const taskId = makeTask(projectId, { title: 'Ship it', status: 'review' }).id;
  makeRun(taskId, projectId, repoId, { prUrl: 'https://github.com/x/y/pull/1', finishedAt: nowIso() });

  const order: string[] = [];
  cleanupTaskWorktree.mockImplementation(async () => {
    order.push('cleanup');
  });
  afterMerge.mockImplementation(() => {
    order.push('afterMerge');
  });

  await settleMerged({
    task_id: taskId,
    title: 'Ship it',
    project_id: projectId,
    pr_url: 'https://github.com/x/y/pull/1',
  });

  assert.equal(afterMerge.mock.calls.length, 1);
  assert.deepEqual(afterMerge.mock.calls[0], [taskId]);
  assert.deepEqual(order, ['cleanup', 'afterMerge'], 'the catch-up is scheduled after the worktree is cleaned up');
});
