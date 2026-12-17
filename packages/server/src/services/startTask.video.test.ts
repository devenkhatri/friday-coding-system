import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { insert, many, one, run as exec } from '../db.js';
import type { ClaudeResult } from './claude.js';
import type { WorkflowDef } from '../workflow-schema.js';
import {
  cleanupProject,
  defaultWorkflowDef,
  makeOwner,
  makeProject,
  makeRepo,
  makeTask,
  makeWorkflow,
  mockClaude,
} from '../test/fixtures.js';
import { ensureVideoWorkspace, startTask } from './startTask.js';
import { kick } from './scheduler.js';

// Where a video task runs (docs/video-plan.md, Sub-project 2, "The
// workflow"): in the project's video workspace, before any other rule, and
// scaffolded first when the project has none - by a person's start and by the
// auto-run queue alike, and only once however many ask at the same moment.

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));
vi.mock('./gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async () => 'main',
  ensureWorktree: async () => 'created',
  branchExists: async () => true,
}));

const ensureVideoRepo = vi.fn();
vi.mock('./videoRepo.js', async () => {
  const actual = await vi.importActual<typeof import('./videoRepo.js')>('./videoRepo.js');
  return { ...actual, ensureVideoRepo: (projectId: number) => ensureVideoRepo(projectId) };
});

const VIDEO: WorkflowDef = { ...defaultWorkflowDef('Video'), target: 'video' };
let projectId = 0;
let ownerId = 0;

const registerVideoRepo = (pid: number) => {
  const id = makeRepo(pid, { name: 'Video workspace', path: '/tmp/video', role: 'video', roleSource: 'set' }).id;
  return one('SELECT * FROM repos WHERE id = ?', id);
};

beforeEach(() => {
  runClaude.mockReset().mockReturnValue({ promise: new Promise<ClaudeResult>(() => {}), cancel: vi.fn() });
  ensureVideoRepo.mockReset().mockImplementation(async (pid: number) => registerVideoRepo(pid));
  ownerId = makeOwner().id;
  projectId = makeProject({ owner: ownerId }).id;
});

afterEach(() => {
  cleanupProject(projectId);
});

const runRepos = (taskId: number) =>
  many<{ repo_id: number }>('SELECT repo_id FROM runs WHERE task_id = ?', taskId).map(r => r.repo_id);

test('a video task runs in the video workspace whatever repository the request, the task or the project names', async () => {
  const video = registerVideoRepo(projectId) as { id: number };
  const web = makeRepo(projectId, { name: 'web' });
  exec('UPDATE projects SET default_repo_id = ? WHERE id = ?', web.id, projectId);
  const wf = makeWorkflow(projectId, { name: 'Video', definition: VIDEO });
  const task = makeTask(projectId, { workflowId: wf.id });
  insert('task_repos', { task_id: task.id, repo_id: web.id });

  await startTask(task.id, ownerId, { repo_ids: [web.id] });

  assert.deepEqual(
    { repos: runRepos(task.id), scaffolded: ensureVideoRepo.mock.calls.length },
    { repos: [video.id], scaffolded: 0 },
  );
});

test('a project with no video workspace gets one scaffolded, once, however many ask at the same time', async () => {
  let finish!: () => void;
  ensureVideoRepo.mockImplementation(
    (pid: number) => new Promise(resolve => (finish = () => resolve(registerVideoRepo(pid)))),
  );
  const wf = makeWorkflow(projectId, { name: 'Video', definition: VIDEO });
  const task = makeTask(projectId, { workflowId: wf.id });

  const started = startTask(task.id, ownerId, {});
  const alsoAsked = ensureVideoWorkspace(projectId);
  finish();
  await Promise.all([started, alsoAsked]);

  const video = one<{ id: number }>(`SELECT id FROM repos WHERE project_id = ? AND role = 'video'`, projectId)!;
  assert.deepEqual(
    { repos: runRepos(task.id), scaffolded: ensureVideoRepo.mock.calls.length },
    { repos: [video.id], scaffolded: 1 },
  );
});

test('the auto-run queue prepares the video workspace for a Ready video task, then starts it there', async () => {
  exec('UPDATE projects SET auto_run = 1 WHERE id = ?', projectId);
  const wf = makeWorkflow(projectId, { name: 'Video', definition: VIDEO });
  const task = makeTask(projectId, { workflowId: wf.id, status: 'ready' });

  kick(projectId);

  await vi.waitFor(() => assert.equal(runRepos(task.id).length, 1));
  const video = one<{ id: number }>(`SELECT id FROM repos WHERE project_id = ? AND role = 'video'`, projectId)!;
  assert.deepEqual(
    { repos: runRepos(task.id), scaffolded: ensureVideoRepo.mock.calls.length },
    { repos: [video.id], scaffolded: 1 },
  );
});
