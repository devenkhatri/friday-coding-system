import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { insert, many, one, update } from '../db.js';
import { HttpError } from '../util.js';
import type { WorkflowDef } from '../workflow-schema.js';
import {
  makeOwner,
  makeProject,
  makeRepo,
  makeWorkflow,
  makeTask,
  defaultWorkflowDef,
  cleanupProject,
  mockClaude,
} from '../test/fixtures.js';
import { startTask, startPreconditions } from './startTask.js';

// startTaskForRepos fires an unawaited execute() that makes a real git call on
// its first await - never reached in these tests, since every assertion below
// reads the runs table right after the synchronous call returns. Mocked the
// same way scheduler.test.ts and routes/tasks.test.ts mock it, so no agent
// process ever spawns.
const runClaude = mockClaude();
vi.mock('./claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

function neverResolves(): void {
  runClaude.mockReturnValue({ promise: new Promise(() => {}), cancel: vi.fn() });
}

function runWorkflowId(taskId: number): number | null {
  return (
    one<{ workflow_id: number | null }>('SELECT workflow_id FROM runs WHERE task_id = ?', taskId)?.workflow_id ?? null
  );
}

function runRepoIds(taskId: number): number[] {
  return many<{ repo_id: number }>('SELECT repo_id FROM runs WHERE task_id = ? ORDER BY repo_id', taskId).map(
    r => r.repo_id,
  );
}

function theRun(taskId: number): { scope: string; repo_id: number | null } | null {
  return one<{ scope: string; repo_id: number | null }>('SELECT scope, repo_id FROM runs WHERE task_id = ?', taskId);
}

// A workflow whose one stage is project-scope: its lead run's scope stage is
// what decides the task's repositories (docs/product-tasks-plan.md, Phase 2d),
// so starting it never needs a repo resolved up front.
function projectScopeWorkflowDef(): WorkflowDef {
  const def = defaultWorkflowDef('Cross-repo change');
  return { ...def, stages: [{ ...def.stages[0], scope: 'project' }] };
}

// A workflow whose one stage is scope: 'auto' - Feature's plan stage, per
// docs/workflow-simplification-plan.md, Phase 2: it resolves to a project-wide
// lead only when the project has more than one non-reference repository.
function autoScopeWorkflowDef(): WorkflowDef {
  const def = defaultWorkflowDef('Feature');
  return { ...def, stages: [{ ...def.stages[0], scope: 'auto' }] };
}

// ---------- workflow precedence ----------

test("an explicit workflow_id wins over the task's own workflow", async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id);
  const taskWf = makeWorkflow(project.id, { name: 'Bugfix' });
  const explicitWf = makeWorkflow(project.id, { name: 'Hotfix' });
  const task = makeTask(project.id, { workflowId: taskWf.id });
  insert('task_repos', { task_id: task.id, repo_id: repo.id });
  try {
    await startTask(task.id, owner.id, { workflow_id: explicitWf.id });
    assert.equal(runWorkflowId(task.id), explicitWf.id);
  } finally {
    cleanupProject(project.id);
  }
});

test("the task's own workflow wins over the project default", async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id);
  makeWorkflow(project.id, { name: 'Feature' }); // the project default, by name fallback
  const taskWf = makeWorkflow(project.id, { name: 'Custom' });
  const task = makeTask(project.id, { workflowId: taskWf.id });
  insert('task_repos', { task_id: task.id, repo_id: repo.id });
  try {
    await startTask(task.id, owner.id, {});
    assert.equal(runWorkflowId(task.id), taskWf.id);
  } finally {
    cleanupProject(project.id);
  }
});

test('a task with no workflow runs Dynamic directly, never the project default or any other workflow', async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id);
  makeWorkflow(project.id, { name: 'Bugfix' });
  makeWorkflow(project.id, { name: 'Feature' });
  const task = makeTask(project.id, {});
  insert('task_repos', { task_id: task.id, repo_id: repo.id });
  try {
    await startTask(task.id, owner.id, {});
    assert.equal(runWorkflowId(task.id), null, 'a Dynamic run must not be attributed to any saved workflow');
    assert.equal(
      one<{ workflow_name: string }>('SELECT workflow_name FROM runs WHERE task_id = ?', task.id)?.workflow_name,
      'Dynamic',
    );
  } finally {
    cleanupProject(project.id);
  }
});

