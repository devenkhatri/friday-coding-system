import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import { insert, one, run as dbRun } from '../db.js';
import {
  makeProject,
  makeRepo,
  makeRun,
  makeTask,
  makeWorkflow,
  defaultWorkflowDef,
  mockClaude,
} from '../test/fixtures.js';

// Same mock as scheduler.test.ts: a started run must never reach a real agent.
const runClaude = mockClaude();
vi.mock('./claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

const scheduler = await import('./scheduler.js');
const { autoStartHolds } = await import('./autopilotBreaker.js');

function runCount(taskId: number): number {
  return one<{ c: number }>('SELECT COUNT(*) c FROM runs WHERE task_id = ?', taskId)!.c;
}

// A feature with one Ready child and a run that spent `turns` on a finished sibling.
function feature(opts: { autopilot: boolean; maxTurns: number; spent: number }) {
  const p = makeProject({ autopilot: opts.autopilot, autopilotMaxTurns: opts.maxTurns, maxConcurrent: 2 });
  const repo = makeRepo(p.id);
  const wf = makeWorkflow(p.id, { name: 'Feature', definition: defaultWorkflowDef('Feature') });
  const umbrella = makeTask(p.id, { status: 'in_progress' }).id;
  const spentChild = makeTask(p.id, { parentId: umbrella, status: 'done' }).id;
  makeRun(spentChild, p.id, repo.id, { turns: opts.spent, status: 'done' });
  const ready = makeTask(p.id, { parentId: umbrella, workflowId: wf.id, position: 1000 });
  insert('task_repos', { task_id: ready.id, repo_id: repo.id });
  return { project: p.id, ready: ready.id };
}

test('a Ready child of a feature past its turn cap is not started by the scheduler while Autopilot drives it', () => {
  runClaude.mockReturnValue({ promise: new Promise(() => {}), cancel: vi.fn() });
  const f = feature({ autopilot: true, maxTurns: 50, spent: 50 });
  scheduler.kick(f.project);
  assert.equal(runCount(f.ready), 0, 'the spend must not go on');
  const held = autoStartHolds([
    {
      id: f.ready,
      status: 'ready',
      parent_id: one<{ parent_id: number }>('SELECT parent_id FROM tasks WHERE id = ?', f.ready)!.parent_id,
    },
  ]);
  assert.match(held[String(f.ready)] ?? '', /used 50 of its 50 agent turns/, 'the board is told why it waits');
});

test('a child below its cap, or a feature Autopilot does not drive, still starts', () => {
  runClaude.mockReturnValue({ promise: new Promise(() => {}), cancel: vi.fn() });
  const below = feature({ autopilot: true, maxTurns: 50, spent: 10 });
  scheduler.kick(below.project);
  assert.equal(runCount(below.ready), 1);

  const notDriven = feature({ autopilot: false, maxTurns: 50, spent: 50 });
  dbRun('UPDATE projects SET auto_run = 1 WHERE id = ?', notDriven.project);
  scheduler.kick(notDriven.project);
  assert.equal(runCount(notDriven.ready), 1, 'the cap only holds what Autopilot drives');
  assert.deepEqual(
    autoStartHolds([{ id: notDriven.ready, status: 'ready', parent_id: 1 }]),
    {},
    'no hold is shown for a task Autopilot does not drive',
  );
});
