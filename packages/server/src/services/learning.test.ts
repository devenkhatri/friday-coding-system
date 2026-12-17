import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, many, run as dbRun } from '../db.js';
import type { ClaudeResult } from './claude.js';
import * as learning from './learning.js';
import { makeProject, makeTask, makeRun, mockClaude } from '../test/fixtures.js';

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

function reply(result: Partial<ClaudeResult>) {
  runClaude.mockReturnValueOnce({ promise: Promise.resolve({ ok: true, ...result }), cancel: vi.fn() });
}

function newProject(name = 'proj'): number {
  return makeProject({ name }).id;
}

function newRun(projectId: number, taskTitle = 'Add login form', workflow = 'Feature') {
  const task = makeTask(projectId, {
    title: taskTitle,
    description: 'Build a login form with validation.',
    status: 'running',
  });
  const run = makeRun(task.id, projectId, 1, {
    workflowName: workflow,
    workflowDef: { reflection: false },
    status: 'running',
    stageIndex: 1,
    stages: [
      { id: 'plan', title: 'Plan', status: 'done', summary: 'planned', attempts: 0 },
      { id: 'implement', title: 'Implement', status: 'running', summary: '', attempts: 0 },
    ],
    worktree: 'C:/nope',
  });
  return one<any>('SELECT * FROM runs WHERE id = ?', run.id)!;
}

beforeEach(() => {
  runClaude.mockReset();
  for (const t of ['incidents', 'lessons', 'runs', 'tasks', 'comments', 'task_activity', 'repos', 'projects'])
    dbRun(`DELETE FROM ${t}`);
});

test('fingerprints ignore paths, numbers and quoted values but keep the failure class', () => {
  const a = learning.fingerprint(
    'implement',
    'stage_failed',
    'Typecheck failed in C:\\Users\\a\\src\\Board.tsx:42 - Property "foo" does not exist',
  );
  const b = learning.fingerprint(
    'implement',
    'stage_failed',
    'Typecheck failed in /home/b/src/Modal.tsx:7 - Property "bar" does not exist',
  );
  const c = learning.fingerprint('implement', 'stage_failed', 'Tests failed: 3 of 12 assertions');
  const d = learning.fingerprint(
    'test',
    'stage_failed',
    'Typecheck failed in /home/b/src/Modal.tsx:7 - Property "bar" does not exist',
  );
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.notEqual(a, d, 'the same symptom in another stage is another situation');
});

test('a stage success after a failure pairs the incident with what fixed it', () => {
  const p = newProject();
  const run = newRun(p);
  const inc = learning.recordIncident(
    run,
    'implement',
    'stage_failed',
    1,
    'Typecheck failed: Property x does not exist',
  );
  assert.equal(inc.resolution, null);
  assert.equal(learning.pairResolution(run, 'implement', 'Succeeded on attempt 2: added the missing prop'), 1);
  const after = one<any>('SELECT * FROM incidents WHERE id = ?', inc.id)!;
  assert.match(after.resolution, /missing prop/);
  assert.equal(after.resolved_run_id, run.id);
});

test('ranking prefers lessons scoped to the stage and task, and skips unrelated ones', () => {
  const p = newProject();
  const hit = learning.upsertLesson(p, {
    tier: 'project',
    situation: 'implementing a form',
    rule: 'validate on blur',
    scope: { stage_ids: ['implement'], keywords: ['login', 'form'] },
  });
  const other = learning.upsertLesson(p, {
    tier: 'project',
    situation: 'syncing main',
    rule: 'rebase first',
    scope: { stage_ids: ['sync'], keywords: ['merge'] },
    confidence: 0.4,
  });
  const general = learning.upsertLesson(null, {
    tier: 'global',
    situation: 'any change',
    rule: 'run the cheapest check',
    confidence: 0.8,
  });
  const picked = learning.selectLessons({
    project_id: p,
    stage_id: 'implement',
    workflow_name: 'Feature',
    text: 'Add login form',
  });
  const ids = picked.map(l => l.id);
  assert.equal(ids[0], hit.id);
  assert.ok(ids.includes(general.id), 'a confident general lesson still rides along');
  assert.ok(!ids.includes(other.id), 'a low-confidence lesson for another stage stays out');
});

