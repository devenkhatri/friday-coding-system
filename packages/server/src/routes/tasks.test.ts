import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { insert, many, one, run } from '../db.js';
import { nowIso } from '../util.js';
import { tasksRouter } from './tasks.js';
import { runsRouter } from './runs.js';
import { resolveWorkflowId, resolveRepoId } from '../services/tasks.js';
import * as scheduler from '../services/scheduler.js';
import * as docs from '../services/docs.js';
import type { ClaudeResult } from '../services/claude.js';
import {
  makeOwner,
  makeUser,
  makeProject,
  joinProject,
  makeWorkflow,
  defaultWorkflowDef,
  makeRepo,
  makeTask,
  makeRun,
  makePlanSession,
  makeComment,
  makeQuestion,
  cleanupProject,
  withApp,
} from '../test/fixtures.js';

// The board's AI-draft rows go through the same detached agent as improve.test.ts
// covers in depth; these route tests only need to know the HTTP layer wires up right
// (202 + auth), so the agent itself stays mocked and never actually runs.
const runClaude = vi.fn();
vi.mock('../services/claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

// ---------- fixtures ----------
// Owners bypass project_members entirely (see auth.projectRole), which keeps
// fixture setup down to just the rows these tests actually care about.

// startDraft checks the project folder exists before spawning the agent, so draft
// routes need a project backed by a real directory rather than the '/tmp/x' fixture
// the other route tests use.
function makeDraftableProject(ownerId: number): { id: number; dir: string } {
  const dir = `tasks-route-${crypto.randomUUID()}`;
  return makeProject({ dir, onDisk: true, name: dir, owner: ownerId });
}

// A promise the test resolves to let a held agent turn finish.
function deferred(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>(r => {
    release = r;
  });
  return { promise, release };
}

// ---------- POST /projects/:projectId/tasks ----------

test('creating a task persists the chosen workflow_id and repo_ids', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id);
  const repo = makeRepo(project.id);
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Do the thing', workflow_id: wf.id, repo_ids: [repo.id] }),
      });
      assert.equal(res.status, 200);
      const task = await res.json();
      assert.equal(task.workflow_id, wf.id);
      assert.ok(Array.isArray(task.repo_ids) && task.repo_ids.includes(repo.id));
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('creating a task without a workflow or repo leaves them null', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Do the thing' }),
      });
      assert.equal(res.status, 200);
      const task = await res.json();
      assert.equal(task.workflow_id, null);
      assert.deepEqual(task.repo_ids, []);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// docs/workflow-simplification-plan.md, Phase 3: how much thinking a task is
// worth, set at creation, changed on the rail, and rejected outright when it is
// not one of the three - a typo must never quietly become 'standard'.
test('creating a task carries its effort level, defaults to standard, and rejects a junk one', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const create = (body: unknown) =>
        fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });

      const deep = await create({ title: 'Rework the scheduler', effort_level: 'deep' });
      const plain = await create({ title: 'Fix the typo' });
      const junk = await create({ title: 'Nope', effort_level: 'extreme' });

      assert.deepEqual(
        {
          deep: [deep.status, (await deep.json()).effort_level],
          plain: [plain.status, (await plain.json()).effort_level],
          junk: junk.status,
        },
        { deep: [200, 'deep'], plain: [200, 'standard'], junk: 400 },
      );
    });
  } finally {
    cleanupProject(project.id);
  }
});

// Task #122: the New Task dialog's Autopilot switch is captured on creation,
// off unless it was pressed, and the rail's switch flips it afterwards with a
// line on the activity trail - the runner's own behaviour behind the flag is
// services/runner.autopilot.test.ts's business.
test('creating a task carries its Autopilot setting, following by default, and patching it records the change', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const create = (body: unknown) =>
        fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      const on = await create({ title: 'Ship it hands-off', autopilot: true });
      const plain = await create({ title: 'Ship it by hand' });
      const onTask = await on.json();
      const plainTask = await plain.json();

      const patched = await fetch(`${base}/api/tasks/${plainTask.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ autopilot: true }),
      });
      const detail = await (await fetch(`${base}/api/tasks/${plainTask.id}`)).json();

      assert.deepEqual(
        {
          on: [on.status, onTask.autopilot],
          plain: [plain.status, plainTask.autopilot],
          patched: [patched.status, (await patched.json()).autopilot],
          stored: one<{ autopilot_mode: string | null }>('SELECT autopilot_mode FROM tasks WHERE id = ?', plainTask.id)!
            .autopilot_mode,
          trail: many<{ data: string }>(
            `SELECT data FROM task_activity WHERE task_id = ? AND type = 'autopilot_changed'`,
            plainTask.id,
          ).map(a => JSON.parse(a.data)),
          decisions: detail.decisions,
        },
        {
          on: [200, true],
          plain: [200, null],
          patched: [200, true],
          stored: 'on',
          trail: [{ on: true }],
          decisions: [],
        },
      );
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('patching a task changes its effort level, records it on the activity trail, and rejects a junk one', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const task = makeTask(project.id, { title: 'Rework the scheduler' });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const patch = (body: unknown) =>
        fetch(`${base}/api/tasks/${task.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });

      const ok = await patch({ effort_level: 'light' });
      const junk = await patch({ effort_level: 'enormous' });
      const trail = many<{ type: string; data: string }>(
        'SELECT type, data FROM task_activity WHERE task_id = ? ORDER BY id',
        task.id,
      )
        .filter(a => a.type === 'effort_level_changed')
        .map(a => JSON.parse(a.data) as { from: string; to: string });

      assert.deepEqual(
        {
          ok: [ok.status, (await ok.json()).effort_level],
          junk: junk.status,
          stored: one<{ effort_level: string }>('SELECT effort_level FROM tasks WHERE id = ?', task.id)!.effort_level,
          trail,
        },
        {
          ok: [200, 'light'],
          junk: 400,
          stored: 'light',
          trail: [{ from: 'standard', to: 'light' }],
        },
      );
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('creating a task rejects a workflow_id from another project', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const otherProject = makeProject({ owner: owner.id });
  const foreignWf = makeWorkflow(otherProject.id);
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Do the thing', workflow_id: foreignWf.id }),
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.match(body.error, /workflow not found/);
    });
  } finally {
    cleanupProject(project.id);
    cleanupProject(otherProject.id);
  }
});

test('creating a task rejects a repo_id from another project', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const otherProject = makeProject({ owner: owner.id });
  const foreignRepo = makeRepo(otherProject.id);
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Do the thing', repo_id: foreignRepo.id }),
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.match(body.error, /repo not found/);
    });
  } finally {
    cleanupProject(project.id);
    cleanupProject(otherProject.id);
  }
});

