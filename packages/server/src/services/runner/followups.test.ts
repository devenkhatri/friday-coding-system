import { test, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import os from 'node:os';
import { run as dbRun } from '../../db.js';
import { makeProject, makeRepo, makeTask, makeRun } from '../../test/fixtures.js';
import { ensureTaskWorktree } from './followups.js';

// docs/product-tasks-plan.md, Phase 4c gap fix: ensureTaskWorktree(taskId, repoId?)
// picks a run scoped to one repository when a caller knows which repository it
// means (Merge All's conflict resolution, once a task has more than one pull
// request), and otherwise falls back to the task's newest *real* run - but never
// a project-scope lead run, which has a null repo_id and no branch of its own
// (runner/lead.ts's startLeadRun sets `branch` to an informational value only).
//
// Every run built here points `worktree` at a directory that already exists
// (os.tmpdir()) so ensureFollowUpWorktree's fs.existsSync check is true right
// away and the test never has to touch git.

beforeEach(() => {
  for (const t of ['runs', 'tasks', 'repos', 'projects']) dbRun(`DELETE FROM ${t}`);
});

test("ensureTaskWorktree(taskId, repoId) picks that repository's own newest run, not the task's newest overall", async () => {
  const projectId = makeProject().id;
  const backend = makeRepo(projectId, { name: 'backend' });
  const web = makeRepo(projectId, { name: 'web' });
  const taskId = makeTask(projectId).id;
  const backendRun = makeRun(taskId, projectId, backend.id, { worktree: os.tmpdir() });
  // Created after backend's, so it is the task's newest run by id - asking for
  // backend's own repo_id must still come back with backend's run, not this one.
  makeRun(taskId, projectId, web.id, { worktree: os.tmpdir() });

  const run = await ensureTaskWorktree(taskId, backend.id);
  assert.equal(run?.id, backendRun.id);
  assert.equal(run?.repo_id, backend.id);
});

test('ensureTaskWorktree(taskId) with no repository id skips a lead run to find the newest real run', async () => {
  const projectId = makeProject().id;
  const repo = makeRepo(projectId, { name: 'backend' });
  const taskId = makeTask(projectId).id;
  const repoRun = makeRun(taskId, projectId, repo.id, { worktree: os.tmpdir() });
  // The lead run is created after the repo-scope run, so it is the task's
  // newest run by id, but its repo_id is null and it must never be the one
  // handed back here.
  makeRun(taskId, projectId, null, { scope: 'project', workspace: os.tmpdir(), worktree: os.tmpdir() });

  const run = await ensureTaskWorktree(taskId);
  assert.equal(run?.id, repoRun.id);
  assert.equal(run?.repo_id, repo.id);
});

test('ensureTaskWorktree(taskId, repoId) finds nothing when this repository never had a run on this task', async () => {
  const projectId = makeProject().id;
  const backend = makeRepo(projectId, { name: 'backend' });
  const web = makeRepo(projectId, { name: 'web' });
  const taskId = makeTask(projectId).id;
  makeRun(taskId, projectId, backend.id, { worktree: os.tmpdir() });

  assert.equal(await ensureTaskWorktree(taskId, web.id), null);
});
