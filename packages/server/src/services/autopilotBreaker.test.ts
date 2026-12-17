import { test, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, many, run as dbRun } from '../db.js';
import type { ProjectRow } from '../db/rows.js';
import { budgetHit, featureSpend, noteMergeFailed, noteOutcome, STREAK_LIMIT } from './autopilotBreaker.js';
import { isDriving } from './autopilot.js';
import { counterDecides } from './runner/autopilot.js';
import { markRunFailed } from './runner/lifecycle.js';
import { chargeTurns } from './usage.js';
import { makeProject, makeRepo, makeRun, makeTask, makeVideoTask } from '../test/fixtures.js';

// docs/autopilot-plan.md, Chunk D: the circuit breaker (three distinct tasks in
// a row that failed or parked, or one unresolvable merge, pause Autopilot on the
// project) and the per-feature turn and hour caps.

beforeEach(() => {
  for (const t of ['decisions', 'questions', 'runs', 'task_activity', 'tasks', 'repos', 'projects'])
    dbRun(`DELETE FROM ${t}`);
});

const project = (id: number) => one<ProjectRow>('SELECT * FROM projects WHERE id = ?', id)!;
const streakOf = (id: number): number[] => JSON.parse(project(id).autopilot_streak) as number[];

test('three distinct tasks that fail or park in a row pause the project with the reason', () => {
  const p = makeProject({ autopilot: true });
  const [a, b, c] = [1, 2, 3].map(() => makeTask(p.id).id);

  noteOutcome(a, 'parked');
  noteOutcome(b, 'failed');
  assert.equal(project(p.id).autopilot_paused_reason, null, 'two are not enough');
  assert.deepEqual(streakOf(p.id), [a, b]);

  noteOutcome(c, 'parked');
  const reason = project(p.id).autopilot_paused_reason!;
  assert.equal(STREAK_LIMIT, 3);
  assert.match(reason, new RegExp(`3 tasks in a row.*#${a}, #${b}, #${c}`));
  assert.deepEqual(streakOf(p.id), [], 'the streak starts over for whoever resumes');
  assert.equal(isDriving(a), false, 'a paused project drives nothing');
  const trail = many<{ type: string }>('SELECT type FROM task_activity WHERE task_id = ?', c).map(r => r.type);
  assert.ok(trail.includes('autopilot_paused'));
});

test('a success resets the streak, so two failures either side of it never trip', () => {
  const p = makeProject({ autopilot: true });
  const ids = [1, 2, 3, 4].map(() => makeTask(p.id).id);
  noteOutcome(ids[0], 'failed');
  noteOutcome(ids[1], 'parked');
  noteOutcome(ids[2], 'success');
  assert.deepEqual(streakOf(p.id), []);
  noteOutcome(ids[3], 'failed');
  assert.equal(project(p.id).autopilot_paused_reason, null);
  assert.deepEqual(streakOf(p.id), [ids[3]]);
});

test('one task failing or parking again and again is one strike, not three', () => {
  const p = makeProject({ autopilot: true });
  const t = makeTask(p.id).id;
  for (let i = 0; i < 5; i++) noteOutcome(t, i % 2 ? 'failed' : 'parked');
  assert.equal(project(p.id).autopilot_paused_reason, null);
  assert.deepEqual(streakOf(p.id), [t]);
});

test('a project Autopilot is not driving counts nothing, and a task driven on its own does', () => {
  const off = makeProject({ autopilot: false });
  for (let i = 0; i < 4; i++) noteOutcome(makeTask(off.id).id, 'failed');
  assert.deepEqual(streakOf(off.id), []);
  assert.equal(project(off.id).autopilot_paused_reason, null);

  const driven = makeTask(off.id, { autopilot: true }).id;
  noteOutcome(driven, 'failed');
  assert.deepEqual(streakOf(off.id), [driven]);
});

test('a failed run counts as a failed task, but an evidence recording that failed does not', () => {
  const p = makeProject({ autopilot: true });
  const repo = makeRepo(p.id);
  const tasks = [1, 2, 3].map(() => makeTask(p.id, { status: 'running' }).id);
  const runs = tasks.map(t => makeRun(t, p.id, repo.id, { status: 'running' }).id);

  markRunFailed(runs[0], 'boom');
  markRunFailed(runs[1], 'boom');
  assert.equal(project(p.id).autopilot_paused_reason, null);
  dbRun(`UPDATE runs SET resume_status = 'done' WHERE id = ?`, runs[2]);
  markRunFailed(runs[2], 'evidence failed');
  assert.deepEqual(streakOf(p.id), [tasks[0], tasks[1]], 'the evidence run is no strike');

  const last = makeTask(p.id, { status: 'running' }).id;
  markRunFailed(makeRun(last, p.id, repo.id, { status: 'running' }).id, 'boom');
  assert.match(project(p.id).autopilot_paused_reason ?? '', /3 tasks in a row/);
});