test('the prompt block marks the run with the lessons it carried, and success reinforces them', () => {
  const p = newProject();
  const run = newRun(p);
  const l = learning.upsertLesson(p, {
    tier: 'project',
    situation: 'implementing a form',
    rule: 'validate on blur',
    scope: { stage_ids: ['implement'], keywords: ['login'] },
    confidence: 0.6,
  });
  const block = learning.lessonsBlock(run, 'implement', 'Add login form');
  assert.match(block, /Lessons that apply here - must follow/);
  assert.match(block, new RegExp(`\\[L${l.id}\\] When implementing a form`));
  assert.match(block, /from a failure/);
  assert.match(block, /validate on blur/);
  assert.deepEqual(JSON.parse(one<any>('SELECT lessons_used FROM runs WHERE id = ?', run.id)!.lessons_used), [l.id]);

  learning.reinforce(run.id, true);
  const after = learning.getLesson(l.id)!;
  assert.equal(after.times_helped, 1);
  assert.ok(after.confidence > 0.6);
  assert.deepEqual(after.evidence, [run.id]);
});

test('a recurrence demotes the lesson that failed to prevent it, and the third occurrence opens a ticket', () => {
  const p = newProject('Friday AI');
  const symptom = 'Sync with main failed: conflict in package-lock.json';
  const fp = learning.fingerprint('sync', 'stage_failed', symptom);
  const lesson = learning.upsertLesson(p, {
    tier: 'project',
    situation: 'syncing main',
    rule: 'regenerate the lockfile',
    fingerprint: fp,
    scope: { stage_ids: ['sync'] },
    confidence: 0.7,
  });

  const r1 = newRun(p, 'Task one');
  learning.recordIncident(r1, 'sync', 'stage_failed', 1, symptom);
  assert.equal(
    learning.getLesson(lesson.id)!.times_failed,
    0,
    'the first sighting of a fingerprint is not a recurrence',
  );

  const r2 = newRun(p, 'Task two');
  learning.recordIncident(r2, 'sync', 'stage_failed', 1, symptom);
  const demoted = learning.getLesson(lesson.id)!;
  assert.equal(demoted.times_failed, 1);
  assert.ok(demoted.confidence < 0.7);
  assert.equal(
    many('SELECT * FROM tasks WHERE title LIKE ?', 'Recurring failure:%').length,
    0,
    'two sightings do not escalate yet',
  );

  const r3 = newRun(p, 'Task three');
  learning.recordIncident(r3, 'sync', 'stage_failed', 1, symptom);
  const tickets = many<any>('SELECT * FROM tasks WHERE title LIKE ?', 'Recurring failure:%');
  assert.equal(tickets.length, 1);
  assert.equal(tickets[0].project_id, p);
  assert.match(tickets[0].description, /3 times/);
  assert.match(tickets[0].description, new RegExp(fp));

  // A fourth sighting reuses the open ticket instead of filing another.
  const r4 = newRun(p, 'Task four');
  learning.recordIncident(r4, 'sync', 'stage_failed', 1, symptom);
  assert.equal(many('SELECT * FROM tasks WHERE title LIKE ?', 'Recurring failure:%').length, 1);
});