test('a Dynamic run has one open-ended stage and finalizes with a commit and an auto PR, like any other workflow', async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id);
  const task = makeTask(project.id, {});
  insert('task_repos', { task_id: task.id, repo_id: repo.id });
  try {
    await startTask(task.id, owner.id, {});
    const run = one<{ workflow_def: string }>('SELECT workflow_def FROM runs WHERE task_id = ?', task.id)!;
    const def = JSON.parse(run.workflow_def) as WorkflowDef;
    assert.equal(def.stages.length, 1, 'no predefined stage sequence means exactly one open-ended stage');
    assert.equal(def.finalize.commit, true);
    assert.equal(def.finalize.pr, 'auto');
  } finally {
    cleanupProject(project.id);
  }
});

test("an explicit workflow_id still wins over Dynamic when the task's own workflow_id is null", async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id);
  const explicitWf = makeWorkflow(project.id);
  const task = makeTask(project.id, {});
  insert('task_repos', { task_id: task.id, repo_id: repo.id });
  try {
    await startTask(task.id, owner.id, { workflow_id: explicitWf.id });
    assert.equal(runWorkflowId(task.id), explicitWf.id);
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- repo precedence ----------

test("explicit repo_ids win over the task's configured repos", async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id);
  const taskRepo = makeRepo(project.id, { name: 'task-repo' });
  const explicitRepo = makeRepo(project.id, { name: 'explicit-repo' });
  const task = makeTask(project.id, { workflowId: wf.id });
  insert('task_repos', { task_id: task.id, repo_id: taskRepo.id });
  try {
    await startTask(task.id, owner.id, { repo_ids: [explicitRepo.id] });
    assert.deepEqual(runRepoIds(task.id), [explicitRepo.id]);
  } finally {
    cleanupProject(project.id);
  }
});

test('the legacy repo_id override is honoured', async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id);
  const taskRepo = makeRepo(project.id, { name: 'task-repo' });
  const legacyRepo = makeRepo(project.id, { name: 'legacy-repo' });
  const task = makeTask(project.id, { workflowId: wf.id });
  insert('task_repos', { task_id: task.id, repo_id: taskRepo.id });
  try {
    await startTask(task.id, owner.id, { repo_id: legacyRepo.id });
    assert.deepEqual(runRepoIds(task.id), [legacyRepo.id]);
  } finally {
    cleanupProject(project.id);
  }
});

test("the task's own repos win over the project's default repo", async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id);
  const defaultRepo = makeRepo(project.id, { name: 'default-repo' });
  const taskRepo = makeRepo(project.id, { name: 'attached-repo' });
  update('projects', project.id, { default_repo_id: defaultRepo.id });
  const task = makeTask(project.id, { workflowId: wf.id });
  insert('task_repos', { task_id: task.id, repo_id: taskRepo.id });
  try {
    await startTask(task.id, owner.id, {});
    assert.deepEqual(runRepoIds(task.id), [taskRepo.id], "the task's own repo must win over the project's default");
  } finally {
    cleanupProject(project.id);
  }
});

test("the project's default repo is used when the task has none attached", async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id);
  makeRepo(project.id, { name: 'other-repo' });
  const defaultRepo = makeRepo(project.id, { name: 'default-repo' });
  update('projects', project.id, { default_repo_id: defaultRepo.id });
  const task = makeTask(project.id, { workflowId: wf.id });
  try {
    await startTask(task.id, owner.id, {});
    assert.deepEqual(runRepoIds(task.id), [defaultRepo.id]);
  } finally {
    cleanupProject(project.id);
  }
});

