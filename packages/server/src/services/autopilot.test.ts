import { test, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, run as dbRun } from '../db.js';
import type { TaskRow } from '../db/rows.js';
import { drivingOf, isDriving, resolveDriving, toAutopilotMode, type AutopilotMode } from './autopilot.js';
import { makeProject, makeTask, makeVideoTask } from '../test/fixtures.js';

// docs/autopilot-plan.md, Chunk B, decision 1: the task's own explicit setting
// beats its feature's, which beats the project's; a project paused by the
// breaker drives nothing.

beforeEach(() => {
  for (const t of ['tasks', 'projects']) dbRun(`DELETE FROM ${t}`);
});

const N = null;
const table: [string, AutopilotMode | null, AutopilotMode | null, boolean, string | null, boolean, string | null][] = [
  // name, task, umbrella, project, paused, driving, by
  ['nothing set', N, N, false, N, false, N],
  ['project on, nothing else', N, N, true, N, true, 'project'],
  ['umbrella on beats project off', N, 'on', false, N, true, 'feature'],
  ['umbrella off beats project on', N, 'off', true, N, false, N],
  ['task on beats umbrella off', 'on', 'off', false, N, true, 'task'],
  ['task off beats umbrella on', 'off', 'on', true, N, false, N],
  ['task off beats project on', 'off', N, true, N, false, N],
  ['task on beats project off', 'on', N, false, N, true, 'task'],
  ['task on, umbrella on, project on: most specific reported', 'on', 'on', true, N, true, 'task'],
  ['a pause beats everything, an explicit task on included', 'on', 'on', true, 'three parks', false, N],
];

for (const [name, taskMode, umbrellaMode, projectOn, pausedReason, driving, by] of table) {
  test(`resolveDriving: ${name}`, () => {
    assert.deepEqual(resolveDriving({ taskMode, umbrellaMode, projectOn, pausedReason }), { driving, by });
  });
}

test('a stored value that is neither on nor off follows', () => {
  assert.deepEqual(
    [toAutopilotMode('on'), toAutopilotMode('off'), toAutopilotMode('1'), toAutopilotMode(null)],
    ['on', 'off', null, null],
  );
});

test('isDriving reads the task, its umbrella parent and its project from the database', () => {
  const project = makeProject({ autopilot: false });
  const feature = makeTask(project.id, { autopilot: true, status: 'backlog' });
  const child = makeTask(project.id, { parentId: feature.id });
  const optsOut = makeTask(project.id, { parentId: feature.id, autopilot: false });
  const loose = makeTask(project.id);

  const read = () => [feature.id, child.id, optsOut.id, loose.id].map(id => isDriving(id));
  assert.deepEqual(read(), [true, true, false, false]);

  dbRun('UPDATE projects SET autopilot = 1 WHERE id = ?', project.id);
  assert.deepEqual(read(), [true, true, false, true], 'the project drives the loose task, not the opt-out');

  dbRun('UPDATE projects SET autopilot_paused_reason = ? WHERE id = ?', 'paused', project.id);
  assert.deepEqual(read(), [false, false, false, false]);
  const row = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', child.id)!;
  assert.deepEqual(drivingOf(row), { driving: false, by: null });
  assert.equal(isDriving(999_999), false, 'a task that does not exist is not driven');
});

test('a video task is never driven, whatever its task, feature or project setting says', () => {
  const project = makeProject({ autopilot: true });
  const onProject = makeVideoTask(project.id);
  const onTask = makeVideoTask(project.id, { autopilot: true });
  const code = makeTask(project.id);
  assert.deepEqual(
    [onProject.id, onTask.id, code.id].map(id => isDriving(id)),
    [false, false, true],
  );
  const row = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', onTask.id)!;
  assert.deepEqual(drivingOf(row), { driving: false, by: null });
});