test('the post-mortem turns an incident and its fix into a structured lesson tied to the fingerprint', async () => {
  const p = newProject();
  const run = newRun(p);
  const inc = learning.recordIncident(
    run,
    'implement',
    'stage_failed',
    1,
    'vitest failed: matchMedia is not a function',
  );
  learning.pairResolution(run, 'implement', 'Succeeded on attempt 2: guarded window.matchMedia for jsdom');
  reply({
    resultText: `Analysis...\nFRIDAY_LESSONS ${JSON.stringify({
      lessons: [
        {
          fingerprint: inc.fingerprint,
          tier: 'project',
          situation: 'a component reads window.matchMedia and runs under vitest/jsdom',
          symptom: 'matchMedia is not a function',
          rule: 'Guard window.matchMedia behind typeof checks so jsdom tests do not crash.',
          stage_ids: ['implement'],
          keywords: ['matchmedia', 'jsdom', 'responsive'],
          confidence: 0.8,
        },
      ],
    })}`,
    costUsd: 0.01,
  });
  const events: any[] = [];
  const res = await learning.postMortem(run.id, { emit: e => events.push(e) });
  assert.equal(res.lessons.length, 1);
  const l = res.lessons[0];
  assert.equal(l.fingerprint, inc.fingerprint);
  assert.equal(l.tier, 'project');
  assert.deepEqual(l.scope.stage_ids, ['implement']);
  assert.equal(l.provenance, 'post-mortem');
  assert.equal(one<any>('SELECT * FROM incidents WHERE id = ?', inc.id)!.reflected, 1);
  assert.equal(one<any>('SELECT * FROM incidents WHERE id = ?', inc.id)!.lesson_id, l.id);
  assert.ok(events.some(e => e.type === 'lesson'));
  assert.match(one<any>('SELECT body FROM comments WHERE task_id = ?', run.task_id)!.body, /Learned from this run/);
  assert.equal(one<any>('SELECT cost_usd FROM runs WHERE id = ?', run.id)!.cost_usd, 0.01);

  // The prompt the agent saw carried the fix, not just the failure.
  const prompt = String(runClaude.mock.calls[0][0].prompt);
  assert.match(prompt, /What fixed it: Succeeded on attempt 2/);
});

test('the post-mortem stores the category it names, and classifies when it names none', async () => {
  const p = newProject();
  const run = newRun(p);
  const inc = learning.recordIncident(run, 'sync', 'stage_failed', 1, 'merge conflict in package-lock.json');
  reply({
    resultText: `FRIDAY_LESSONS ${JSON.stringify({
      lessons: [
        {
          fingerprint: inc.fingerprint,
          tier: 'project',
          situation: 'syncing main after the base branch changed the lockfile',
          symptom: 'merge conflict in package-lock.json',
          rule: 'delete package-lock.json and run npm install again',
          stage_ids: ['sync'],
          keywords: ['lockfile', 'merge'],
          confidence: 0.7,
          category: 'git',
        },
      ],
    })}`,
  });
  const res = await learning.postMortem(run.id);
  assert.equal(res.lessons[0].provenance, 'post-mortem');
  assert.equal(res.lessons[0].category, 'git');
});

test('a post-mortem that rewrites an existing lesson keeps its history', async () => {
  const p = newProject();
  const run = newRun(p);
  const inc = learning.recordIncident(run, 'implement', 'stage_failed', 1, 'build failed: out of memory');
  const old = learning.upsertLesson(p, {
    tier: 'project',
    situation: 'building',
    rule: 'old rule',
    fingerprint: inc.fingerprint,
  });
  dbRun('UPDATE lessons SET times_helped = 2 WHERE id = ?', old.id);
  reply({
    resultText: `FRIDAY_LESSONS {"lessons":[{"fingerprint":"${inc.fingerprint}","tier":"project","situation":"building the web bundle","rule":"raise NODE_OPTIONS max-old-space-size before vite build","confidence":0.6}]}`,
  });
  const res = await learning.postMortem(run.id);
  assert.equal(res.lessons[0].id, old.id, 'same fingerprint folds into the same lesson');
  assert.equal(res.lessons[0].rule, 'raise NODE_OPTIONS max-old-space-size before vite build');
  assert.equal(res.lessons[0].times_helped, 2);
  assert.equal(res.lessons[0].times_seen, 2);
});