test('a one-repo project runs on its only repo when nothing is attached and no default is set', async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id);
  const onlyRepo = makeRepo(project.id);
  const task = makeTask(project.id, { workflowId: wf.id });
  try {
    await startTask(task.id, owner.id, {});
    assert.deepEqual(runRepoIds(task.id), [onlyRepo.id], 'nothing to decide, so the one repo is used');
  } finally {
    cleanupProject(project.id);
  }
});

test('a multi-repo project with nothing attached and a repo-first workflow is refused, naming the fix', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id); // defaultWorkflowDef: one plain, repo-scope stage
  makeRepo(project.id, { name: 'repo-a' });
  makeRepo(project.id, { name: 'repo-b' });
  const task = makeTask(project.id, { workflowId: wf.id });
  try {
    await assert.rejects(
      () => startTask(task.id, owner.id, {}),
      /this task has no repository to run on: attach one, set a default repository in Settings, or use a workflow that starts with a whole-project stage/,
    );
  } finally {
    cleanupProject(project.id);
  }
});

test('a reference repository does not count toward the one-repo fallback', async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id);
  makeRepo(project.id, { name: 'reference-repo', isReference: true });
  const realRepo = makeRepo(project.id, { name: 'real-repo' });
  const task = makeTask(project.id, { workflowId: wf.id });
  try {
    await startTask(task.id, owner.id, {});
    assert.deepEqual(
      runRepoIds(task.id),
      [realRepo.id],
      'a reference repo must not be counted, either as the one repo or toward "several"',
    );
  } finally {
    cleanupProject(project.id);
  }
});

test('a workflow with a project-scope stage starts with nothing attached, as a lead run scoped to the project', async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id, { definition: projectScopeWorkflowDef() });
  makeRepo(project.id, { name: 'repo-a' });
  makeRepo(project.id, { name: 'repo-b' });
  const task = makeTask(project.id, { workflowId: wf.id });
  try {
    await startTask(task.id, owner.id, {});
    const lead = theRun(task.id);
    assert.equal(lead?.scope, 'project', 'the scope stage decides the repositories once it runs, not up front');
    assert.equal(lead?.repo_id, null);
  } finally {
    cleanupProject(project.id);
  }
});

test('an auto-scope stage starts as a lead run scoped to the project when the project has more than one repository', async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id, { definition: autoScopeWorkflowDef() });
  makeRepo(project.id, { name: 'repo-a' });
  makeRepo(project.id, { name: 'repo-b' });
  const task = makeTask(project.id, { workflowId: wf.id });
  try {
    await startTask(task.id, owner.id, {});
    const lead = theRun(task.id);
    assert.equal(lead?.scope, 'project', 'more than one repo, so auto resolves to project scope');
    assert.equal(lead?.repo_id, null);
    const stored = one<{ workflow_def: string }>('SELECT workflow_def FROM runs WHERE task_id = ?', task.id)!;
    const def = JSON.parse(stored.workflow_def) as WorkflowDef;
    assert.equal(def.stages[0].scope, 'project', 'the stored copy carries the resolved value, never auto');
  } finally {
    cleanupProject(project.id);
  }
});

test('an auto-scope stage starts repo-scope when the project has only one repository', async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id, { definition: autoScopeWorkflowDef() });
  const onlyRepo = makeRepo(project.id);
  const task = makeTask(project.id, { workflowId: wf.id });
  try {
    await startTask(task.id, owner.id, {});
    const run = theRun(task.id);
    assert.equal(run?.scope, 'repo', 'one repo, so auto resolves to repo scope, not a lead');
    assert.equal(run?.repo_id, onlyRepo.id);
    const stored = one<{ workflow_def: string }>('SELECT workflow_def FROM runs WHERE task_id = ?', task.id)!;
    const def = JSON.parse(stored.workflow_def) as WorkflowDef;
    assert.equal(def.stages[0].scope, undefined, 'the stored copy drops scope entirely, never auto');
  } finally {
    cleanupProject(project.id);
  }
});