// docs/product-tasks-plan.md, Phase 5a: "Add subtask" with dependencies -
// depends_on on the plain create route, not the whiteboard batch one.
test('creating a task with depends_on wires task_deps once the sibling shares its parent_id', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const parent = makeTask(project.id, { title: 'Umbrella' });
  const sibling = makeTask(project.id, { title: 'Sibling', parentId: parent.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'New subtask', parent_id: parent.id, depends_on: [sibling.id] }),
      });
      assert.equal(res.status, 200);
      const task = await res.json();
      const dep = one<any>('SELECT * FROM task_deps WHERE task_id = ?', task.id);
      assert.equal(dep.depends_on_id, sibling.id);
      assert.equal(dep.reason, 'plan');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('creating a task rejects a depends_on id from a different umbrella', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const parent = makeTask(project.id, { title: 'Umbrella' });
  const otherParent = makeTask(project.id, { title: 'A different umbrella' });
  const outsider = makeTask(project.id, { title: "The other umbrella's own child", parentId: otherParent.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const before = one<{ c: number }>('SELECT COUNT(*) c FROM tasks WHERE project_id = ?', project.id)!.c;
      const res = await fetch(`${base}/api/projects/${project.id}/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'New subtask', parent_id: parent.id, depends_on: [outsider.id] }),
      });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /depends_on must name tasks with the same parent/);
      // The task itself still landed - only the edge failed - the same way an
      // invalid repo_id already leaves a task row behind today (createTask
      // inserts the row before validating repo_ids against it).
      const after = one<{ c: number }>('SELECT COUNT(*) c FROM tasks WHERE project_id = ?', project.id)!.c;
      assert.equal(after, before + 1, 'the task itself was created before the bad edge was found');
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- POST /projects/:projectId/tasks with start: true ----------

test('creating a task with start: true and an explicit workflow_id creates it and starts a run on that workflow', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const feature = makeWorkflow(project.id, { name: 'Feature' });
  const repo = makeRepo(project.id);
  // The run only needs to start, not finish, for the assertions below.
  runClaude.mockReturnValue({ promise: new Promise(() => {}), cancel: vi.fn() });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Do the thing', workflow_id: feature.id, start: true }),
      });
      assert.equal(res.status, 200);
      const task = await res.json();
      assert.equal(task.title, 'Do the thing');
      assert.ok(Array.isArray(task.run_ids) && task.run_ids.length === 1, 'exactly one run must have started');
      const startedRun = one<{ workflow_id: number; repo_id: number }>(
        'SELECT workflow_id, repo_id FROM runs WHERE task_id = ?',
        task.id,
      );
      assert.equal(startedRun?.workflow_id, feature.id, 'the run must use the workflow that was explicitly chosen');
      assert.equal(startedRun?.repo_id, repo.id, "the run must fall back to the project's only repo");
    });
  } finally {
    cleanupProject(project.id);
  }
});

// A workflow_id left unset now means Dynamic (no predefined stage sequence),
// not "fall back to the project's default workflow" - see services/dynamicWorkflow.ts.
test('creating a task with start: true and no workflow chosen runs it as Dynamic, not the project default', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  makeWorkflow(project.id, { name: 'Feature' }); // present, but must not be silently picked
  const repo = makeRepo(project.id);
  runClaude.mockReturnValue({ promise: new Promise(() => {}), cancel: vi.fn() });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Do the thing', start: true }),
      });
      assert.equal(res.status, 200);
      const task = await res.json();
      assert.equal(task.workflow_id, null, 'no workflow was chosen, so the task stays Dynamic');
      assert.ok(Array.isArray(task.run_ids) && task.run_ids.length === 1, 'exactly one run must have started');
      const startedRun = one<{ workflow_id: number | null; workflow_name: string; repo_id: number }>(
        'SELECT workflow_id, workflow_name, repo_id FROM runs WHERE task_id = ?',
        task.id,
      );
      assert.equal(startedRun?.workflow_id, null, 'the run must not fall back to the project default');
      assert.equal(startedRun?.workflow_name, 'Dynamic');
      assert.equal(startedRun?.repo_id, repo.id, "the run must fall back to the project's only repo");
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('creating a task with start: true on a project with no repository fails and leaves no task behind', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  makeWorkflow(project.id, { name: 'Feature' });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const before = one<{ c: number }>('SELECT COUNT(*) c FROM tasks WHERE project_id = ?', project.id)!.c;
      const res = await fetch(`${base}/api/projects/${project.id}/tasks`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'Do the thing', start: true }),
      });
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /has no repository yet/);
      const after = one<{ c: number }>('SELECT COUNT(*) c FROM tasks WHERE project_id = ?', project.id)!.c;
      assert.equal(after, before, 'a precondition failure must leave no task behind');
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- POST /projects/:projectId/tasks/batch ----------

test('the batch endpoint creates every kept task and wires depends_on into task_deps', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id);
  const repo = makeRepo(project.id);
  const plan = makePlanSession(project.id);
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/tasks/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          plan_session_id: plan.id,
          tasks: [
            {
              title: 'Add the queue table',
              priority: 'P1',
              repo_id: repo.id,
              workflow_id: wf.id,
              touches: ['db.ts'],
              depends_on: [],
            },
            {
              title: 'Wire the worker',
              priority: 'P3',
              repo_id: repo.id,
              workflow_id: wf.id,
              touches: ['worker.ts'],
              depends_on: [0],
            },
            // depends_on carries both the model's own edge (0) and an
            // overlap-derived one (1); overlap_depends_on says which is which.
            {
              title: 'Also touches the queue table',
              priority: 'P2',
              repo_id: repo.id,
              workflow_id: wf.id,
              touches: ['db.ts'],
              depends_on: [0, 1],
              overlap_depends_on: [0],
            },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      const created = body.tasks;
      assert.equal(body.umbrella_id, null, 'a batch with no umbrella field creates none');
      assert.equal(created.length, 3);
      assert.equal(created[0].title, 'Add the queue table');
      assert.equal(created[1].title, 'Wire the worker');
      // Every created ticket is tagged with the whiteboard it came from.
      const rows = one<any>('SELECT plan_session_id FROM tasks WHERE id = ?', created[0].id);
      assert.equal(rows.plan_session_id, plan.id);

      const dep = one<any>('SELECT * FROM task_deps WHERE task_id = ?', created[1].id);
      assert.equal(dep.depends_on_id, created[0].id);
      assert.equal(dep.reason, 'plan');
      assert.equal(
        one('SELECT 1 FROM task_deps WHERE task_id = ?', created[0].id),
        null,
        'the first ticket has no blocker of its own',
      );

      const deps2 = many<any>('SELECT * FROM task_deps WHERE task_id = ? ORDER BY depends_on_id', created[2].id);
      assert.equal(deps2.length, 2);
      assert.equal(deps2[0].depends_on_id, created[0].id);
      assert.equal(deps2[0].reason, 'overlap');
      assert.equal(deps2[1].depends_on_id, created[1].id);
      assert.equal(deps2[1].reason, 'plan');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('the batch endpoint silently drops a self edge, a forward edge, and an out-of-range edge', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/tasks/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tasks: [
            { title: 'First', depends_on: [] },
            // 1: itself (self edge). 2: does not exist in this batch (out of
            // range / a row that was dropped before the request was sent).
            { title: 'Second', depends_on: [1, 2] },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const created = (await res.json()).tasks;
      assert.equal(
        one('SELECT 1 FROM task_deps WHERE task_id = ?', created[1].id),
        null,
        'a self/forward/out-of-range edge must never reach task_deps',
      );
    });
  } finally {
    cleanupProject(project.id);
  }
});

// docs/product-tasks-plan.md, Phase 5a: the whiteboard batch route creates the
// parent first, and every row lands under it with its dependency edges intact.
test('the batch endpoint creates an umbrella parent first when the request names one, and every row lands as its child', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id);
  const repo = makeRepo(project.id);
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/tasks/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          umbrella: { title: 'Bring web and mobile up to date with the backend', description: 'the audit' },
          tasks: [
            { title: 'Add the missing web calls', priority: 'P1', repo_id: repo.id, workflow_id: wf.id },
            {
              title: 'Add the missing mobile calls',
              priority: 'P1',
              repo_id: repo.id,
              workflow_id: wf.id,
              depends_on: [0],
            },
          ],
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.ok(body.umbrella_id, 'the parent lands and its id comes back');
      assert.equal(body.tasks.length, 2);

      const umbrella = one<any>('SELECT * FROM tasks WHERE id = ?', body.umbrella_id);
      assert.equal(umbrella.title, 'Bring web and mobile up to date with the backend');
      assert.equal(umbrella.parent_id, null, 'the umbrella itself is a top-level task');

      for (const t of body.tasks) {
        assert.equal(
          one<any>('SELECT parent_id FROM tasks WHERE id = ?', t.id).parent_id,
          body.umbrella_id,
          'every row of the batch is a child of the new umbrella',
        );
      }
      // The dependency edge between the two children survives the parenting.
      const dep = one<any>('SELECT * FROM task_deps WHERE task_id = ?', body.tasks[1].id);
      assert.equal(dep.depends_on_id, body.tasks[0].id);

      // The umbrella itself is refused if someone tries to start it directly.
      const startRes = await fetch(`${base}/api/tasks/${body.umbrella_id}/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(startRes.status, 400);
      assert.match((await startRes.json()).error, /this task is an umbrella for its subtasks: start them instead/);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('the batch endpoint rejects an unknown plan_session_id and requires at least one task', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const otherProject = makeProject({ owner: owner.id });
  const foreignPlan = makePlanSession(otherProject.id);
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const badSession = await fetch(`${base}/api/projects/${project.id}/tasks/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ plan_session_id: foreignPlan.id, tasks: [{ title: 'X' }] }),
      });
      assert.equal(badSession.status, 400);
      assert.match((await badSession.json()).error, /plan session not found/);

      const empty = await fetch(`${base}/api/projects/${project.id}/tasks/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tasks: [] }),
      });
      assert.equal(empty.status, 400);
    });
  } finally {
    cleanupProject(project.id);
    cleanupProject(otherProject.id);
  }
});