test('lessonsBlock stops adding ranked lessons once the character budget is spent, and only records the ones it carried', () => {
  const p = newProject();
  const run = newRun(p);
  const pad = 'x'.repeat(200);
  const lessons = Array.from({ length: 8 }, (_, i) =>
    learning.upsertLesson(p, {
      tier: 'project',
      situation: `implementing a form, case ${i} ${pad}`,
      rule: `validate on blur ${pad}`,
      scope: { stage_ids: ['implement'], keywords: ['login'] },
      confidence: 0.6,
      provenance: 'reflection',
    }),
  );
  const block = learning.lessonsBlock(run, 'implement', 'Add login form');
  const usedIds: number[] = JSON.parse(one<any>('SELECT lessons_used FROM runs WHERE id = ?', run.id)!.lessons_used);
  assert.ok(usedIds.length >= 1, 'the first ranked lesson is always included');
  assert.ok(usedIds.length < lessons.length, 'the budget stops before every ranked lesson is carried');
  for (const id of usedIds) assert.match(block, new RegExp(`\\[L${id}\\]`));
  for (const l of lessons) if (!usedIds.includes(l.id)) assert.doesNotMatch(block, new RegExp(`\\[L${l.id}\\]`));
});

test('lessonsBlock increases times_injected for every lesson it carries into the prompt', () => {
  const p = newProject();
  const run = newRun(p);
  const l = learning.upsertLesson(p, {
    tier: 'project',
    situation: 'implementing a form',
    rule: 'validate on blur',
    scope: { stage_ids: ['implement'], keywords: ['login'] },
    confidence: 0.6,
  });
  assert.equal(learning.getLesson(l.id)!.times_injected, 0);
  learning.lessonsBlock(run, 'implement', 'Add login form');
  assert.equal(learning.getLesson(l.id)!.times_injected, 1);
  learning.lessonsBlock(run, 'implement', 'Add login form');
  assert.equal(learning.getLesson(l.id)!.times_injected, 2, 'a second stage that carries it injects it again');
});

test('recordApplied counts only ids the run actually carried, ignoring others and non-numbers', () => {
  const p = newProject();
  const run = newRun(p);
  const carried = learning.upsertLesson(p, { tier: 'project', situation: 'a', rule: 'b' });
  const notCarried = learning.upsertLesson(p, { tier: 'project', situation: 'c', rule: 'd' });
  dbRun('UPDATE runs SET lessons_used = ? WHERE id = ?', JSON.stringify([carried.id]), run.id);

  const count = learning.recordApplied(run.id, [carried.id, notCarried.id, 999999, 'nope', null, 3.5]);
  assert.equal(count, 1);
  const after = learning.getLesson(carried.id)!;
  assert.equal(after.times_applied, 1);
  assert.ok(after.last_used_at);
  assert.equal(learning.getLesson(notCarried.id)!.times_applied, 0);

  assert.equal(learning.recordApplied(run.id, 'not an array'), 0);
  assert.equal(learning.recordApplied(999999, [carried.id]), 0, 'a run that does not exist counts nothing');
});

test('scoring favors a lesson that was actually applied and penalises one injected often and never applied', () => {
  const p = newProject();
  const ctx = { project_id: p, stage_id: 'implement', workflow_name: 'Feature', text: 'Add login form' };
  const applied = learning.upsertLesson(p, { tier: 'project', situation: 'a', rule: 'r1', confidence: 0.6 });
  const unapplied = learning.upsertLesson(p, { tier: 'project', situation: 'b', rule: 'r2', confidence: 0.6 });
  dbRun('UPDATE lessons SET times_applied = 3 WHERE id = ?', applied.id);
  assert.ok(
    learning.scoreLesson(learning.getLesson(applied.id)!, ctx) >
      learning.scoreLesson(learning.getLesson(unapplied.id)!, ctx),
    'equal confidence, but one was actually applied',
  );

  const ignored = learning.upsertLesson(p, { tier: 'project', situation: 'c', rule: 'r3', confidence: 0.6 });
  dbRun('UPDATE lessons SET times_injected = 12 WHERE id = ?', ignored.id);
  assert.ok(
    learning.scoreLesson(learning.getLesson(ignored.id)!, ctx) <
      learning.scoreLesson(learning.getLesson(unapplied.id)!, ctx),
    'injected a dozen times and never applied loses ground to an equally confident, untested lesson',
  );
});

