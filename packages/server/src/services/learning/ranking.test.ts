import { test, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { run as dbRun } from '../../db.js';
import * as learning from '../learning.js';
import type { StageContext } from '../learning.js';
import { makeProject } from '../../test/fixtures.js';

// Ranking against a stage's wanted categories - docs/memory-categories-plan.md,
// Phase 2. See ../learning.test.ts for the rest of the ranking/lessonsBlock
// coverage this file does not repeat.

function newProject(name = 'proj'): number {
  return makeProject({ name }).id;
}

beforeEach(() => {
  for (const t of ['incidents', 'lessons', 'runs', 'tasks', 'comments', 'task_activity', 'repos', 'projects'])
    dbRun(`DELETE FROM ${t}`);
});

test('a wanted category beats an unwanted one at equal confidence, and general is never penalised', () => {
  const p = newProject();
  const wanted = learning.upsertLesson(p, { tier: 'project', situation: 'a', rule: 'ra', category: 'git' });
  const unwanted = learning.upsertLesson(p, { tier: 'project', situation: 'b', rule: 'rb', category: 'ui' });
  const general = learning.upsertLesson(p, { tier: 'project', situation: 'c', rule: 'rc', category: 'general' });

  const ctx: StageContext = {
    project_id: p,
    stage_id: 'sync',
    workflow_name: 'Feature',
    text: 'anything',
    categories: ['git'],
  };
  const wantedScore = learning.scoreLesson(learning.getLesson(wanted.id)!, ctx);
  const unwantedScore = learning.scoreLesson(learning.getLesson(unwanted.id)!, ctx);
  const generalScore = learning.scoreLesson(learning.getLesson(general.id)!, ctx);
  const neutralCtx: StageContext = { ...ctx, categories: [] };
  const generalNeutral = learning.scoreLesson(learning.getLesson(general.id)!, neutralCtx);

  assert.ok(wantedScore > unwantedScore, 'the wanted category outscores the unwanted one');
  assert.ok(wantedScore > generalScore, 'the wanted category outscores general too');
  assert.equal(generalScore, generalNeutral, 'general never loses ground to a category preference');
});

test('a stage id hit still outranks a category hit', () => {
  const p = newProject();
  const stageMatch = learning.upsertLesson(p, {
    tier: 'project',
    situation: 'a',
    rule: 'ra',
    category: 'ui', // not the wanted category
    scope: { stage_ids: ['sync'] },
  });
  const categoryMatch = learning.upsertLesson(p, { tier: 'project', situation: 'b', rule: 'rb', category: 'git' });

  const ctx: StageContext = {
    project_id: p,
    stage_id: 'sync',
    workflow_name: 'Feature',
    text: 'anything',
    categories: ['git'],
  };
  const stageScore = learning.scoreLesson(learning.getLesson(stageMatch.id)!, ctx);
  const categoryScore = learning.scoreLesson(learning.getLesson(categoryMatch.id)!, ctx);
  assert.ok(stageScore > categoryScore, 'naming the exact stage always wins');
});

test('an empty categories list scores exactly as it did before categories existed', () => {
  const p = newProject();
  const lesson = learning.upsertLesson(p, { tier: 'project', situation: 'a', rule: 'ra', category: 'git' });
  const withEmpty = learning.scoreLesson(learning.getLesson(lesson.id)!, {
    project_id: p,
    stage_id: 'sync',
    workflow_name: 'Feature',
    text: 'anything',
    categories: [],
  });
  const withNone = learning.scoreLesson(learning.getLesson(lesson.id)!, {
    project_id: p,
    stage_id: 'sync',
    workflow_name: 'Feature',
    text: 'anything',
  });
  assert.equal(withEmpty, withNone);
});

test('at most two lessons of one category reach the eight slots, even at equal score', () => {
  const p = newProject();
  for (let i = 0; i < 5; i++) {
    learning.upsertLesson(p, {
      tier: 'project',
      situation: `architecture situation ${i}`,
      rule: `architecture rule ${i}`,
      category: 'architecture',
      confidence: 0.6,
    });
  }
  const git = Array.from({ length: 2 }, (_, i) =>
    learning.upsertLesson(p, {
      tier: 'project',
      situation: `git situation ${i}`,
      rule: `git rule ${i}`,
      category: 'git',
      confidence: 0.6,
    }),
  );

  const picked = learning.selectLessons({
    project_id: p,
    stage_id: 'implement',
    workflow_name: 'Feature',
    text: 'anything',
  });
  const architectureCount = picked.filter(l => l.category === 'architecture').length;
  assert.ok(architectureCount <= 2, `expected at most 2 architecture lessons, got ${architectureCount}`);
  assert.equal(picked.filter(l => l.category === 'git').length, git.length, 'the smaller category is not capped away');
  assert.equal(picked.length, 2 + git.length);
});