// Task #79: the whole batch is one transaction (routes/tasks.ts) so a mid-list
// failure - here, a repo_id belonging to another project - cannot leave the
// earlier rows on the board with no way to tell which ones landed, the wart the
// old row-by-row client loop had.
test('the batch endpoint creates nothing when a row partway through is invalid', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const otherProject = makeProject({ owner: owner.id });
  const foreignRepo = makeRepo(otherProject.id);
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const before = one<{ c: number }>('SELECT COUNT(*) c FROM tasks WHERE project_id = ?', project.id)!.c;
      const res = await fetch(`${base}/api/projects/${project.id}/tasks/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          tasks: [{ title: 'Lands fine' }, { title: 'Breaks here', repo_id: foreignRepo.id }],
        }),
      });
      assert.equal(res.status, 400);
      const after = one<{ c: number }>('SELECT COUNT(*) c FROM tasks WHERE project_id = ?', project.id)!.c;
      assert.equal(after, before, 'a failed batch must not half-create tasks');
    });
  } finally {
    cleanupProject(project.id);
    cleanupProject(otherProject.id);
  }
});

// docs/workflow-simplification-plan.md, Phase 4: a batch that came out of a plan
// document writes the umbrella back onto that document, so the Plans row can say
// "converted" without anybody storing a flag.
test('a batch with doc_id writes the umbrella onto the document, and a second batch reuses it', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const otherProject = makeProject({ owner: owner.id });
  const doc = docs.createNote(project.id, { title: 'Queue plan', content: '# Plan', userId: null, kind: 'plan' });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const post = (body: unknown) =>
        fetch(`${base}/api/projects/${project.id}/tasks/batch`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });

      const first = await post({
        doc_id: doc.id,
        umbrella: { title: 'Queue plan', description: '' },
        tasks: [{ title: 'Add the queue table' }],
      });
      assert.equal(first.status, 200);
      const firstBody = await first.json();
      assert.ok(firstBody.umbrella_id);
      const converted = docs.get(doc.id)!;
      assert.equal(converted.umbrella_task_id, firstBody.umbrella_id);
      assert.equal(converted.plan_state, 'converted');
      assert.equal(converted.umbrella!.children_total, 1);

      // The next wave names an umbrella too - the review dialog always does -
      // but the document already has one, so no second parent is created.
      const before = one<{ c: number }>('SELECT COUNT(*) c FROM tasks WHERE project_id = ?', project.id)!.c;
      const second = await post({
        doc_id: doc.id,
        umbrella: { title: 'Queue plan (again)', description: '' },
        tasks: [{ title: 'Drain the queue' }],
      });
      assert.equal(second.status, 200);
      const secondBody = await second.json();
      assert.equal(secondBody.umbrella_id, firstBody.umbrella_id, 'the existing umbrella is reused');
      assert.equal(
        one<{ c: number }>('SELECT COUNT(*) c FROM tasks WHERE project_id = ?', project.id)!.c,
        before + 1,
        'only the new child is created, not a second umbrella',
      );
      assert.equal(docs.get(doc.id)!.umbrella!.children_total, 2);

      // A document from another project is not this project's to convert.
      const foreign = docs.createNote(otherProject.id, { title: 'Theirs', content: 'x', userId: null, kind: 'plan' });
      const refused = await post({ doc_id: foreign.id, tasks: [{ title: 'Nope' }] });
      assert.equal(refused.status, 404);
    });
  } finally {
    cleanupProject(project.id);
    cleanupProject(otherProject.id);
  }
});

// "Create and start": Ready is the machine's queue (services/scheduler.ts), so
// the children go there and auto-run goes on if it was off.
test('a batch with start marks the children ready, leaves the umbrella to its trigger, and switches auto-run on', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    run('UPDATE projects SET auto_run = 0 WHERE id = ?', project.id);
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/tasks/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          start: true,
          umbrella: { title: 'Queue plan', description: '' },
          tasks: [{ title: 'Add the queue table' }, { title: 'Drain it' }],
        }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      for (const t of body.tasks) {
        assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', t.id).status, 'ready');
      }
      // The umbrella's own status is derived from its children, never set here.
      assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', body.umbrella_id).status, 'ready');
      assert.equal(one<any>('SELECT auto_run FROM projects WHERE id = ?', project.id).auto_run, 1);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a batch without start leaves the children in backlog and auto-run alone', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    run('UPDATE projects SET auto_run = 0 WHERE id = ?', project.id);
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/tasks/batch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tasks: [{ title: 'Add the queue table' }] }),
      });
      const body = await res.json();
      assert.equal(one<any>('SELECT status FROM tasks WHERE id = ?', body.tasks[0].id).status, 'backlog');
      assert.equal(one<any>('SELECT auto_run FROM projects WHERE id = ?', project.id).auto_run, 0);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- PATCH /tasks/:id ----------

test('patching a task can change and clear workflow_id', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf1 = makeWorkflow(project.id, { name: 'Feature' });
  const wf2 = makeWorkflow(project.id, { name: 'Bug' });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const created = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Do the thing', workflow_id: wf1.id }),
        })
      ).json();

      const patched = await (
        await fetch(`${base}/api/tasks/${created.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workflow_id: wf2.id }),
        })
      ).json();
      assert.equal(patched.workflow_id, wf2.id);

      const cleared = await (
        await fetch(`${base}/api/tasks/${created.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ workflow_id: '' }),
        })
      ).json();
      assert.equal(cleared.workflow_id, null);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// Found by the product-tasks end-to-end pass: optionalId carries .default(null),
// so wrapping it in .optional() made an absent key parse as null under zod 4.
// A PATCH that only changed the priority then cleared the assignee, the
// workflow, and - through the repo_id branch - every repository of the task.
test('patching one field of a task leaves its assignee, workflow and repositories alone', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id, { name: 'Feature' });
  const repo = makeRepo(project.id, { name: 'web', path: '/tmp/x/web' });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const created = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            title: 'Do the thing',
            workflow_id: wf.id,
            assignee_id: owner.id,
            repo_ids: [repo.id],
          }),
        })
      ).json();
      assert.equal(created.assignee_id, owner.id);
      assert.deepEqual(created.repo_ids, [repo.id]);

      const patched = await (
        await fetch(`${base}/api/tasks/${created.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ priority: 'P1' }),
        })
      ).json();
      assert.equal(patched.priority, 'P1');
      assert.equal(patched.assignee_id, owner.id, 'the assignee must survive an unrelated patch');
      assert.equal(patched.workflow_id, wf.id, 'the workflow must survive an unrelated patch');
      assert.deepEqual(patched.repo_ids, [repo.id], 'the repositories must survive an unrelated patch');
    });
  } finally {
    cleanupProject(project.id);
  }
});