test('an explicit project scope is unaffected by auto-resolution, even for a one-repo project', async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id, { definition: projectScopeWorkflowDef() });
  makeRepo(project.id);
  const task = makeTask(project.id, { workflowId: wf.id });
  try {
    await startTask(task.id, owner.id, {});
    const lead = theRun(task.id);
    assert.equal(lead?.scope, 'project', 'an explicit project scope never falls back to repo scope');
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- failures ----------

test('a project with no workflows at all can still start a task, as Dynamic', async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  makeRepo(project.id);
  const task = makeTask(project.id, {});
  try {
    await startTask(task.id, owner.id, {});
    assert.equal(runWorkflowId(task.id), null);
  } finally {
    cleanupProject(project.id);
  }
});

test('starting a task in a project with no repository fails with the standard message', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id);
  const task = makeTask(project.id, { workflowId: wf.id });
  try {
    await assert.rejects(() => startTask(task.id, owner.id, {}), /this project has no repository yet/);
  } finally {
    cleanupProject(project.id);
  }
});

// docs/product-tasks-plan.md, Phase 5a: an umbrella is never run itself.
test('starting a task with children is refused: it is an umbrella, start its subtasks instead', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id);
  const repo = makeRepo(project.id);
  const parent = makeTask(project.id, { workflowId: wf.id });
  insert('task_repos', { task_id: parent.id, repo_id: repo.id });
  makeTask(project.id, { workflowId: wf.id, parentId: parent.id });
  try {
    await assert.rejects(
      () => startTask(parent.id, owner.id, {}),
      /this task is an umbrella for its subtasks: start them instead/,
    );
  } finally {
    cleanupProject(project.id);
  }
});

test('a child task with no children of its own still starts normally', async () => {
  neverResolves();
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id);
  const repo = makeRepo(project.id);
  const parent = makeTask(project.id, { workflowId: wf.id });
  const child = makeTask(project.id, { workflowId: wf.id, parentId: parent.id });
  insert('task_repos', { task_id: child.id, repo_id: repo.id });
  try {
    await assert.doesNotReject(() => startTask(child.id, owner.id, {}));
  } finally {
    cleanupProject(project.id);
  }
});

test('starting a task that does not exist fails with 404', async () => {
  try {
    await startTask(999999999, 1, {});
    assert.fail('expected startTask to throw');
  } catch (err) {
    assert.ok(err instanceof HttpError);
    assert.equal(err.status, 404);
    assert.match(err.message, /task not found/);
  }
});

// ---------- startPreconditions ----------
// Checked before a task exists (the "start: true" create flow), so only
// project-wide facts are available - see startTask.ts.

test('startPreconditions passes when the project has a usable workflow and a repo', () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id);
  makeRepo(project.id);
  try {
    assert.doesNotThrow(() => startPreconditions(project.id, wf.id));
    assert.doesNotThrow(() => startPreconditions(project.id, null));
  } finally {
    cleanupProject(project.id);
  }
});

test('startPreconditions passes for a project with no workflows at all, since a task with none runs Dynamic', () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  makeRepo(project.id);
  try {
    assert.doesNotThrow(() => startPreconditions(project.id, null));
  } finally {
    cleanupProject(project.id);
  }
});

test('startPreconditions fails when there is no repository, regardless of the workflow', () => {
  const owner = makeOwner();
  const noRepoProject = makeProject({ owner: owner.id });
  makeWorkflow(noRepoProject.id);
  try {
    assert.throws(() => startPreconditions(noRepoProject.id, null), /this project has no repository yet/);
  } finally {
    cleanupProject(noRepoProject.id);
  }
});

test('startPreconditions rejects an explicit workflow_id from another project', () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const otherProject = makeProject({ owner: owner.id });
  makeRepo(project.id);
  const foreignWf = makeWorkflow(otherProject.id);
  try {
    assert.throws(() => startPreconditions(project.id, foreignWf.id), /workflow not found in this project/);
  } finally {
    cleanupProject(project.id);
    cleanupProject(otherProject.id);
  }
});
