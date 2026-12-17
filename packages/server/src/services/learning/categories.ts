import { many, update, parseJson } from '../../db.js';
import type { LessonRow } from '../../db/rows.js';
import { log } from '../../log.js';
import { LESSON_CATEGORIES, isCategory } from './types.js';
import type { LessonCategory } from './types.js';

// The closed vocabulary a lesson (and, from Phase 2 on, a stage) is classified
// into (docs/memory-categories-plan.md, "The vocabulary"). LESSON_CATEGORIES and
// isCategory live in ./types.js (types.ts must stay free of every other sibling
// module, but toLesson there needs both), and are re-exported from here since
// this is where the rest of the tree should reach for them.
export { LESSON_CATEGORIES, isCategory };
export type { LessonCategory };

// ---------- classify() ----------

// A word-stem table per non-"general" category. A lesson's text scores each
// category by how many of its stems appear, and the highest wins; nothing
// hitting means "general". Tuned against real lesson text, not exhaustive
// English - see categories.test.ts for the fixtures this is pinned against.
const STEMS: Record<Exclude<LessonCategory, 'general'>, readonly string[]> = {
  testing: [
    'test',
    'tests',
    'testing',
    'spec',
    'specs',
    'fixture',
    'fixtures',
    'mock',
    'mocks',
    'mocked',
    'flake',
    'flaky',
    'flakiness',
    'assertion',
    'assertions',
    'coverage',
    'vitest',
    'jest',
    'userevent',
    'expect',
    'snapshot-test',
  ],
  verification: [
    'verify',
    'verifying',
    'verified',
    'verification',
    'evidence',
    'screenshot',
    'screenshots',
    'e2e',
    'playwright',
    'browser',
    'emulator',
    'device',
    'flow',
    'reproduce',
    'reproduction',
    'reproduced',
    'manifest',
    'baseline',
  ],
  git: [
    'git',
    'branch',
    'branches',
    'merge',
    'merging',
    'merged',
    'conflict',
    'conflicts',
    'rebase',
    'lockfile',
    'package-lock',
    'pull',
    'pr',
    'commit',
    'commits',
    'push',
    'worktree',
    'sync',
    'main',
    'origin',
  ],
  tooling: [
    'build',
    'lint',
    'eslint',
    'typecheck',
    'tsc',
    'prettier',
    'cli',
    'npm',
    'node',
    'electron',
    'env',
    'environment',
    'path',
    'paths',
    'windows',
    'powershell',
    'bash',
    'script',
    'scripts',
    'install',
    'compile',
    'bundle',
    'dpi',
  ],
  architecture: [
    'module',
    'modules',
    'boundary',
    'boundaries',
    'service',
    'services',
    'layer',
    'layers',
    'pattern',
    'patterns',
    'mirror',
    'coordinator',
    'entrypoint',
    'barrel',
    'split',
    'cohesive',
    'localized',
    'separate',
    'compose',
    'registry',
    'abstraction',
  ],
  data: [
    'schema',
    'migration',
    'migrations',
    'column',
    'columns',
    'table',
    'tables',
    'sqlite',
    'database',
    'db',
    'query',
    'queries',
    'row',
    'rows',
    'json',
    'index',
    'seed',
    'seeds',
    'backfill',
    'nullable',
  ],
  ui: [
    'layout',
    'component',
    'components',
    'button',
    'buttons',
    'dropdown',
    'dropdowns',
    'selector',
    'selectors',
    'modal',
    'css',
    'tailwind',
    'pixel',
    'copy',
    'label',
    'accessibility',
    'aria',
    'toast',
    'sidebar',
    'panel',
    'screen',
    'render',
    'renders',
  ],
  process: [
    'plan',
    'planning',
    'scope',
    'question',
    'questions',
    'review',
    'reviewing',
    'docs',
    'documentation',
    'checklist',
    'ticket',
    'decision',
    'decisions',
    'unblock',
    'shipping',
    'wait',
    'waiting',
    'dependencies',
    'infrastructure',
    'ask',
    'human',
  ],
  domain: [
    'product',
    'business',
    'customer',
    'customers',
    'report',
    'reports',
    'valuation',
    'pricing',
    'invoice',
    'policy',
    'requirement',
    'requirements',
  ],
};

// Ties resolve in this order - see docs/memory-categories-plan.md, "Decisions".
const TIE_ORDER: Exclude<LessonCategory, 'general'>[] = [
  'testing',
  'verification',
  'git',
  'data',
  'ui',
  'tooling',
  'architecture',
  'process',
  'domain',
];