test('one unresolvable merge pauses the project at once', () => {
  const p = makeProject({ autopilot: true });
  const t = makeTask(p.id, { status: 'review' }).id;
  noteMergeFailed(t, 'a second conflict');
  assert.match(
    project(p.id).autopilot_paused_reason ?? '',
    new RegExp(`merge could not be completed \\(task #${t}\\).*second conflict`),
  );

  const off = makeProject({ autopilot: false });
  noteMergeFailed(makeTask(off.id, { status: 'review' }).id, 'x');
  assert.equal(project(off.id).autopilot_paused_reason, null, 'auto-merge alone never pauses Autopilot');
});

test('a pause stops decisions: no task is driven, so the counter agent decides nothing', () => {
  const p = makeProject({ autopilot: true });
  const t = makeTask(p.id).id;
  assert.equal(counterDecides(t, { gate: 'human' }, 'gate'), true);
  noteMergeFailed(t, 'conflict');
  assert.equal(isDriving(t), false);
  assert.equal(counterDecides(t, { gate: 'human' }, 'gate'), false);
  assert.equal(counterDecides(t, { gate: 'human' }, 'agent'), false);
  // Turning Autopilot back on is the person's press: it clears the pause (the PATCH route
  // writes autopilot_paused_reason = null; see routes/projects.test.ts).
  dbRun('UPDATE projects SET autopilot_paused_reason = NULL WHERE id = ?', p.id);
  assert.equal(counterDecides(t, { gate: 'human' }, 'gate'), true);
});

test('a paused project ignores further outcomes until it is resumed', () => {
  const p = makeProject({ autopilot: true, autopilotPausedReason: 'paused by hand' });
  noteOutcome(makeTask(p.id).id, 'failed');
  assert.deepEqual(streakOf(p.id), []);
  assert.equal(project(p.id).autopilot_paused_reason, 'paused by hand', 'the first reason stands');
});

test('the turn cap: a feature at its cap is over budget, one below it is not, no cap or no feature never is', () => {
  const p = makeProject({ autopilot: true, autopilotMaxTurns: 50 });
  const repo = makeRepo(p.id);
  const feature = makeTask(p.id).id;
  const [c1, c2] = [1, 2].map(() => makeTask(p.id, { parentId: feature }).id);
  makeRun(c1, p.id, repo.id, { turns: 20 });
  makeRun(c2, p.id, repo.id, { turns: 20 });
  assert.equal(featureSpend(feature).turns, 40);
  assert.equal(budgetHit(c1), null);

  chargeTurns(makeRun(c2, p.id, repo.id, { turns: 0 }).id, 10);
  assert.equal(featureSpend(feature).turns, 50);
  assert.match(budgetHit(c1) ?? '', /used 50 of its 50 agent turns/);
  assert.equal(budgetHit(makeTask(p.id).id), null, 'a task with no feature has no cap');

  dbRun('UPDATE projects SET autopilot_max_turns = NULL WHERE id = ?', p.id);
  assert.equal(budgetHit(c1), null);
});

test('the hour cap counts wall-clock from the feature first run', () => {
  const p = makeProject({ autopilot: true, autopilotMaxHours: 2 });
  const repo = makeRepo(p.id);
  const feature = makeTask(p.id).id;
  const child = makeTask(p.id, { parentId: feature }).id;
  makeRun(child, p.id, repo.id, { startedAt: new Date(Date.now() - 30 * 60_000).toISOString() });
  assert.equal(budgetHit(child), null);
  makeRun(child, p.id, repo.id, { startedAt: new Date(Date.now() - 3 * 3_600_000).toISOString() });
  assert.match(budgetHit(child) ?? '', /running for 3\.0 of its 2 hours/);
});

test('a video task never counts toward the breaker, parked or failed, nor pauses on a merge failure', () => {
  const p = makeProject({ autopilot: true });
  const videos = [1, 2, 3, 4].map(() => makeVideoTask(p.id).id);
  for (const id of videos) noteOutcome(id, 'parked');
  noteMergeFailed(videos[0], 'x');
  assert.equal(project(p.id).autopilot_paused_reason, null);
  assert.deepEqual(streakOf(p.id), []);
});
