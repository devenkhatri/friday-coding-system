import { test, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { run as dbRun } from '../db.js';
import { makeProject, makeRepo, makeTask, makeRun } from '../test/fixtures.js';
import { mergeOrder, taskPrs } from './repos.js';

// docs/product-tasks-plan.md, Phase 4c: the order a task's pull requests
// merge in - topological on repos.consumes, ties broken by name, cycles
// broken by name order too so the function always terminates and always picks
// the same repository first for the same input.

beforeEach(() => {
  for (const t of ['runs', 'tasks', 'repos', 'projects']) dbRun(`DELETE FROM ${t}`);
});

test('a chain of consumers merges after what it consumes, regardless of input order', () => {
  const projectId = makeProject().id;
  const backend = makeRepo(projectId, { name: 'backend' }).id;
  const web = makeRepo(projectId, { name: 'web', consumes: [backend] }).id;
  const mobile = makeRepo(projectId, { name: 'mobile', consumes: [web] }).id;

  assert.deepEqual(mergeOrder(projectId, [mobile, web, backend]), [backend, web, mobile]);
  assert.deepEqual(mergeOrder(projectId, [web, backend, mobile]), [backend, web, mobile]);
});

test('a backend that web consumes merges first', () => {
  const projectId = makeProject().id;
  const web = makeRepo(projectId, { name: 'web' }).id;
  const backend = makeRepo(projectId, { name: 'backend' }).id;
  dbRun(`UPDATE repos SET consumes = ? WHERE id = ?`, JSON.stringify([backend]), web);

  assert.deepEqual(mergeOrder(projectId, [web, backend]), [backend, web]);
});

test('independent repositories with no consumes edges sort by name', () => {
  const projectId = makeProject().id;
  const gamma = makeRepo(projectId, { name: 'gamma' }).id;
  const alpha = makeRepo(projectId, { name: 'alpha' }).id;
  const beta = makeRepo(projectId, { name: 'beta' }).id;

  assert.deepEqual(mergeOrder(projectId, [gamma, alpha, beta]), [alpha, beta, gamma]);
});

test('a cycle breaks by name order and still terminates', () => {
  const projectId = makeProject().id;
  const zeta = makeRepo(projectId, { name: 'zeta' }).id;
  const alpha = makeRepo(projectId, { name: 'alpha' }).id;
  dbRun(`UPDATE repos SET consumes = ? WHERE id = ?`, JSON.stringify([alpha]), zeta);
  dbRun(`UPDATE repos SET consumes = ? WHERE id = ?`, JSON.stringify([zeta]), alpha);

  // Neither is free (each waits on the other); breaking by name order picks
  // "alpha" first every time this exact pair is asked.
  assert.deepEqual(mergeOrder(projectId, [zeta, alpha]), [alpha, zeta]);
  assert.deepEqual(mergeOrder(projectId, [alpha, zeta]), [alpha, zeta]);
});

test('a single repository, or none, needs no query at all', () => {
  const projectId = makeProject().id;
  const solo = makeRepo(projectId, { name: 'solo' }).id;

  assert.deepEqual(mergeOrder(projectId, [solo]), [solo]);
  assert.deepEqual(mergeOrder(projectId, []), []);
});

test('a consumes edge to a repository outside the given set is not an ordering constraint', () => {
  const projectId = makeProject().id;
  const outside = makeRepo(projectId, { name: 'outside' }).id;
  const web = makeRepo(projectId, { name: 'web', consumes: [outside] }).id;
  const mobile = makeRepo(projectId, { name: 'mobile' }).id;

  // "outside" is never passed in, so web has nothing left to wait on and the
  // two remaining repositories sort by name.
  assert.deepEqual(mergeOrder(projectId, [web, mobile]), [mobile, web]);
});

test('taskPrs lists every repository with an open PR, latest run per repository, in merge order', () => {
  const projectId = makeProject().id;
  const backend = makeRepo(projectId, { name: 'backend' });
  const web = makeRepo(projectId, { name: 'web', consumes: [backend.id] });
  const taskId = makeTask(projectId).id;

  // An earlier, superseded run for the backend still has a (stale) pr_url;
  // taskPrs must pick the latest run per repository, not just any of them.
  makeRun(taskId, projectId, backend.id, { prUrl: 'https://example.com/pull/1', status: 'done' });
  makeRun(taskId, projectId, backend.id, { prUrl: 'https://example.com/pull/2', status: 'done' });
  makeRun(taskId, projectId, web.id, { prUrl: 'https://example.com/pull/3', status: 'done' });

  assert.deepEqual(
    taskPrs(taskId, projectId).map(p => ({ ...p })),
    [
      { repo_id: backend.id, repo_name: 'backend', repo_path: backend.path, pr_url: 'https://example.com/pull/2' },
      { repo_id: web.id, repo_name: 'web', repo_path: web.path, pr_url: 'https://example.com/pull/3' },
    ],
  );
});

test('taskPrs never includes a run with no PR yet', () => {
  const projectId = makeProject().id;
  const repo = makeRepo(projectId, { name: 'solo' });
  const taskId = makeTask(projectId).id;
  makeRun(taskId, projectId, repo.id, { prUrl: null, status: 'running' });

  assert.deepEqual(taskPrs(taskId, projectId), []);
});