// A small hand-rolled tokenizer rather than types.ts's tokenize(): that one
// splits on every non-alphanumeric character, so a hyphenated or dotted stem
// like "package-lock" or "rows.ts" never survives as one token. This keeps the
// whole word, the word with a trailing dotted suffix stripped (so
// "package-lock.json" also yields "package-lock"), and its hyphen/dot-separated
// parts, so a stem table can match whichever shape it names.
function tokenize(text: string): Set<string> {
  const lower = String(text ?? '').toLowerCase();
  const words = lower.match(/[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?/g) ?? [];
  const out = new Set<string>();
  for (const w of words) {
    out.add(w);
    if (w.includes('-') || w.includes('.')) {
      const hyphenStem = w.split('.')[0];
      if (hyphenStem && hyphenStem !== w) out.add(hyphenStem);
      for (const part of w.split(/[-.]/)) if (part) out.add(part);
    }
  }
  return out;
}

// Deterministic - no model call. Scores each category by how many of its stems
// appear anywhere in the text, and returns the highest; a tie breaks toward
// whichever category comes first in TIE_ORDER, and no hit at all is 'general'.
export function classify(text: string): LessonCategory {
  const tokens = tokenize(text);
  let best: LessonCategory = 'general';
  let bestScore = 0;
  for (const category of TIE_ORDER) {
    let score = 0;
    for (const stem of STEMS[category]) if (tokens.has(stem)) score++;
    if (score > bestScore) {
      bestScore = score;
      best = category;
    }
  }
  return bestScore > 0 ? best : 'general';
}

// ---------- stageCategories() ----------

// Whole-word triggers in a stage's id or title that imply a default set of
// categories when the stage names none explicitly - see
// docs/memory-categories-plan.md, "Decisions" and "The vocabulary". Checked in
// this order; every matching rule's categories are unioned, first-seen order.
const DERIVED_RULES: { words: readonly string[]; categories: readonly LessonCategory[] }[] = [
  { words: ['test'], categories: ['testing'] },
  { words: ['verify', 'prove', 'reproduce', 'baseline'], categories: ['verification', 'testing'] },
  { words: ['sync', 'merge'], categories: ['git'] },
  { words: ['plan', 'design', 'survey', 'gather'], categories: ['architecture', 'process'] },
  { words: ['review'], categories: ['testing', 'architecture', 'process'] },
  {
    words: ['implement', 'fix', 'refactor', 'upgrade', 'revise', 'prepare'],
    categories: ['architecture', 'data', 'ui', 'tooling'],
  },
  { words: ['investigate', 'report'], categories: ['process', 'domain'] },
];

// A structural type rather than StageDef itself: Phase 2 adds `memory` to
// StageDef in workflow-schema.ts, but this needs nothing else about a stage to
// exist yet.
export interface StageForCategories {
  id: string;
  title: string;
  memory?: { categories?: readonly string[] } | null;
}

// Returns `null` when the stage explicitly wants no memory and no lessons at
// all: `memory: { categories: [] }` in the workflow YAML, distinct from the
// empty array a derived default can also return when nothing in `DERIVED_RULES`
// matches the stage's id or title (that empty array still means "wants
// everything" downstream - see docs/memory-categories-plan.md, Phase 2, and
// docs/workflow-speed-plan.md, Phase 4, "Trim what each stage is told").
//
// workflow-schema.ts's `stageCategoriesField` keeps an explicitly empty
// `categories` list as `[]` rather than collapsing it to `undefined`, so
// `memory: { categories: [] }` does survive a real workflow's YAML today, and
// reaches this function exactly as `stage.memory.categories`.
export function stageCategories(stage: StageForCategories): LessonCategory[] | null {
  const explicit = stage.memory?.categories;
  if (Array.isArray(explicit)) {
    if (explicit.length === 0) return null;
    return explicit.filter(isCategory);
  }

  const words = new Set(
    `${stage.id} ${stage.title}`
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(Boolean),
  );
  const out: LessonCategory[] = [];
  for (const rule of DERIVED_RULES) {
    if (!rule.words.some(w => words.has(w))) continue;
    for (const category of rule.categories) if (!out.includes(category)) out.push(category);
  }
  return out;
}

// ---------- backfillCategories() ----------

// Classifies every lesson this database has never classified (category IS
// NULL): the ones the boot-time markdown import (memoryImport.importAll) wrote
// before this phase existed, and any older database's rows the 0040 migration
// only added a column to. Idempotent by construction - a second call finds
// nothing left to do. Called once at boot, right after memoryImport.importAll().
export function backfillCategories(): number {
  const rows = many<Pick<LessonRow, 'id' | 'situation' | 'rule' | 'symptom' | 'scope'>>(
    `SELECT id, situation, rule, symptom, scope FROM lessons WHERE category IS NULL`,
  );
  for (const r of rows) {
    const scope = parseJson<{ keywords?: string[] }>(r.scope, {});
    const text = `${r.situation} ${r.rule} ${r.symptom ?? ''} ${(scope.keywords ?? []).join(' ')}`;
    update('lessons', r.id, { category: classify(text) });
  }
  if (rows.length) log.info(`memory categories: classified ${rows.length} previously uncategorized lesson(s).`);
  return rows.length;
}