// Bug #49: a task whose command already ran (approved to Done) can be dragged
// back into Up Next by mistake. The board's PATCH handler kicks the scheduler
// the instant a task lands in 'ready', and on a project with auto-run on, the
// scheduler pulls straight from that column with no regard for whether the
// task already has a finished run - so the mis-drag silently starts a brand
// new run of the already-executed command. Once that run is live, the task's
// status is 'running', which PATCH rejects for every further status change
// ("active run; cancel it first") - so the very "move it back to Done" recovery
// the user wants is blocked until they cancel the run they never asked for.
test('dragging a finished task into Up Next must not silently re-run it, and it must be movable back to Done', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id);
  const repo = makeRepo(project.id);
  run('UPDATE projects SET auto_run = 1 WHERE id = ?', project.id);
  // The mock's returned promise never resolves, so the started run just sits
  // 'running' - exactly like a real in-flight agent turn would.
  runClaude.mockReturnValue({ promise: new Promise(() => {}), cancel: vi.fn() });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const created = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Do the thing', workflow_id: wf.id, repo_id: repo.id }),
        })
      ).json();
      // Simulate the task's prior life: it ran once, and a human approved it to Done.
      makeRun(created.id, project.id, repo.id, { status: 'done', finishedAt: nowIso() });
      run(`UPDATE tasks SET status = 'done' WHERE id = ?`, created.id);

      // The mis-drag: Done -> Up Next.
      const toReady = await fetch(`${base}/api/tasks/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'ready' }),
      });
      assert.equal(toReady.status, 200);

      // Skipping the synchronous kick on this one request isn't enough: the
      // periodic sweep and every "a slot just freed up" event call kick() too,
      // and both pull from the same 'ready' queue. Simulate that here.
      scheduler.kick(project.id);

      const afterDrag = one<any>('SELECT status FROM tasks WHERE id = ?', created.id);
      const runsAfterDrag = one<{ c: number }>('SELECT COUNT(*) c FROM runs WHERE task_id = ?', created.id)!.c;
      // The already-executed command must not be re-run just because the card
      // passed through the Up Next column.
      assert.equal(runsAfterDrag, 1, 'landing in Up Next must not start a new run of an already-finished task');
      assert.equal(afterDrag.status, 'ready', 'the task must still be manually movable, not swept into a run');

      // Now move it back to Done, as the user intended.
      const toDone = await fetch(`${base}/api/tasks/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'done' }),
      });
      assert.equal(toDone.status, 200, 'a task must be movable from Up Next back to Done');
      const afterReturn = one<any>('SELECT status FROM tasks WHERE id = ?', created.id);
      assert.equal(afterReturn.status, 'done');

      // Unlike the mis-drag, an explicit reopen is a deliberate ask for a rerun -
      // it must still land in the scheduler's queue and actually get picked up.
      const reopen = await fetch(`${base}/api/tasks/${created.id}/finish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action: 'reopen' }),
      });
      assert.equal(reopen.status, 200);
      scheduler.kick(project.id);
      const runsAfterReopen = one<{ c: number }>('SELECT COUNT(*) c FROM runs WHERE task_id = ?', created.id)!.c;
      assert.equal(runsAfterReopen, 2, 'an explicit reopen must still let the scheduler start a fresh run');
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- POST /tasks/:id/start ----------

test('starting a task with no workflow ever selected runs it as Dynamic instead of failing', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id);
  runClaude.mockReturnValue({ promise: new Promise(() => {}), cancel: vi.fn() });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const created = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Do the thing', repo_id: repo.id }),
        })
      ).json();

      const res = await fetch(`${base}/api/tasks/${created.id}/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 200);
      const startedRun = one<{ workflow_id: number | null; workflow_name: string }>(
        'SELECT workflow_id, workflow_name FROM runs WHERE task_id = ?',
        created.id,
      );
      assert.equal(startedRun?.workflow_id, null);
      assert.equal(startedRun?.workflow_name, 'Dynamic');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('starting a task fails fast when no repo was ever selected', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id);
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const created = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Do the thing', workflow_id: wf.id }),
        })
      ).json();

      const res = await fetch(`${base}/api/tasks/${created.id}/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.match(body.error, /has no repository yet/);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// null on a task's own workflow_id means Dynamic now, not "pick one for me" -
// it must never be resolved to the project's default or to any other workflow
// that happens to exist, alphabetically-first or otherwise.
test('starting a task with no workflow selected runs it as Dynamic, never the project default or any other workflow', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id);
  makeWorkflow(project.id, { name: 'Bugfix' });
  makeWorkflow(project.id, { name: 'Feature' });
  // The run only needs to start, not finish, for the assertion below.
  runClaude.mockReturnValue({ promise: new Promise(() => {}), cancel: vi.fn() });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const created = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Do the thing', repo_id: repo.id }),
        })
      ).json();

      const res = await fetch(`${base}/api/tasks/${created.id}/start`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(res.status, 200);
      const startedRun = one<{ workflow_id: number | null }>(
        'SELECT workflow_id FROM runs WHERE task_id = ?',
        created.id,
      );
      assert.equal(startedRun?.workflow_id, null, 'no workflow was ever chosen for this task, so it must stay Dynamic');
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- resolveWorkflowId / resolveRepoId fallback used by /start ----------
// These exercise the "already selected at Create time" fallback (body value ?? task's
// persisted value) directly, without going through runner.startTask's real git/agent side effects.

test('resolveWorkflowId/resolveRepoId fall back to the task-level values used by /start', () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const wf = makeWorkflow(project.id);
  const repo = makeRepo(project.id);
  try {
    const bodyWorkflowId: number | undefined = undefined;
    const bodyRepoId: number | undefined = undefined;
    // body omits workflow_id/repo_id entirely -> falls back to the task's persisted choice
    assert.equal(resolveWorkflowId(project.id, bodyWorkflowId ?? wf.id), wf.id);
    assert.equal(resolveRepoId(project.id, bodyRepoId ?? repo.id), repo.id);
    // an explicit body value still wins over the task's persisted choice
    const wf2 = makeWorkflow(project.id, { name: 'Bug' });
    const explicitBodyWorkflowId: number | undefined = wf2.id;
    assert.equal(resolveWorkflowId(project.id, explicitBodyWorkflowId ?? wf.id), wf2.id);
  } finally {
    cleanupProject(project.id);
  }
});

test('resolveWorkflowId/resolveRepoId reject ids from a different project', () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const otherProject = makeProject({ owner: owner.id });
  const foreignWf = makeWorkflow(otherProject.id);
  try {
    assert.throws(() => resolveWorkflowId(project.id, foreignWf.id), /workflow not found/);
  } finally {
    cleanupProject(project.id);
    cleanupProject(otherProject.id);
  }
});

// ---------- GET /projects/:projectId/board ----------

test('the board reports which stage each open question came from', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id);
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const task = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Card A' }),
        })
      ).json();
      const runId = makeRun(task.id, project.id, repo.id, { status: 'waiting', finishedAt: nowIso() }).id;
      makeQuestion(task.id, runId, { options: [], context: '', fullText: '# The plan' });

      const board = await (await fetch(`${base}/api/projects/${project.id}/board`)).json();
      // The board's "View plan" action keys off stage_id, so it has to be in the payload.
      assert.equal(board.questions.length, 1);
      assert.equal(board.questions[0].stage_id, 'plan');
    });
  } finally {
    cleanupProject(project.id);
  }
});

// Task #122: the board says whether the counter agent holds a question right
// now, so its strip can say "Friday is deciding" instead of "Needs you" and
// the badge and alert dot can leave that question out (Board.tsx). A parked
// question - the agent declined - reads as the person's again.
test('the board marks a question the counter agent is deciding, and not one it parked', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id);
  const decisionFor = (taskId: number, runId: number, questionId: number, verdict: string) =>
    insert('decisions', {
      project_id: project.id,
      task_id: taskId,
      run_id: runId,
      question_id: questionId,
      stage_id: 'plan',
      kind: 'gate',
      verdict,
      answer: null,
      reasoning: verdict === 'park' ? 'The ticket leaves it open.' : '',
      cost_usd: 0,
      created_at: nowIso(),
      decided_at: verdict === 'pending' ? null : nowIso(),
    });
  try {
    const deciding = makeTask(project.id, { title: 'Being decided', status: 'waiting', autopilot: true });
    const decidingRun = makeRun(deciding.id, project.id, repo.id, { status: 'waiting' });
    const decidingQ = makeQuestion(deciding.id, decidingRun.id, { question: 'Being decided?' });
    decisionFor(deciding.id, decidingRun.id, decidingQ.id, 'pending');

    const parked = makeTask(project.id, { title: 'Parked', status: 'waiting', autopilot: true });
    const parkedRun = makeRun(parked.id, project.id, repo.id, { status: 'waiting' });
    const parkedQ = makeQuestion(parked.id, parkedRun.id, { question: 'Parked for you?' });
    decisionFor(parked.id, parkedRun.id, parkedQ.id, 'park');

    await withApp(owner.id, tasksRouter, async base => {
      const board = await (await fetch(`${base}/api/projects/${project.id}/board`)).json();
      assert.deepEqual(
        board.questions.map((q: { question: string; deciding: boolean }) => [q.question, q.deciding]),
        [
          ['Being decided?', true],
          ['Parked for you?', false],
        ],
      );
    });
  } finally {
    cleanupProject(project.id);
  }
});

// Task #120: on task #99 the first run reached the plan gate, was canceled with
// the gate unanswered, and a second run was started on the same task. The
// board's Run Console then showed the live second run wearing the dead first
// run's "Needs you" strip. abortRun (runner/lifecycle.ts) never touches the
// questions table, so the gate stays `answer IS NULL`, and the board query
// selects on that alone - it never asks whether the question's run is still
// active. The task's own active run is the only run whose questions can still
// need a person.
test("the board does not report a canceled run's unanswered gate as still needing an answer", async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id);
  try {
    await withApp(owner.id, [tasksRouter, runsRouter], async base => {
      const task = makeTask(project.id, { status: 'waiting' });
      const first = makeRun(task.id, project.id, repo.id, { status: 'waiting' }).id;
      makeQuestion(task.id, first, { fullText: '# The first plan' });

      // The human presses Cancel on the strip - the real route, the real abort.
      const canceled = await fetch(`${base}/api/runs/${first}/cancel`, { method: 'POST' });
      assert.equal(canceled.status, 200);
      assert.equal(one<{ status: string }>('SELECT status FROM runs WHERE id = ?', first)!.status, 'canceled');

      let board = await (await fetch(`${base}/api/projects/${project.id}/board`)).json();
      assert.deepEqual(board.questions, [], 'a canceled run has no gate left for anyone to answer');

      // Then starts the task again. The second run is the only active one, and
      // it has asked nothing yet - so nothing on the board needs a person.
      const second = makeRun(task.id, project.id, repo.id, { status: 'running', workflowName: 'Dynamic' }).id;
      board = await (await fetch(`${base}/api/projects/${project.id}/board`)).json();
      assert.deepEqual(
        board.activeRuns.map((r: any) => r.id),
        [second],
        'only the second run is active',
      );
      assert.deepEqual(
        board.questions,
        [],
        "the first run's stale gate must not be paired with the second run's strip",
      );
    });
  } finally {
    cleanupProject(project.id);
  }
});

// Bug #99: a task with two repos ticked runs once per repo by design (see
// runner.startTaskForRepos) - one branch, worktree and PR each. The board hands
// the Run Console those runs with nothing on them but the task they belong to,
// so both cards render the same task number, the same title and no repo at all,
// and the console reads as one ticket accidentally started twice. The repo is
// the only thing that tells the two runs apart, so the payload has to carry it.
test('the board says which repo each active run of a multi-repo task is working in', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const api = makeRepo(project.id, { name: 'api-service' });
  const web = makeRepo(project.id, { name: 'web-client' });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const task = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Touch both repos', repo_ids: [api.id, web.id] }),
        })
      ).json();
      makeRun(task.id, project.id, api.id, { status: 'running', finishedAt: nowIso() });
      makeRun(task.id, project.id, web.id, { status: 'running', finishedAt: nowIso() });

      const board = await (await fetch(`${base}/api/projects/${project.id}/board`)).json();
      assert.equal(board.activeRuns.length, 2, 'one active run per selected repo');
      // Whatever the strip ends up printing, it can only print what the board sent.
      assert.deepEqual(
        board.activeRuns.map((r: any) => r.repo_name).sort(),
        ['api-service', 'web-client'],
        'each active run must name the repo it is against, or the two cards are indistinguishable',
      );
    });
  } finally {
    cleanupProject(project.id);
  }
});

// Same bug, different failure mode: runs.repo_id has no foreign key back to
// repos (db.ts), and DELETE /projects/:id/repos/:repoId does not guard on runs
// still pointing at it. An inner join for the repo name would silently drop
// that run from the board - no strip, no cancel button, no way to answer its
// open question - which is worse than the original bug. The join has to be a
// left join so a run always stays visible even once its repo is gone.
test('an active run stays on the board even if the repo it points to no longer exists', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id, { name: 'doomed-repo' });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const task = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Repo gets deleted mid-run', repo_ids: [repo.id] }),
        })
      ).json();
      makeRun(task.id, project.id, repo.id, { status: 'running', finishedAt: nowIso() });
      run('DELETE FROM repos WHERE id = ?', repo.id);

      const board = await (await fetch(`${base}/api/projects/${project.id}/board`)).json();
      assert.equal(board.activeRuns.length, 1, 'the run must not disappear just because its repo row is gone');
      assert.equal(board.activeRuns[0].repo_name, null);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// Bug: a lead parked at a repository block (its children running the block
// itself) showed the block's first stage title and model as if an agent were
// running against the lead, and its last_line was whatever an agent last
// wrote against it - stale by the time the block actually got somewhere. The
// board must mark it parked and report the block's own running summary
// instead.
test('the board marks a lead parked at a repo block, with the block summary as last_line', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id);
  const wf = {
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
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const task = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'A cross-repo change', repo_ids: [repo.id] }),
        })
      ).json();
      makeRun(task.id, project.id, null, {
        scope: 'project',
        workspace: '/tmp/workspace',
        workflowDef: wf,
        status: 'running',
        stageIndex: 1,
        stages: [
          stage('scope', 'Scope', 'done', 'Backend and web need changes.'),
          stage('implement', 'Implement', 'running', 'In web, mobile'),
        ],
      });
      makeRun(task.id, project.id, repo.id, { status: 'running', stageIndex: 0, finishedAt: nowIso() });

      const board = await (await fetch(`${base}/api/projects/${project.id}/board`)).json();
      assert.equal(board.activeRuns.length, 2);
      const lead = board.activeRuns.find((r: { scope: string }) => r.scope === 'project');
      const repoRun = board.activeRuns.find((r: { scope: string }) => r.scope === 'repo');
      assert.equal(lead.parked, true, 'a lead parked at a repository block is parked');
      assert.equal(lead.last_line, 'In web, mobile', "the parked lead's last_line is the block's own summary");
      assert.equal(repoRun.parked, false, 'an ordinary repository run is never parked');
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- board.leads ----------
// The grouped run-console card (docs/product-tasks-plan.md): one entry per
// active lead, with one row per repository the scope stage decided on, in
// start order. services/runner/leadBoard.test.ts is the unit-level home for
// the ordering and waiting_on logic itself; these check the board route
// actually wires boardLeads() in and hands it real rows.

test('board.leads groups a parked lead with its repositories in start order', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const backend = makeRepo(project.id, { name: 'backend' });
  const frontend = makeRepo(project.id, { name: 'frontend', consumes: [backend.id] });
  const mobile = makeRepo(project.id, { name: 'mobile' });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const task = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'A cross-repo change', repo_ids: [backend.id, frontend.id] }),
        })
      ).json();
      const lead = makeRun(task.id, project.id, null, { scope: 'project', status: 'running' });
      const backendRun = makeRun(task.id, project.id, backend.id, { status: 'running' });

      const board = await (await fetch(`${base}/api/projects/${project.id}/board`)).json();
      assert.equal(board.leads.length, 1);
      const entry = board.leads[0];
      assert.equal(entry.run_id, lead.id);
      assert.equal(entry.task_id, task.id);
      assert.deepEqual(
        entry.repos.map((r: { repo_name: string }) => r.repo_name),
        ['backend', 'frontend', 'mobile'],
      );
      const [backendRow, frontendRow, mobileRow] = entry.repos;
      assert.equal(backendRow.state, 'running');
      assert.equal(backendRow.run_id, backendRun.id);
      assert.equal(backendRow.pr_url, null);
      assert.deepEqual(frontendRow.state, 'queued');
      assert.equal(frontendRow.run_id, null);
      assert.deepEqual(frontendRow.waiting_on, ['backend']);
      assert.equal(mobileRow.repo_id, mobile.id);
      assert.equal(mobileRow.state, 'skipped');
      assert.equal(mobileRow.run_id, null);
      assert.deepEqual(mobileRow.waiting_on, []);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('board.leads clears waiting_on once the dependency finishes, and carries its pr_url', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const backend = makeRepo(project.id, { name: 'backend' });
  const frontend = makeRepo(project.id, { name: 'frontend', consumes: [backend.id] });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const task = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'A cross-repo change', repo_ids: [backend.id, frontend.id] }),
        })
      ).json();
      makeRun(task.id, project.id, null, { scope: 'project', status: 'running' });
      makeRun(task.id, project.id, backend.id, {
        status: 'done',
        prUrl: 'https://example.com/pr/1',
        finishedAt: nowIso(),
      });

      const board = await (await fetch(`${base}/api/projects/${project.id}/board`)).json();
      const entry = board.leads[0];
      const [backendRow, frontendRow] = entry.repos;
      assert.equal(backendRow.state, 'done');
      assert.equal(backendRow.pr_url, 'https://example.com/pr/1');
      assert.equal(frontendRow.state, 'queued');
      assert.deepEqual(frontendRow.waiting_on, []);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('board.leads is empty repos for a lead whose scope stage has not decided yet', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const task = makeTask(project.id);
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const lead = makeRun(task.id, project.id, null, { scope: 'project', status: 'running' });
      const board = await (await fetch(`${base}/api/projects/${project.id}/board`)).json();
      assert.equal(board.leads.length, 1);
      assert.equal(board.leads[0].run_id, lead.id);
      assert.deepEqual(board.leads[0].repos, []);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('board.leads is empty for a project with only single-repository runs', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id);
  const task = makeTask(project.id);
  try {
    await withApp(owner.id, tasksRouter, async base => {
      makeRun(task.id, project.id, repo.id, { status: 'running' });
      const board = await (await fetch(`${base}/api/projects/${project.id}/board`)).json();
      assert.deepEqual(board.leads, []);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- POST /tasks/improve, DELETE /task-drafts/:id ----------
// The detached-agent behavior itself (prompt building, marker parsing, fallbacks,
// cancellation) is covered in depth by services/improve.test.ts; these only check that
// the route answers before the agent finishes and that draft access is project-scoped.

test('starting a draft answers 202 before the agent finishes, and the board carries it', async () => {
  const owner = makeOwner();
  const project = makeDraftableProject(owner.id);
  const hold = deferred();
  try {
    runClaude.mockReturnValueOnce({
      promise: hold.promise.then(() => ({ ok: true, resultText: '' })),
      cancel: vi.fn(),
    });
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/projects/${project.id}/tasks/improve`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ title: 'login broken' }),
      });
      assert.equal(res.status, 202);
      const started = await res.json();
      assert.equal(started.status, 'running');

      // Nothing about this request is still open, so the board is where a client
      // that reloaded or never sent the request finds the same row.
      const board = await (await fetch(`${base}/api/projects/${project.id}/board`)).json();
      assert.equal(board.drafts.length, 1);
      assert.equal(board.drafts[0].id, started.id);
      assert.equal(board.drafts[0].status, 'running');
    });
  } finally {
    hold.release();
    cleanupProject(project.id);
  }
});

