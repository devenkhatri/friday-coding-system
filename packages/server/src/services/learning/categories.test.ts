import { test } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { db, insert, run as dbRun } from '../../db.js';
import { workflowFromYaml } from '../../workflow-schema.js';
import { SEED_WORKFLOWS_DIR } from '../../env.js';
import { classify, stageCategories, backfillCategories, LESSON_CATEGORIES } from './categories.js';
import { LESSON_CATEGORIES as SHARED_CATEGORIES } from '@friday/shared';

// docs/memory-categories-plan.md, Phase 1: classify() is a pure keyword
// classifier (no model call), stageCategories() derives a stage's default
// categories from its id and title, and backfillCategories() runs once at
// boot to classify whatever a writer left uncategorized.

test('classify recognizes each category from real lesson-shaped text', () => {
  const cases: [string, string][] = [
    [
      'git',
      "When the sync stage regenerates package-lock.json against this repo's lockfile version, the merge always conflicts. Delete the lockfile and run npm install again; never edit the conflict markers by hand.",
    ],
    [
      'testing',
      'When a web test clicks through userEvent, effects flush before assertions; raw DOM events race the debounce and the test flakes.',
    ],
    [
      'verification',
      'When the verify stage runs friday-e2e run, attach the printed evidence items on the stage result exactly as printed; the screenshots land in e2e-evidence.',
    ],
    [
      'data',
      'When adding a column to an existing table, append a migration entry with a new id instead of editing SCHEMA, and update rows.ts or the drift test fails.',
    ],
    [
      'ui',
      'In time-period selectors (year and month dropdowns), order the current period first; users pick current most often.',
    ],
    [
      'tooling',
      'When the electron build fails on Windows, unset ELECTRON_RUN_AS_NODE before npm run build; the env var makes electron behave as plain node.',
    ],
    [
      'architecture',
      'New assistant capability snapshots and actions should be localized to services/assistant.ts as a single cohesive entry point rather than spread across route handlers and UI components.',
    ],
    [
      'process',
      'When feature work depends on infrastructure not yet built, implement minimum viable versions of those dependencies locally to unblock shipping rather than waiting for them to land.',
    ],
    [
      'domain',
      'Valuation reports must show the discount rate beside every projected figure; the customer reads the report without the model.',
    ],
  ];
  for (const [expected, text] of cases) assert.equal(classify(text), expected, text);
});

test('empty or unrecognizable text classifies as general', () => {
  assert.equal(classify(''), 'general');
  assert.equal(classify('Keep going.'), 'general');
});

test('a tie between two categories resolves in the fixed order', () => {
  // Exactly one testing stem ("test") and one git stem ("git"): testing comes
  // first in the tie order, so it wins.
  assert.equal(classify('test git'), 'testing');
});

// The derived defaults, per docs/memory-categories-plan.md's "Derived stage
// defaults" table, read straight off the four seed workflows.
const load = (f: string) => workflowFromYaml(fs.readFileSync(path.join(SEED_WORKFLOWS_DIR, f), 'utf8'));
const stageOf = (file: string, id: string) => {
  const stage = load(file).stages.find(s => s.id === id);
  if (!stage) throw new Error(`no stage "${id}" in ${file}`);
  return stage;
};

test("stageCategories derives the plan's table from the four seed workflows", () => {
  assert.deepEqual(stageCategories(stageOf('fix.yaml', 'reproduce')), ['verification', 'testing']);
  assert.deepEqual(stageCategories(stageOf('fix.yaml', 'fix')), ['architecture', 'data', 'ui', 'tooling']);
  // The sync stage left the seeds for finalize.sync, but a custom workflow may
  // still carry one and the derivation still knows what it is about.
  assert.deepEqual(stageCategories({ id: 'sync', title: 'Sync with main' }), ['git']);

  assert.deepEqual(stageCategories(stageOf('feature.yaml', 'plan')), ['architecture', 'process']);
  assert.deepEqual(stageCategories(stageOf('feature.yaml', 'implement')), ['architecture', 'data', 'ui', 'tooling']);
  // Feature's browser verify resumes the implement session and declares no memory of its own
  // (docs/workflow-speed-plan.md, Phase 4).
  assert.equal(stageCategories(stageOf('feature.yaml', 'verify')), null);

  assert.deepEqual(stageCategories(stageOf('quick.yaml', 'implement')), ['architecture', 'data', 'ui', 'tooling']);

  assert.deepEqual(stageCategories(stageOf('investigate.yaml', 'investigate')), ['process', 'domain']);
  assert.deepEqual(stageCategories(stageOf('investigate.yaml', 'report')), ['process', 'domain']);

  // The ids the marketplace templates use, which no seed carries any more.
  assert.deepEqual(stageCategories({ id: 'prove', title: 'Prove it unchanged' }), ['verification', 'testing']);
  assert.deepEqual(stageCategories({ id: 'survey', title: 'Survey' }), ['architecture', 'process']);
  assert.deepEqual(stageCategories({ id: 'upgrade', title: 'Upgrade' }), ['architecture', 'data', 'ui', 'tooling']);
});

