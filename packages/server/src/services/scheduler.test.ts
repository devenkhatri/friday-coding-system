import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { insert, one, run, update } from '../db.js';
import {
  makeOwner,
  makeProject,
  makeWorkflow,
  defaultWorkflowDef,
  makeRepo,
  makeRun,
  makeTask,
  cleanupProject,
  mockClaude,
} from '../test/fixtures.js';

// The scheduler's own kick() spawns a run via runner.startTaskForRepos(), which
// fires off an async, unawaited execute() - real git/claude work that must never
// run in a unit test. Mocked the same way routes/tasks.test.ts mocks it.
const runClaude = mockClaude();
vi.mock('./claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

const scheduler = await import('./scheduler.js');

// ---------- fixtures ----------

function newProject(ownerId: number, maxConcurrent = 2): number {
  return makeProject({ owner: ownerId, maxConcurrent }).id;
}

// The row's own name carries a random suffix (workflows are unique per
// project/name), but the definition itself is always the plain "Feature" shape.
function newWorkflow(projectId: number): number {
  return makeWorkflow(projectId, {
    name: `Feature-${crypto.randomUUID()}`,
    definition: defaultWorkflowDef('Feature'),
  }).id;
}

function newRepo(projectId: number): number {
  return makeRepo(projectId).id;
}

function makeReadyTask(projectId: number, workflowId: number, repoId: number, position: number): number {
  const id = makeTask(projectId, { workflowId, position }).id;
  insert('task_repos', { task_id: id, repo_id: repoId });
  return id;
}

function runCount(taskId: number): number {
  return one<{ c: number }>('SELECT COUNT(*) c FROM runs WHERE task_id = ?', taskId)!.c;
}

// A Ready task with no task_repos row at all - the case the removed "first
// repo" fallback used to paper over silently.
function makeReadyTaskWithNoRepo(projectId: number, workflowId: number, position: number): number {
  return makeTask(projectId, { workflowId, position }).id;
}

// startTaskForRepos fires an unawaited execute(); its first await is on a real
// git call, so nothing past that point runs synchronously inside kick() - the
// promise below never resolving is exactly what a real detached agent turn
// looks like from the scheduler's point of view.
function neverResolves(): void {
  runClaude.mockReturnValue({ promise: new Promise(() => {}), cancel: vi.fn() });
}

// ---------- tests ----------

test('a Ready task waiting on an unfinished sibling from the same breakdown is skipped, while an unrelated Ready task still starts', () => {
  neverResolves();
  const owner = makeOwner().id;
  const project = newProject(owner);
  const wf = newWorkflow(project);
  const repo = newRepo(project);
  try {
    const blocker = makeReadyTask(project, wf, repo, 1000);
    const blocked = makeReadyTask(project, wf, repo, 2000);
    const unrelated = makeReadyTask(project, wf, repo, 3000);
    insert('task_deps', { task_id: blocked, depends_on_id: blocker, reason: 'plan' });

    scheduler.kick(project);

    assert.equal(runCount(blocker), 1, 'the blocker itself has no dependency of its own and starts normally');
    assert.equal(runCount(blocked), 0, 'a task waiting on an unfinished sibling must not start');
    assert.equal(
      runCount(unrelated),
      1,
      'skipping a blocked task must not stop the scheduler from considering the next one',
    );
  } finally {
    cleanupProject(project);
  }
});

test('a task starts once its blocker reaches done', () => {
  neverResolves();
  const owner = makeOwner().id;
  const project = newProject(owner);
  const wf = newWorkflow(project);
  const repo = newRepo(project);
  try {
    const blocker = makeReadyTask(project, wf, repo, 1000);
    const blocked = makeReadyTask(project, wf, repo, 2000);
    insert('task_deps', { task_id: blocked, depends_on_id: blocker, reason: 'overlap' });
    run(`UPDATE tasks SET status = 'done' WHERE id = ?`, blocker);

    scheduler.kick(project);

    assert.equal(runCount(blocked), 1, 'a task waits only while its blocker is unfinished, not forever');
  } finally {
    cleanupProject(project);
  }
});

test('behaviour is unchanged for a task with no task_deps rows', () => {
  neverResolves();
  const owner = makeOwner().id;
  const project = newProject(owner);
  const wf = newWorkflow(project);
  const repo = newRepo(project);
  try {
    const solo = makeReadyTask(project, wf, repo, 1000);
    scheduler.kick(project);
    assert.equal(runCount(solo), 1, 'a task from outside any whiteboard breakdown is never gated');
  } finally {
    cleanupProject(project);
  }
});

// Manual start (POST /tasks/:id/start) goes through runner.startTaskForRepos()
// directly and never through kick() at all, so it is unaffected by task_deps by
// construction - this only documents that scheduler.kick() itself is the sole gate.
test('a run already in flight is not double-counted against the blocker check', () => {
  neverResolves();
  const owner = makeOwner().id;
  const project = newProject(owner, 1);
  const wf = newWorkflow(project);
  const repo = newRepo(project);
  try {
    const blocker = makeReadyTask(project, wf, repo, 1000);
    const blocked = makeReadyTask(project, wf, repo, 2000);
    insert('task_deps', { task_id: blocked, depends_on_id: blocker, reason: 'plan' });

    // First kick: only one concurrency slot, so only the blocker starts.
    scheduler.kick(project);
    assert.equal(runCount(blocker), 1);
    assert.equal(runCount(blocked), 0);

    // A second kick while the blocker is still running (not done) must still
    // refuse the blocked task, even though a slot is free again in this fixture
    // (max_concurrent 1 and the blocker's run already counts as running).
    scheduler.kick(project);
    assert.equal(runCount(blocked), 0);
  } finally {
    cleanupProject(project);
  }
});

// docs/product-tasks-plan.md, Phase 3a: the removed "project's first repo"
// fallback used to start this task silently. Now resolveStartRepos()
// (services/startTask.ts) refuses it, and the scheduler leaves it queued for
// a person to attach a repo, set a default, or switch workflows.
test('a queued task on a multi-repo project with nothing attached and a repo-first workflow stays queued', () => {
  neverResolves();
  const owner = makeOwner().id;
  const project = newProject(owner);
  const wf = newWorkflow(project);
  newRepo(project);
  newRepo(project);
  try {
    const task = makeReadyTaskWithNoRepo(project, wf, 1000);
    scheduler.kick(project);
    assert.equal(runCount(task), 0, 'a multi-repo project with no default and nothing attached must not guess');
  } finally {
    cleanupProject(project);
  }
});

// docs/product-tasks-plan.md, Phase 5a: an umbrella is never run, so the
// machine's own queue must skip it even while a manual drag (or the last
// child leaving, which the 0044 triggers can turn into 'ready') leaves it
// sitting in Ready.
test('a Ready task with children is skipped by the scheduler queue - it is an umbrella', () => {
  neverResolves();
  const owner = makeOwner().id;
  const project = newProject(owner);
  const wf = newWorkflow(project);
  const repo = newRepo(project);
  try {
    const parent = makeReadyTask(project, wf, repo, 1000);
    // A ready child both gives the parent one (making it an umbrella) and, via
    // the 0044 triggers, is what naturally derives the parent back to 'ready'
    // after this insert - so the assertion below is genuinely exercising the
    // "has children" check, not just an unrelated status mismatch.
    insert('tasks', {
      project_id: project,
      parent_id: parent,
      title: 'Child',
      status: 'ready',
      priority: 'P2',
      position: 2000,
      created_at: new Date().toISOString(),
    });
    assert.equal(one<{ status: string }>('SELECT status FROM tasks WHERE id = ?', parent)?.status, 'ready');

    scheduler.kick(project);

    assert.equal(runCount(parent), 0, 'a task with children must never be picked up by the scheduler');
  } finally {
    cleanupProject(project);
  }
});

// Bug: a lead parked at a repository block (its children running it) still
// reads status 'running' on its own row, even though no agent is doing
// anything for it - a plain COUNT(*) over 'running' runs spent a concurrency
// slot on it forever. kick() must filter it out the same way the board does
// (services/runner/state.ts's isParkedLead).
test('a parked lead does not take a concurrency slot - the queue still starts a task behind it', () => {
  neverResolves();
  const owner = makeOwner().id;
  const project = newProject(owner, 2); // max_concurrent 2
  const wf = newWorkflow(project);
  const repo = newRepo(project);
  const leadTask = makeTask(project, { workflowId: wf }).id;
  const leadWf = {
    name: 'Cross-repo',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      {
        id: 'scope',
        title: 'Scope',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: [],
        gate: 'auto',
        retry: 0,
        maxTurns: 30,
        timeoutMin: 15,
        prompt: '',
        scope: 'project',
      },
      {
        id: 'implement',
        title: 'Implement',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: [],
        gate: 'auto',
        retry: 0,
        maxTurns: 30,
        timeoutMin: 15,
        prompt: '',
      },
    ],
  };
  const stage = (id: string, title: string, status: string, summary: string) => ({
    id,
    title,
    status,
    summary,
    session_id: null,
    attempts: 0,
    model: 'sonnet',
  });
  makeRun(leadTask, project, null, {
    scope: 'project',
    workspace: '/tmp/workspace',
    workflowDef: leadWf,
    status: 'running',
    stageIndex: 1,
    stages: [stage('scope', 'Scope', 'done', 'Needs changes.'), stage('implement', 'Implement', 'running', 'In web')],
  });
  makeRun(leadTask, project, repo, { scope: 'repo', status: 'running', stageIndex: 1 });

  try {
    const queued = makeReadyTask(project, wf, repo, 1000);
    scheduler.kick(project);
    assert.equal(runCount(queued), 1, 'the parked lead must not count against the concurrency cap');
  } finally {
    cleanupProject(project);
  }
});