test('deleting a draft outside your project is refused, not just hidden', async () => {
  const owner = makeOwner();
  const project = makeDraftableProject(owner.id);
  const outsider = makeUser();
  const hold = deferred();
  try {
    runClaude.mockReturnValueOnce({
      promise: hold.promise.then(() => ({ ok: true, resultText: '' })),
      cancel: vi.fn(),
    });
    await withApp(owner.id, tasksRouter, async base => {
      const started = await (
        await fetch(`${base}/api/projects/${project.id}/tasks/improve`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'login broken' }),
        })
      ).json();

      await withApp(outsider.id, tasksRouter, async outsiderBase => {
        const res = await fetch(`${outsiderBase}/api/task-drafts/${started.id}`, { method: 'DELETE' });
        assert.equal(res.status, 404);
      });

      const res = await fetch(`${base}/api/task-drafts/${started.id}`, { method: 'DELETE' });
      assert.equal(res.status, 200);
      const board = await (await fetch(`${base}/api/projects/${project.id}/board`)).json();
      assert.equal(board.drafts.length, 0);
    });
  } finally {
    hold.release();
    cleanupProject(project.id);
  }
});

// ---------- GET /tasks/:id run numbering ----------
// Bug #15: the UI labels a run "Run #N" using the run's raw `id`, which is a single
// AUTOINCREMENT sequence shared by every task in the database (see runs table in db.ts).
// Once two task cards interleave runs, each card's displayed numbers skip around
// (e.g. one card shows #3/#4, another's very first run shows #10) instead of starting
// at 1 and counting up per card. This test drives two tasks through interleaved runs
// via the real GET /tasks/:id endpoint and expects each task's runs to carry a
// per-task sequence number that counts 1, 2, 3... regardless of global id gaps.