test('upsertLesson stores a given valid category, classifies when none is given, and falls back to the classifier for an unknown one', () => {
  const p = newProject();
  const given = learning.upsertLesson(p, { tier: 'project', situation: 'a', rule: 'b', category: 'ui' });
  assert.equal(given.category, 'ui');

  const classified = learning.upsertLesson(p, {
    tier: 'project',
    situation: 'syncing main',
    rule: 'regenerate the lockfile after a merge conflict; delete the lockfile and run npm install again',
  });
  assert.equal(classified.category, 'git');

  const unknown = learning.upsertLesson(p, {
    tier: 'project',
    situation: 'syncing main',
    rule: 'regenerate the lockfile after a merge conflict',
    category: 'not-a-real-category',
  });
  assert.equal(unknown.category, 'git', 'an unknown category falls back to the classifier');
});

test('a fingerprint rewrite keeps the existing category unless the new input names one', () => {
  const p = newProject();
  const fp = 'fp-category-rewrite';
  const first = learning.upsertLesson(p, {
    tier: 'project',
    situation: 'a',
    rule: 'b',
    fingerprint: fp,
    category: 'ui',
  });
  assert.equal(first.category, 'ui');

  const rewritten = learning.upsertLesson(p, { tier: 'project', situation: 'a2', rule: 'b2', fingerprint: fp });
  assert.equal(rewritten.category, 'ui', 'no category named on the rewrite keeps the existing one');

  const retagged = learning.upsertLesson(p, {
    tier: 'project',
    situation: 'a3',
    rule: 'b3',
    fingerprint: fp,
    category: 'process',
  });
  assert.equal(retagged.category, 'process', 'a category named on the rewrite wins');
});

test('editLesson changes the category and keeps provenance, and rejects an unknown category', () => {
  const p = newProject();
  const l = learning.upsertLesson(p, { tier: 'project', situation: 'a', rule: 'b', category: 'general' });
  const patched = learning.editLesson(l.id, { category: 'ui' });
  assert.equal(patched.category, 'ui');
  assert.equal(patched.provenance, l.provenance, 'a category change alone does not take ownership');

  assert.throws(() => learning.editLesson(l.id, { category: 'not-a-real-category' }), /unknown lesson category/);
});

test('stats() counts active lessons by category, excluding retired and assistant-tier ones', () => {
  const p = newProject();
  learning.upsertLesson(p, { tier: 'project', situation: 'a', rule: 'b', category: 'ui' });
  learning.upsertLesson(p, { tier: 'project', situation: 'c', rule: 'd', category: 'ui' });
  learning.upsertLesson(p, { tier: 'project', situation: 'e', rule: 'f', category: 'git' });
  const retired = learning.upsertLesson(p, { tier: 'project', situation: 'g', rule: 'h', category: 'git' });
  learning.editLesson(retired.id, { status: 'retired' });
  learning.upsertLesson(p, { tier: 'assistant', situation: 'i', rule: 'j', category: 'git', scope: { user_id: 1 } });

  const s = learning.stats(p);
  assert.deepEqual(s.by_category, { ui: 2, git: 1 });
});

test('human edits take ownership of a lesson and decay leaves it alone', () => {
  const p = newProject();
  const auto = learning.upsertLesson(p, { tier: 'project', situation: 'a', rule: 'b', confidence: 0.25 });
  const mine = learning.editLesson(
    learning.upsertLesson(p, { tier: 'project', situation: 'c', rule: 'd', confidence: 0.25 }).id,
    { rule: 'd, but better' },
  );
  assert.equal(mine.provenance, 'human');
  const old = '2026-01-01T00:00:00.000Z';
  dbRun('UPDATE lessons SET created_at = ?, updated_at = ?', old, old);
  const retired = learning.decay(new Date('2026-08-28T00:00:00.000Z'));
  assert.equal(retired, 1);
  assert.equal(learning.getLesson(auto.id)!.status, 'retired');
  assert.equal(learning.getLesson(mine.id)!.status, 'active');
  assert.equal(learning.getLesson(mine.id)!.confidence, 0.25);
});