test('stageCategories derives from a custom stage id, falls back to nothing for an unrecognized one, and an explicit list wins', () => {
  assert.deepEqual(stageCategories({ id: 'revise', title: 'Revise' }), ['architecture', 'data', 'ui', 'tooling']);
  assert.deepEqual(stageCategories({ id: 'x', title: 'Something' }), []);
  assert.deepEqual(stageCategories({ id: 'sync', title: 'Sync', memory: { categories: ['git', 'bogus'] } }), ['git']);
});

// docs/workflow-speed-plan.md, Phase 4: an explicit, empty `memory.categories`
// means "this stage wants no memory and no lessons at all" - a different
// answer from the empty array a stage with no matching derived rule returns,
// so the two are distinguished by `null` versus `[]`, not by both being falsy.
test('an explicit empty categories list means no memory at all, distinct from the empty array a derived default returns', () => {
  // A stage whose title would otherwise derive categories (sync -> git) still
  // gets the explicit "none" when memory.categories is empty - the explicit
  // field wins over the derived default.
  assert.equal(stageCategories({ id: 'sync', title: 'Sync', memory: { categories: [] } }), null);
  // Without that explicit field, the same stage still derives git as before.
  assert.notEqual(stageCategories({ id: 'sync', title: 'Sync' }), null, 'sanity: sync alone still derives git');
  // A derived default that matches nothing still returns [] - "wants
  // everything downstream" - not the null "wants nothing" sentinel.
  assert.deepEqual(stageCategories({ id: 'x', title: 'Something' }), []);
});

test('backfillCategories classifies every uncategorized lesson once, and a second call is a no-op', () => {
  for (const t of ['lessons', 'projects']) dbRun(`DELETE FROM ${t}`);
  const now = '2026-01-01T00:00:00.000Z';
  const a = insert('lessons', {
    project_id: null,
    tier: 'global',
    situation: 'syncing main',
    symptom: '',
    rule: 'regenerate the lockfile after a merge conflict',
    scope: '{}',
    fingerprint: null,
    confidence: 0.5,
    times_seen: 1,
    times_helped: 0,
    times_failed: 0,
    times_injected: 0,
    times_applied: 0,
    evidence: '[]',
    provenance: 'reflection',
    status: 'active',
    category: null,
    last_used_at: null,
    created_at: now,
    updated_at: now,
  });
  const b = insert('lessons', {
    project_id: null,
    tier: 'global',
    situation: 'writing a test',
    symptom: '',
    rule: 'use userEvent instead of firing raw DOM events',
    scope: '{}',
    fingerprint: null,
    confidence: 0.5,
    times_seen: 1,
    times_helped: 0,
    times_failed: 0,
    times_injected: 0,
    times_applied: 0,
    evidence: '[]',
    provenance: 'reflection',
    status: 'active',
    category: null,
    last_used_at: null,
    created_at: now,
    updated_at: now,
  });

  assert.equal(backfillCategories(), 2);
  const rowOf = (id: number) => db.prepare('SELECT * FROM lessons WHERE id = ?').get(id) as Record<string, unknown>;
  const afterA = rowOf(a);
  const afterB = rowOf(b);
  assert.equal(afterA.category, 'git');
  assert.equal(afterB.category, 'testing');
  assert.equal(afterA.updated_at, now, 'backfilling a category does not touch updated_at');
  assert.equal(afterB.updated_at, now, 'backfilling a category does not touch updated_at');

  assert.equal(backfillCategories(), 0, 'a second call finds nothing left to classify');
  assert.deepEqual(rowOf(a), afterA, 'running it again changes nothing');
  assert.deepEqual(rowOf(b), afterB, 'running it again changes nothing');
});

// The server keeps a runtime mirror of the shared vocabulary (it may only
// `import type` from @friday/shared); this pins the two lists to each other.
test('the server vocabulary mirrors the shared LESSON_CATEGORIES exactly', () => {
  assert.deepEqual([...LESSON_CATEGORIES], [...SHARED_CATEGORIES]);
});