test('runs are numbered sequentially per task, not by the shared global run id', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id);
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const cardA = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Card A' }),
        })
      ).json();
      const cardB = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Card B' }),
        })
      ).json();

      // Interleave runs across the two cards, the way concurrent task activity does.
      makeRun(cardA.id, project.id, repo.id, { finishedAt: nowIso() }); // Card A run 1
      makeRun(cardB.id, project.id, repo.id, { finishedAt: nowIso() }); // Card B run 1
      makeRun(cardA.id, project.id, repo.id, { finishedAt: nowIso() }); // Card A run 2
      makeRun(cardB.id, project.id, repo.id, { finishedAt: nowIso() }); // Card B run 2
      makeRun(cardB.id, project.id, repo.id, { finishedAt: nowIso() }); // Card B run 3
      makeRun(cardA.id, project.id, repo.id, { finishedAt: nowIso() }); // Card A run 3

      const detailA = await (await fetch(`${base}/api/tasks/${cardA.id}`)).json();
      const detailB = await (await fetch(`${base}/api/tasks/${cardB.id}`)).json();

      assert.deepEqual(
        detailA.runs.map((r: any) => r.run_number),
        [1, 2, 3],
      );
      assert.deepEqual(
        detailB.runs.map((r: any) => r.run_number),
        [1, 2, 3],
      );
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('tasks are numbered sequentially per project, not by the shared global task id', async () => {
  const owner = makeOwner();
  const projectA = makeProject({ owner: owner.id });
  const projectB = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const post = (projectId: number, title: string) =>
        fetch(`${base}/api/projects/${projectId}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title }),
        }).then(r => r.json());

      // Interleave task creation across the two projects, the way concurrent activity does.
      await post(projectA.id, 'A1'); // Project A task 1
      await post(projectB.id, 'B1'); // Project B task 1
      await post(projectA.id, 'A2'); // Project A task 2
      await post(projectB.id, 'B2'); // Project B task 2
      await post(projectB.id, 'B3'); // Project B task 3
      await post(projectA.id, 'A3'); // Project A task 3

      const boardA = await (await fetch(`${base}/api/projects/${projectA.id}/board`)).json();
      const boardB = await (await fetch(`${base}/api/projects/${projectB.id}/board`)).json();

      assert.deepEqual(
        boardA.tasks.map((t: any) => t.task_number),
        [1, 2, 3],
      );
      assert.deepEqual(
        boardB.tasks.map((t: any) => t.task_number),
        [1, 2, 3],
      );
    });
  } finally {
    cleanupProject(projectA.id);
    cleanupProject(projectB.id);
  }
});

// ---------- GET /tasks/:id/composer, POST /tasks/:id/say, and TaskDetail.messages ----------
// taskChat is the one place the box's routing lives (docs/task-page-plan.md); these
// routes are thin - the real branching is covered in services/taskChat.test.ts. Here
// we only need to prove the HTTP layer wires through to it, with auth enforced the
// same way every other task route enforces it.

test('GET /tasks/:id/composer reflects an open question on the active run', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id);
  try {
    const taskId = makeTask(project.id, { status: 'running' }).id;
    const runId = makeRun(taskId, project.id, repo.id, { status: 'waiting' }).id;
    const q = makeQuestion(taskId, runId, { answer: null });
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${taskId}/composer`);
      assert.equal(res.status, 200);
      const state = await res.json();
      assert.equal(state.action, 'answer');
      assert.equal(state.question_id, q.id);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('GET /tasks/:id/composer is refused to someone outside the project', async () => {
  const owner = makeOwner();
  const outsider = makeUser();
  const project = makeProject({ owner: owner.id });
  try {
    const taskId = makeTask(project.id, { status: 'backlog' }).id;
    await withApp(outsider.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${taskId}/composer`);
      assert.equal(res.status, 404);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('POST /tasks/:id/say on a task with no run files a plain update, through the composer path', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    const taskId = makeTask(project.id, { status: 'backlog' }).id;
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${taskId}/say`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: 'also cover the empty state' }),
      });
      assert.equal(res.status, 200);
      const result = await res.json();
      assert.equal(result.action, 'spec');
      assert.equal(result.ack, 'Added to the task.');
      assert.equal(typeof result.update_id, 'number');

      const detail = await (await fetch(`${base}/api/tasks/${taskId}`)).json();
      assert.deepEqual(
        detail.updates.map((u: any) => u.body),
        ['also cover the empty state'],
      );
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('POST /tasks/:id/say rejects a blank message with the same wording taskChat uses', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    const taskId = makeTask(project.id, { status: 'backlog' }).id;
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${taskId}/say`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: '   ' }),
      });
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.match(body.error, /say something first/);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('GET /tasks/:id carries every message sent to any of its runs, oldest first, each with its run_id', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id);
  try {
    const taskId = makeTask(project.id, { status: 'running' }).id;
    const run1 = makeRun(taskId, project.id, repo.id, { status: 'done', finishedAt: nowIso() }).id;
    const run2 = makeRun(taskId, project.id, repo.id, { status: 'running' }).id;
    insert('run_messages', {
      run_id: run1,
      task_id: taskId,
      stage_index: 0,
      stage_id: 'implement',
      role: 'implementer',
      body: 'from the first run',
      mode: 'now',
      status: 'delivered',
      created_by: owner.id,
      created_at: nowIso(),
      sent_at: nowIso(),
      delivered_at: nowIso(),
    });
    insert('run_messages', {
      run_id: run2,
      task_id: taskId,
      stage_index: 0,
      stage_id: 'implement',
      role: 'implementer',
      body: 'from the second run',
      mode: 'now',
      status: 'sent',
      created_by: owner.id,
      created_at: nowIso(),
      sent_at: nowIso(),
    });
    await withApp(owner.id, tasksRouter, async base => {
      const detail = await (await fetch(`${base}/api/tasks/${taskId}`)).json();
      assert.deepEqual(
        detail.messages.map((m: any) => [m.run_id, m.body]),
        [
          [run1, 'from the first run'],
          [run2, 'from the second run'],
        ],
      );
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- DELETE /tasks/:id/comments/:commentId ----------
// Comments are hard-deleted (a flat list has no thread structure to preserve), so the
// rule about who may do it is the whole feature: the author, or a project admin.

test('an author deletes their own comment and it leaves the task detail', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const author = makeUser({ name: 'Grace' });
  joinProject(project.id, author.id);
  try {
    const taskId = makeTask(project.id, { title: 'Card', status: 'backlog', position: 1000, createdBy: owner.id }).id;
    const commentId = makeComment(taskId, { userId: author.id, body: 'mine to delete' }).id;
    await withApp(author.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${taskId}/comments/${commentId}`, { method: 'DELETE' });
      assert.equal(res.status, 200);

      const detail = await (await fetch(`${base}/api/tasks/${taskId}`)).json();
      assert.deepEqual(detail.comments, []);
      // The comment is gone, but the record that it was removed is not.
      assert.deepEqual(
        detail.activity.map((a: any) => a.type),
        ['comment_deleted'],
      );
      assert.deepEqual(detail.activity[0].data, {});
    });
  } finally {
    cleanupProject(project.id);
  }
});

