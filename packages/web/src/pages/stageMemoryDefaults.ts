import type { LessonCategory, StageDef } from '../api';

// Mirrors services/learning/categories.ts's DERIVED_RULES exactly (see
// docs/memory-categories-plan.md, "Decisions" and "The vocabulary"). The
// server remains the authority at run time - this copy only drives the hint
// text and the placeholder chips the workflow editor shows while editing a
// stage that has not chosen its own categories. categories.test.ts pins the
// same table on the server side, so a change to one side without the other
// fails a test. A plain module, not a .tsx one, so it can be shared without
// mixing a non-component export into a file react-refresh treats as a
// component boundary.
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

export function derivedStageCategories(stage: Pick<StageDef, 'id' | 'title'>): LessonCategory[] {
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
