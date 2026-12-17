import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { one, run } from '../db.js';
import { tasksRouter } from './tasks.js';
import { cleanupProject, makeOwner, makeProject, mockClaude, withApp } from '../test/fixtures.js';

// docs/autopilot-plan.md, Chunk G1: "Confirm and develop" on the breakdown review
// dialog is the batch route with `develop`: the same creation path as "Create and
// start", plus the umbrella's Autopilot flag switched on before the children start.
const runClaude = mockClaude();
vi.mock('../services/claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

const json = (body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

test('develop lands the umbrella with Autopilot on, readies every child, and turns auto-run on', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    run('UPDATE projects SET auto_run = 0 WHERE id = ?', project.id);
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(
        `${base}/api/projects/${project.id}/tasks/batch`,
        json({
          develop: true,
          umbrella: { title: 'Queue feature', description: '' },
          tasks: [
            { title: 'Add the queue table', depends_on: [] },
            { title: 'Drain it', depends_on: [0] },
          ],
        }),
      );
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.deepEqual(
        { ...one<any>('SELECT autopilot_mode, parent_id FROM tasks WHERE id = ?', body.umbrella_id) },
        { autopilot_mode: 'on', parent_id: null },
        'the flag is on the umbrella, so its children follow it',
      );
      for (const t of body.tasks) {
        const row = one<any>('SELECT status, autopilot_mode, parent_id FROM tasks WHERE id = ?', t.id);
        assert.equal(row.status, 'ready');
        assert.equal(row.parent_id, body.umbrella_id);
        assert.equal(row.autopilot_mode, null, 'a child carries no flag of its own; it follows the umbrella');
      }
      assert.equal(one<any>('SELECT COUNT(*) AS n FROM task_deps').n >= 1, true);
      assert.equal(one<any>('SELECT auto_run FROM projects WHERE id = ?', project.id).auto_run, 1);
      const activity = one<any>(
        `SELECT COUNT(*) AS n FROM task_activity WHERE task_id = ? AND type = 'autopilot_changed'`,
        body.umbrella_id,
      );
      assert.equal(activity.n, 1, 'arming the feature is on the umbrella timeline');
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('develop without an umbrella is refused and creates nothing', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(
        `${base}/api/projects/${project.id}/tasks/batch`,
        json({ develop: true, tasks: [{ title: 'Add the queue table' }] }),
      );
      assert.equal(res.status, 400);
      assert.match((await res.json()).error, /umbrella/);
      assert.equal(one<any>('SELECT COUNT(*) AS n FROM tasks WHERE project_id = ?', project.id).n, 0);
    });
  } finally {
    cleanupProject(project.id);
  }
});

test('a plain Create leaves Autopilot off on the umbrella', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const res = await fetch(
        `${base}/api/projects/${project.id}/tasks/batch`,
        json({ umbrella: { title: 'Queue feature', description: '' }, tasks: [{ title: 'Add the queue table' }] }),
      );
      const body = await res.json();
      assert.equal(one<any>('SELECT autopilot_mode FROM tasks WHERE id = ?', body.umbrella_id).autopilot_mode, null);
    });
  } finally {
    cleanupProject(project.id);
  }
});

// docs/autopilot-plan.md, Chunk G5: approving the last child through the ordinary
// Approve action ships the feature - the summary lands on the umbrella, once.
test('approving the last child of a feature posts the shipped summary on the umbrella once', async () => {
  const owner = makeOwner();
  const project = makeProject({ owner: owner.id });
  try {
    await withApp(owner.id, tasksRouter, async base => {
      const created = await (
        await fetch(
          `${base}/api/projects/${project.id}/tasks/batch`,
          json({ umbrella: { title: 'Queue feature', description: '' }, tasks: [{ title: 'One' }, { title: 'Two' }] }),
        )
      ).json();
      for (const t of created.tasks) run(`UPDATE tasks SET status = 'review' WHERE id = ?`, t.id);
      const approve = (id: number) => fetch(`${base}/api/tasks/${id}/finish`, json({ action: 'approve' }));
      await approve(created.tasks[0].id);
      const shipped = () =>
        one<any>(
          `SELECT COUNT(*) AS n FROM comments WHERE task_id = ? AND body LIKE 'This feature shipped:%'`,
          created.umbrella_id,
        ).n;
      assert.equal(shipped(), 0, 'one child is still open');
      await approve(created.tasks[1].id);
      assert.equal(shipped(), 1);
      await approve(created.tasks[1].id);
      assert.equal(shipped(), 1, 'approving again announces nothing new');
    });
  } finally {
    cleanupProject(project.id);
  }
});
