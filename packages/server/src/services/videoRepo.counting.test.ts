import { test, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { many, run as exec } from '../db.js';
import type { RepoRow } from '../db/rows.js';
import { defaultWorkflowDef, makeProject, makeRepo, makeTask } from '../test/fixtures.js';
import { resolveWorkflowScopes } from '../workflow-schema.js';
import { boardLeads } from './runner/leadBoard.js';
import { workspaceLayout } from './runner/workspace.js';
import { status as codeMapStatus } from './codeMap/status.js';
import { startSync } from './codeMap/sync.js';
import { PRODUCT_REPO_WHERE, isProductRepo } from './repos.js';
import { resolveStartRepos } from './startTask.js';
import { productRepoCount, setTaskRepos } from './tasks.js';

// docs/video-plan.md, Sub-project 2: the video workspace is a repository row
// with role 'video', and none of the places that count "the project's
// repositories" may see it. Each site below is given a project with one product
// repository, one reference repository and one video repository.

const projects: number[] = [];

function scenario() {
  const project = makeProject();
  projects.push(project.id);
  const product = makeRepo(project.id, { name: 'app' });
  const reference = makeRepo(project.id, { name: 'ref', isReference: true });
  const video = makeRepo(project.id, { name: 'Video workspace', role: 'video', roleSource: 'set' });
  return { project, product, reference, video };
}

afterEach(() => {
  for (const id of projects.splice(0)) {
    exec('DELETE FROM runs WHERE project_id = ?', id);
    exec('DELETE FROM task_repos WHERE task_id IN (SELECT id FROM tasks WHERE project_id = ?)', id);
    exec('DELETE FROM tasks WHERE project_id = ?', id);
    exec('DELETE FROM repos WHERE project_id = ?', id);
    exec('DELETE FROM projects WHERE id = ?', id);
  }
});

function repoRow(over: Partial<RepoRow>): Pick<RepoRow, 'is_reference' | 'role'> {
  return { is_reference: 0, role: null, ...over };
}

test('isProductRepo excludes reference and video repositories only', () => {
  assert.equal(isProductRepo(repoRow({})), true);
  assert.equal(isProductRepo(repoRow({ role: 'backend' })), true);
  assert.equal(isProductRepo(repoRow({ is_reference: 1 })), false);
  assert.equal(isProductRepo(repoRow({ role: 'video' })), false);
});

test('PRODUCT_REPO_WHERE keeps a NULL role and drops reference and video rows', () => {
  const { project, product } = scenario();
  const rows = many<{ id: number }>(`SELECT id FROM repos WHERE project_id = ? AND ${PRODUCT_REPO_WHERE}`, project.id);
  assert.deepEqual(
    rows.map(r => r.id),
    [product.id],
  );
});

test('tasks.productRepoCount does not count the video repository', () => {
  const { project } = scenario();
  assert.equal(productRepoCount(project.id), 1);
});

test('an auto-scope stage stays repo scope when the only other repository is the video one', () => {
  const { project } = scenario();
  const wf = { ...defaultWorkflowDef(), stages: [{ ...defaultWorkflowDef().stages[0], scope: 'auto' as const }] };
  const resolved = resolveWorkflowScopes(wf, productRepoCount(project.id));
  assert.equal(resolved.stages[0].scope, undefined);
});

test('startTask.resolveStartRepos falls back to the one product repository, not the video one', () => {
  const { project, product } = scenario();
  const task = makeTask(project.id);
  assert.deepEqual(resolveStartRepos({ id: task.id, project_id: project.id }, defaultWorkflowDef()), [product.id]);
});

test('workspaceLayout leaves the video repository out of the worktrees and the branch naming', () => {
  const { project, product, reference, video } = scenario();
  const task = makeTask(project.id, { title: 'Ship it' });
  const layout = workspaceLayout(task.id);
  const ids = layout.repos.map(r => r.repo_id).sort();
  assert.deepEqual(ids, [product.id, reference.id].sort());
  assert.ok(!layout.repos.some(r => r.repo_id === video.id));
  // One product repository, so the branch has no repository suffix.
  const entry = layout.repos.find(r => r.repo_id === product.id)!;
  assert.match(entry.branch ?? '', /^friday\/\d+-ship-it$/);
});

test('the board lead never lists the video repository as a skipped repository', () => {
  const { project, product, video } = scenario();
  const other = makeRepo(project.id, { name: 'second' });
  const task = makeTask(project.id);
  setTaskRepos(task.id, [product.id], project.id);
  const [lead] = boardLeads(project.id, [
    { id: 1, task_id: task.id, scope: 'project', stage_index: 0, stages: '[]', status: 'running' },
  ]);
  const listed = lead.repos.map(r => r.repo_id);
  assert.deepEqual(listed.sort(), [product.id, other.id].sort());
  assert.ok(!listed.includes(video.id));
});

test('the code map never lists or syncs the video repository', async () => {
  const project = makeProject();
  projects.push(project.id);
  makeRepo(project.id, { name: 'Video workspace', role: 'video', roleSource: 'set' });
  assert.deepEqual((await codeMapStatus(project.id)).repos, []);
  assert.throws(() => startSync(project.id, 1), /no repositories to map/);
});