test("a project admin deletes someone else's comment, and the log names its author", async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const author = makeUser({ name: 'Grace' });
  joinProject(project.id, author.id);
  try {
    const taskId = makeTask(project.id, { title: 'Card', status: 'backlog', position: 1000, createdBy: owner.id }).id;
    const commentId = makeComment(taskId, { userId: author.id, body: 'off topic' }).id;
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${taskId}/comments/${commentId}`, { method: 'DELETE' });
      assert.equal(res.status, 200);

      const detail = await (await fetch(`${base}/api/tasks/${taskId}`)).json();
      assert.deepEqual(detail.comments, []);
      assert.deepEqual(detail.activity[0].data, { author: 'Grace' });
    });
  } finally {
    cleanupProject(project.id);
  }
});

test("a plain member cannot delete another member's comment", async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const author = makeUser({ name: 'Grace' });
  const bystander = makeUser({ name: 'Alan' });
  joinProject(project.id, author.id);
  joinProject(project.id, bystander.id);
  try {
    const taskId = makeTask(project.id, { title: 'Card', status: 'backlog', position: 1000, createdBy: owner.id }).id;
    const commentId = makeComment(taskId, { userId: author.id, body: 'not yours' }).id;
    await withApp(bystander.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${taskId}/comments/${commentId}`, { method: 'DELETE' });
      assert.equal(res.status, 403);
      assert.match((await res.json()).error, /only the author or a project admin/);

      const detail = await (await fetch(`${base}/api/tasks/${taskId}`)).json();
      assert.equal(detail.comments.length, 1);
      // ...and the UI is told not to offer the action in the first place.
      assert.equal(detail.comments[0].can_delete, false);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a member outside the project cannot even see the task the comment is on', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const outsider = makeUser();
  try {
    const taskId = makeTask(project.id, { title: 'Card', status: 'backlog', position: 1000, createdBy: owner.id }).id;
    const commentId = makeComment(taskId, { userId: owner.id }).id;
    await withApp(outsider.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${taskId}/comments/${commentId}`, { method: 'DELETE' });
      assert.equal(res.status, 404);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test("Friday's own comments cannot be deleted, not even by a project admin", async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    const taskId = makeTask(project.id, { title: 'Card', status: 'backlog', position: 1000, createdBy: owner.id }).id;
    const commentId = makeComment(taskId, { kind: 'friday', body: 'run finished' }).id;
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${taskId}/comments/${commentId}`, { method: 'DELETE' });
      assert.equal(res.status, 403);
      assert.match((await res.json()).error, /Friday's own comments/);

      const detail = await (await fetch(`${base}/api/tasks/${taskId}`)).json();
      assert.equal(detail.comments.length, 1);
      assert.equal(detail.comments[0].can_delete, false);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a comment id belonging to another task is not deletable through this task', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    const taskId = makeTask(project.id, { title: 'Card', status: 'backlog', position: 1000, createdBy: owner.id }).id;
    const otherTaskId = makeTask(project.id, {
      title: 'Card',
      status: 'backlog',
      position: 1000,
      createdBy: owner.id,
    }).id;
    const commentId = makeComment(otherTaskId, { userId: owner.id }).id;
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${taskId}/comments/${commentId}`, { method: 'DELETE' });
      assert.equal(res.status, 404);
      assert.match((await res.json()).error, /comment not found/);

      const detail = await (await fetch(`${base}/api/tasks/${otherTaskId}`)).json();
      assert.equal(detail.comments.length, 1);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- POST /tasks/:id/fold-updates ----------

function makeFoldableTask(ownerId: number): { project: { id: number; dir: string }; taskId: number } {
  const project = makeDraftableProject(ownerId);
  const taskId = makeTask(project.id, {
    title: 'Fix the login loop',
    description: 'the original spec',
    status: 'review',
    position: 1000,
    createdBy: ownerId,
  }).id;
  return { project, taskId };
}

function makeUpdate(taskId: number, body = 'also handle the empty state'): number {
  return insert('task_updates', {
    task_id: taskId,
    body,
    status: 'open',
    folded_into_version: null,
    created_by: null,
    created_at: nowIso(),
  });
}

const foldMarker = (description: string) => `FRIDAY_FOLDED_SPEC ${JSON.stringify({ description })}`;

test('proposing a fold returns a draft and writes nothing to the task or the update', async () => {
  const owner = makeOwner();
  const { project, taskId } = makeFoldableTask(owner.id);
  const updateId = makeUpdate(taskId);
  try {
    runClaude.mockReturnValueOnce({
      promise: Promise.resolve({
        ok: true,
        resultText: foldMarker('the original spec, now covering the empty state'),
      } as ClaudeResult),
      cancel: vi.fn(),
    });
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${taskId}/fold-updates`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ update_ids: [updateId] }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.current_description, 'the original spec');
      assert.equal(body.proposed_description, 'the original spec, now covering the empty state');
      // No version has ever been recorded for this task, so the truthful v1 (its
      // pre-change state) is backdated in ahead of the fold - see spec.record.
      assert.equal(body.next_version, 2);

      const task = await (await fetch(`${base}/api/tasks/${taskId}`)).json();
      assert.equal(task.task.description, 'the original spec');
      const openUpdates = await (await fetch(`${base}/api/tasks/${taskId}/updates`)).json();
      assert.equal(openUpdates.find((u: any) => u.id === updateId).status, 'open');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('saving a fold creates one new version with source fold and folds exactly the selected updates', async () => {
  const owner = makeOwner();
  const { project, taskId } = makeFoldableTask(owner.id);
  const foldedId = makeUpdate(taskId, 'fold me');
  const leftOpenId = makeUpdate(taskId, 'leave me open');
  const callsBefore = runClaude.mock.calls.length;
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${taskId}/fold-updates`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ update_ids: [foldedId], description: 'the reviewed, edited spec', save: true }),
      });
      assert.equal(res.status, 200);
      const body = await res.json();
      // Backdated v1 (the pre-change state) plus this fold makes v2 - see spec.record.
      assert.equal(body.version, 2);
      assert.equal(body.description, 'the reviewed, edited spec');

      const task = await (await fetch(`${base}/api/tasks/${taskId}`)).json();
      assert.equal(task.task.description, 'the reviewed, edited spec');

      const rows = await (await fetch(`${base}/api/tasks/${taskId}/updates`)).json();
      const folded = rows.find((u: any) => u.id === foldedId);
      const stillOpen = rows.find((u: any) => u.id === leftOpenId);
      assert.equal(folded.status, 'folded');
      assert.equal(folded.folded_into_version, 2);
      assert.equal(stillOpen.status, 'open');
    });
    // The agent is never invoked on a save - the human's edited text is authoritative.
    assert.equal(runClaude.mock.calls.length, callsBefore);
  } finally {
    cleanupProject(project.id);
  }
});

test('folding while a run is active does not touch the run', async () => {
  const owner = makeOwner();
  const { project, taskId } = makeFoldableTask(owner.id);
  const updateId = makeUpdate(taskId);
  const wf = makeWorkflow(project.id);
  const repo = makeRepo(project.id);
  const runId = makeRun(taskId, project.id, repo.id, { workflowId: wf.id, status: 'running', startedBy: owner.id }).id;
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${taskId}/fold-updates`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ update_ids: [updateId], description: 'folded while running', save: true }),
      });
      assert.equal(res.status, 200);
    });
    const run = one<any>('SELECT status, stages FROM runs WHERE id = ?', runId)!;
    assert.equal(run.status, 'running');
    assert.equal(run.stages, '[]');
  } finally {
    cleanupProject(project.id);
  }
});

