import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { one } from '../../db.js';
import type { TaskRow } from '../../db/rows.js';
import { slug } from '../../util.js';
import { taskNumber } from '../tasks.js';
import * as gitops from '../gitops.js';
import { makeProject, makeRepo, makeTask } from '../../test/fixtures.js';
import { workspaceDir, taskBranch, openWorkspace, closeWorkspace } from './workspace.js';

// The task workspace (docs/product-tasks-plan.md, Phase 2): one git worktree
// per repository of a task's project, each already on that repository's task
// branch, so a project-scope stage can read and act across every repository
// at once instead of being confined to one. These tests spawn real git
// processes against real throwaway repositories, the same reason
// gitops.test.ts and followup.fixConflicts.test.ts do: what a worktree
// actually ends up checked out on is exactly the behavior under test, and a
// mock of git would just assert an assumption back at itself.
vi.setConfig({ testTimeout: 30_000 });

async function initRepo(defaultBranch = 'main'): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-test-'));
  await gitops.git(['init', '-q', '-b', defaultBranch], dir);
  await gitops.git(['config', 'user.email', 'test@example.com'], dir);
  await gitops.git(['config', 'user.name', 'Test'], dir);
  await gitops.git(['config', 'core.autocrlf', 'false'], dir);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'base\n');
  await gitops.git(['add', '-A'], dir);
  await gitops.git(['commit', '-q', '-m', 'initial'], dir);
  return dir;
}

function taskRowFor(taskId: number): TaskRow {
  return one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId)!;
}

test("openWorkspace creates one worktree per repo, each on that repository's task branch", async () => {
  const project = makeProject();
  const backendDir = await initRepo();
  const webDir = await initRepo();
  makeRepo(project.id, { name: 'backend', path: backendDir, defaultBranch: 'main' });
  makeRepo(project.id, { name: 'web', path: webDir, defaultBranch: 'main' });
  const task = makeTask(project.id, { title: 'Check the missing endpoints' });
  const taskRow = taskRowFor(task.id);

  const ws = await openWorkspace(task.id);

  assert.equal(ws.dir, workspaceDir(taskRow));
  assert.equal(ws.repos.length, 2);

  const byName = new Map(ws.repos.map(r => [r.name, r]));
  const backend = byName.get('backend')!;
  const web = byName.get('web')!;

  const expectedBackendBranch = taskBranch(taskRow, { name: 'backend' }, 2);
  const expectedWebBranch = taskBranch(taskRow, { name: 'web' }, 2);
  assert.equal(backend.branch, expectedBackendBranch);
  assert.equal(web.branch, expectedWebBranch);
  assert.notEqual(expectedBackendBranch, expectedWebBranch);
  assert.equal(backend.base_branch, 'main');
  assert.equal(backend.worktree, path.join(ws.dir, slug('backend')));
  assert.equal(backend.path, backend.worktree);
  assert.ok(fs.existsSync(path.join(backend.worktree, '.git')), 'a real worktree was created');

  const { stdout } = await gitops.git(['rev-parse', '--abbrev-ref', 'HEAD'], backend.worktree);
  assert.equal(stdout.trim(), expectedBackendBranch, "the worktree is checked out on the task's branch for it");
});

test("taskBranch matches lifecycle.ts's own formula for a run of this task on this repository", () => {
  const project = makeProject();
  const task = makeTask(project.id, { title: 'Ship the checkout flow!!' });
  const taskRow = taskRowFor(task.id);
  const repo = { name: 'mobile-app' };

  // Reproduced from runner/lifecycle.ts's startTaskForRepos rather than
  // imported, so this test actually fails if the two formulas ever drift
  // apart instead of trivially passing because both sides call the same code.
  const num = taskNumber(project.id, task.id);
  const taskSlug = slug(taskRow.title);
  const expected = (repoCount: number) =>
    `friday/${repoCount === 1 ? `${num}-${taskSlug}` : `${num}-${taskSlug}-${slug(repo.name)}`}`;

  assert.equal(taskBranch(taskRow, repo, 1), expected(1));
  assert.equal(taskBranch(taskRow, repo, 3), expected(3));
});

test('a second call to openWorkspace reuses the same worktrees instead of recreating them', async () => {
  const project = makeProject();
  const dir = await initRepo();
  makeRepo(project.id, { name: 'backend', path: dir, defaultBranch: 'main' });
  const task = makeTask(project.id, { title: 'Reopen the same workspace' });

  const first = await openWorkspace(task.id);
  const marker = path.join(first.repos[0].worktree!, 'left-behind.txt');
  fs.writeFileSync(marker, 'still here\n');

  const second = await openWorkspace(task.id);

  assert.equal(second.dir, first.dir);
  assert.equal(second.repos[0].worktree, first.repos[0].worktree);
  assert.equal(second.repos[0].branch, first.repos[0].branch);
  assert.ok(fs.existsSync(marker), 'the existing worktree is reused rather than rebuilt from scratch');
});

test('closeWorkspace removes every worktree and the workspace directory, leaving the branch behind', async () => {
  const project = makeProject();
  const dir = await initRepo();
  makeRepo(project.id, { name: 'backend', path: dir, defaultBranch: 'main' });
  const task = makeTask(project.id, { title: 'Close this workspace down' });

  const ws = await openWorkspace(task.id);
  const wt = ws.repos[0].worktree!;
  const branchName = ws.repos[0].branch!;
  assert.ok(fs.existsSync(wt));

  await closeWorkspace(task.id);

  assert.equal(fs.existsSync(ws.dir), false, 'the workspace directory itself is gone');
  assert.equal(
    await gitops.branchExists(dir, branchName),
    true,
    'finalize.ts, not closeWorkspace, decides about the branch',
  );
});

test('a reference repository is listed by its own checkout path, with no worktree made for it', async () => {
  const project = makeProject();
  const ownDir = await initRepo();
  const referenceDir = await initRepo();
  makeRepo(project.id, { name: 'backend', path: ownDir, defaultBranch: 'main' });
  const reference = makeRepo(project.id, {
    name: 'design-system',
    path: referenceDir,
    defaultBranch: 'main',
    isReference: true,
  });
  const task = makeTask(project.id, { title: 'Use the shared design system' });
  const taskRow = taskRowFor(task.id);

  const ws = await openWorkspace(task.id);
  const byName = new Map(ws.repos.map(r => [r.name, r]));
  const ref = byName.get('design-system')!;
  const backend = byName.get('backend')!;

  assert.equal(ref.worktree, null);
  assert.equal(ref.branch, null);
  assert.equal(ref.base_branch, null);
  assert.equal(ref.path, reference.path, 'a reference repo is read from its own checkout, never cloned');
  assert.equal(fs.existsSync(path.join(ws.dir, slug('design-system'))), false);

  // The reference repo takes no branch of its own, so it does not count
  // towards "does this project have more than one repository" for naming -
  // the one repository that does participate gets the plain, unsuffixed form.
  assert.equal(backend.branch, taskBranch(taskRow, { name: 'backend' }, 1));
});