// A task nobody ever picked a workflow for used to stay queued forever unless
// some other workflow happened to sort first alphabetically. null now means
// Dynamic (services/dynamicWorkflow.ts), so the queue starts it like any other
// Ready task instead of skipping it.
test('a Ready task with no workflow starts as Dynamic, not skipped and not any other workflow', () => {
  neverResolves();
  const owner = makeOwner().id;
  const project = newProject(owner);
  newWorkflow(project); // present, but must not be silently picked
  const repo = newRepo(project);
  const task = makeTask(project, { position: 1000 }).id;
  insert('task_repos', { task_id: task, repo_id: repo });
  try {
    scheduler.kick(project);
    assert.equal(runCount(task), 1, 'a task with no workflow must still start, as a Dynamic run');
    const run = one<{ workflow_id: number | null; workflow_name: string }>(
      'SELECT workflow_id, workflow_name FROM runs WHERE task_id = ?',
      task,
    );
    assert.equal(run?.workflow_id, null, 'a Dynamic run must not be attributed to any saved workflow');
    assert.equal(run?.workflow_name, 'Dynamic');
  } finally {
    cleanupProject(project);
  }
});

test("the same task starts once the project's default repo is set", () => {
  neverResolves();
  const owner = makeOwner().id;
  const project = newProject(owner);
  const wf = newWorkflow(project);
  newRepo(project);
  const defaultRepo = newRepo(project);
  update('projects', project, { default_repo_id: defaultRepo });
  try {
    const task = makeReadyTaskWithNoRepo(project, wf, 1000);
    scheduler.kick(project);
    assert.equal(runCount(task), 1, "a person's explicit default repo is enough to decide");
    assert.equal(one<{ repo_id: number }>('SELECT repo_id FROM runs WHERE task_id = ?', task)?.repo_id, defaultRepo);
  } finally {
    cleanupProject(project);
  }
});