test('an update belonging to a different task cannot be folded through this one', async () => {
  const owner = makeOwner();
  const { project: projectA, taskId: taskA } = makeFoldableTask(owner.id);
  const { project: projectB, taskId: taskB } = makeFoldableTask(owner.id);
  const foreignUpdate = makeUpdate(taskB);
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${taskA}/fold-updates`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ update_ids: [foreignUpdate], description: 'x', save: true }),
      });
      assert.equal(res.status, 400);
    });
  } finally {
    cleanupProject(projectA.id);
    cleanupProject(projectB.id);
  }
});

test('fold-updates is refused to someone outside the project', async () => {
  const owner = makeOwner();
  const outsider = makeUser();
  const { project, taskId } = makeFoldableTask(owner.id);
  const updateId = makeUpdate(taskId);
  try {
    await withApp(outsider.id, tasksRouter, async base => {
      const res = await fetch(`${base}/api/tasks/${taskId}/fold-updates`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ update_ids: [updateId] }),
      });
      assert.equal(res.status, 404);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test("the board counts each task's open updates, for the Review row nudge", async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const taskId = makeTask(project.id, { title: 'Card', status: 'backlog', position: 1000, createdBy: owner.id }).id;
  run('UPDATE tasks SET status = ? WHERE id = ?', 'review', taskId);
  const openId = makeUpdate(taskId, 'still open');
  const foldedId = makeUpdate(taskId, 'already folded');
  run(`UPDATE task_updates SET status = 'folded', folded_into_version = 1 WHERE id = ?`, foldedId);
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const board = await (await fetch(`${base}/api/projects/${project.id}/board`)).json();
      assert.equal(board.openUpdateCounts[taskId], 1);
    });
    assert.ok(openId, 'the open update fixture was created');
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- spec history ----------

test('creating a task records v1, sourced create by default', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const created = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Do the thing', description: 'the spec' }),
        })
      ).json();
      assert.equal(created.spec_version, 1);

      const versions = await (await fetch(`${base}/api/tasks/${created.id}/spec-versions`)).json();
      assert.equal(versions.length, 1);
      assert.equal(versions[0].version, 1);
      assert.equal(versions[0].source, 'create');
      assert.equal(versions[0].description, 'the spec');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('creating a task from an accepted AI draft records v1 sourced improve', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const created = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Do the thing', description: 'AI-drafted spec', spec_source: 'improve' }),
        })
      ).json();
      const versions = await (await fetch(`${base}/api/tasks/${created.id}/spec-versions`)).json();
      assert.equal(versions.length, 1);
      assert.equal(versions[0].source, 'improve');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a PATCH that changes the description creates a version; one that changes nothing creates none', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const created = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Do the thing', description: 'the spec' }),
        })
      ).json();

      // Same text back: nothing changed, nothing new recorded.
      await fetch(`${base}/api/tasks/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ description: 'the spec' }),
      });
      let versions = await (await fetch(`${base}/api/tasks/${created.id}/spec-versions`)).json();
      assert.equal(versions.length, 1);

      // Genuinely different text: a new version, sourced edit.
      const patched = await (
        await fetch(`${base}/api/tasks/${created.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ description: 'the revised spec' }),
        })
      ).json();
      assert.equal(patched.spec_version, 2);
      versions = await (await fetch(`${base}/api/tasks/${created.id}/spec-versions`)).json();
      assert.equal(versions.length, 2);
      assert.equal(versions[0].version, 2, 'newest first');
      assert.equal(versions[0].source, 'edit');
      assert.equal(versions[0].description, 'the revised spec');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a PATCH that only moves a task creates no version', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const created = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Do the thing', description: 'the spec' }),
        })
      ).json();
      await fetch(`${base}/api/tasks/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ position: 5000 }),
      });
      const versions = await (await fetch(`${base}/api/tasks/${created.id}/spec-versions`)).json();
      assert.equal(versions.length, 1, 'position moved, but the spec did not - still just the creation version');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a task with no history yet gains a truthful v1 on its first PATCH, plus a v2', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    // Bypasses recordCreated on purpose, to stand in for a task from before this
    // feature shipped: no task_spec_versions rows exist for it at all.
    const taskId = makeTask(project.id, { title: 'Card', status: 'backlog', position: 1000, createdBy: owner.id }).id;
    run('UPDATE tasks SET description = ? WHERE id = ?', 'the pre-existing spec', taskId);
    const task = one<any>('SELECT created_at FROM tasks WHERE id = ?', taskId)!;

    await withApp(owner.id, tasksRouter, async base => {
      const noneYet = await (await fetch(`${base}/api/tasks/${taskId}`)).json();
      assert.equal(noneYet.task.spec_version, 0, 'never touched by spec.record - no chip');

      await fetch(`${base}/api/tasks/${taskId}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ description: 'the pre-existing spec, revised' }),
      });
      const versions = (await (await fetch(`${base}/api/tasks/${taskId}/spec-versions`)).json()).reverse(); // oldest first
      assert.equal(versions.length, 2);
      assert.equal(versions[0].version, 1);
      assert.equal(versions[0].source, 'create');
      assert.equal(versions[0].description, 'the pre-existing spec');
      assert.equal(versions[0].created_at, task.created_at);
      assert.equal(versions[1].version, 2);
      assert.equal(versions[1].source, 'edit');
      assert.equal(versions[1].description, 'the pre-existing spec, revised');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('restore appends a new version and does not delete or renumber anything', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const created = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Do the thing', description: 'v1 spec' }),
        })
      ).json();
      await fetch(`${base}/api/tasks/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ description: 'v2 spec' }),
      });

      const restored = await (
        await fetch(`${base}/api/tasks/${created.id}/spec-versions/1/restore`, { method: 'POST' })
      ).json();
      assert.equal(restored.spec_version, 3);
      assert.equal(restored.description, 'v1 spec');

      const versions = await (await fetch(`${base}/api/tasks/${created.id}/spec-versions`)).json();
      assert.equal(versions.length, 3, 'nothing was deleted or renumbered');
      assert.equal(versions[0].version, 3);
      assert.equal(versions[0].source, 'restore');
      assert.match(versions[0].reason, /Restored from version 1/);
      assert.equal(versions[2].version, 1, 'the original v1 row is untouched');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('editing the spec bumps spec_version; saving the same text again does not', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    const taskId = makeTask(project.id, { title: 'Card', status: 'backlog', position: 1000, createdBy: owner.id }).id;
    await withApp(owner.id, tasksRouter, async base => {
      const patched = await (
        await fetch(`${base}/api/tasks/${taskId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ description: 'v2 of the spec' }),
        })
      ).json();
      assert.equal(patched.spec_version, 2);

      // Saving unchanged text is a no-op save, not a real edit.
      const resaved = await (
        await fetch(`${base}/api/tasks/${taskId}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ description: 'v2 of the spec' }),
        })
      ).json();
      assert.equal(resaved.spec_version, 2);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// ---------- task_updates: changes asked for after the spec was written ----------

test('a manual update is created directly on the ticket, listed, folded, and deleted', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const task = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Do the thing', description: 'the spec' }),
        })
      ).json();
      const taskId = task.id;
      const created = await (
        await fetch(`${base}/api/tasks/${taskId}/updates`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ body: 'also handle the offline case' }),
        })
      ).json();
      assert.equal(created.source, 'manual');
      assert.equal(created.status, 'open');
      assert.equal(created.created_by, owner.id);

      const detail = await (await fetch(`${base}/api/tasks/${taskId}`)).json();
      assert.equal(detail.updates.length, 1);
      assert.equal(detail.updates[0].body, 'also handle the offline case');

      const folded = await (
        await fetch(`${base}/api/tasks/${taskId}/updates/${created.id}/fold`, { method: 'POST' })
      ).json();
      assert.equal(folded.status, 'folded');
      assert.equal(folded.folded_into_version, 1);
      assert.ok(folded.folded_at);

      const del = await fetch(`${base}/api/tasks/${taskId}/updates/${created.id}`, { method: 'DELETE' });
      assert.equal(del.status, 200);
      const after = await (await fetch(`${base}/api/tasks/${taskId}`)).json();
      assert.equal(after.updates.length, 0);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a comment records a run_message update only when also_update is set and a run is active', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  const repo = makeRepo(project.id);
  try {
    const taskId = makeTask(project.id, { title: 'Card', status: 'backlog', position: 1000, createdBy: owner.id }).id;
    const runId = makeRun(taskId, project.id, repo.id, { status: 'running' }).id;
    await withApp(owner.id, tasksRouter, async base => {
      // Without the checkbox, a comment never becomes an update.
      await fetch(`${base}/api/tasks/${taskId}/comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body: 'just talking' }),
      });
      let detail = await (await fetch(`${base}/api/tasks/${taskId}`)).json();
      assert.equal(detail.updates.length, 0);

      // With it, and a run in progress, it does - tied to that run.
      await fetch(`${base}/api/tasks/${taskId}/comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body: 'also handle the offline case', also_update: true }),
      });
      detail = await (await fetch(`${base}/api/tasks/${taskId}`)).json();
      assert.equal(detail.updates.length, 1);
      assert.equal(detail.updates[0].source, 'run_message');
      assert.equal(detail.updates[0].run_id, runId);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('also_update is ignored when there is no run to attach it to', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    const taskId = makeTask(project.id, { title: 'Card', status: 'backlog', position: 1000, createdBy: owner.id }).id;
    await withApp(owner.id, tasksRouter, async base => {
      await fetch(`${base}/api/tasks/${taskId}/comments`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ body: 'no run to reach', also_update: true }),
      });
      const detail = await (await fetch(`${base}/api/tasks/${taskId}`)).json();
      assert.equal(detail.updates.length, 0);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('the chip is absent on a never-edited task and present once there is more than one version', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const created = await (
        await fetch(`${base}/api/projects/${project.id}/tasks`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ title: 'Do the thing', description: 'the spec' }),
        })
      ).json();
      let detail = await (await fetch(`${base}/api/tasks/${created.id}`)).json();
      assert.equal(detail.task.spec_version, 1, 'created but never edited - v1 exists, chip stays hidden client-side');

      await fetch(`${base}/api/tasks/${created.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ description: 'the revised spec' }),
      });
      detail = await (await fetch(`${base}/api/tasks/${created.id}`)).json();
      assert.equal(detail.task.spec_version, 2);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// docs/video-plan.md, step 11: the detail says what the task's workflow works
// on, so the page can name its tabs and hide the repository fields for video.
test('the task detail carries the target of its workflow, code unless the definition says video', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    const video = makeWorkflow(project.id, {
      name: 'Video',
      definition: { ...defaultWorkflowDef('Video'), target: 'video' },
    });
    const code = makeWorkflow(project.id, { name: 'Feature' });
    const videoTask = makeTask(project.id, { workflowId: video.id });
    const codeTask = makeTask(project.id, { workflowId: code.id });
    const dynamicTask = makeTask(project.id, { workflowId: null });
    await withApp(owner.id, tasksRouter, async base => {
      const target = async (id: number) =>
        ((await (await fetch(`${base}/api/tasks/${id}`)).json()) as { target: string }).target;
      assert.deepEqual(
        [await target(videoTask.id), await target(codeTask.id), await target(dynamicTask.id)],
        ['video', 'code', 'code'],
      );
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a task PATCH sets Autopilot on, off, or back to following, and rejects a junk value', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id, autopilot: true });
  const task = makeTask(project.id, { title: 'Follow, then decide' });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const patch = (body: unknown) =>
        fetch(`${base}/api/tasks/${task.id}`, {
          method: 'PATCH',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      const read = async () => {
        const t = (await (await fetch(`${base}/api/tasks/${task.id}`)).json()).task;
        return [t.autopilot, t.driving, t.driving_by];
      };
      const seen: unknown[] = [await read()];
      await patch({ autopilot: false });
      seen.push(await read());
      await patch({ autopilot: true });
      seen.push(await read());
      await patch({ autopilot: null });
      seen.push(await read());
      const junk = await patch({ autopilot: 'sometimes' });
      assert.deepEqual(seen, [
        [null, true, 'project'],
        [false, false, null],
        [true, true, 'task'],
        [null, true, 'project'],
      ]);
      assert.equal(junk.status, 400);
    });
  } finally {
    cleanupProject(project.id);
  }
});
