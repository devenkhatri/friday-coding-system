import { one, update, parseJson } from '../../db.js';
import type { RunRow } from '../../db/rows.js';
import { nowIso } from '../../util.js';
import { listLessons } from './lessons.js';
import { INJECT_BUDGET_CHARS, MAX_INJECTED, tokenize } from './types.js';
import type { Lesson, LessonCategory, LessonRow, RunLike, Tier } from './types.js';

// ---------- relevance ranking ----------

// A stage that wants everything (no categories, or an empty list) scores
// exactly as it did before Phase 2 - see docs/memory-categories-plan.md.
// Lowered from 3 (docs/workflow-speed-plan.md, Phase 4): a prompt carrying
// three lessons from one category was rarely acting on the third.
const CATEGORY_MAX_PER_PROMPT = 2;

export interface StageContext {
  project_id: number;
  stage_id: string;
  workflow_name: string;
  text: string; // task title + description + labels: what the keywords match against
  // Absent or empty means the stage wants everything: scoring adds nothing.
  categories?: LessonCategory[];
}

export function scoreLesson(l: Lesson, ctx: StageContext, tokens = tokenize(ctx.text)): number {
  let s = 0;
  const stageHit = (l.scope.stage_ids ?? []).includes(ctx.stage_id);
  if (stageHit) s += 4;
  if (l.scope.workflow && l.scope.workflow === ctx.workflow_name) s += 2;
  const kw = (l.scope.keywords ?? []).filter(k => tokens.has(k) || ctx.text.toLowerCase().includes(k));
  s += Math.min(4, kw.length);
  // A lesson scoped to nothing in particular is a general rule; a small floor keeps
  // it in the running when the specific ones are few.
  if (!(l.scope.stage_ids ?? []).length && !(l.scope.keywords ?? []).length) s += 0.5;
  s += l.confidence * 3;
  s += Math.min(5, l.times_helped) * 0.4;
  s -= l.times_failed * 0.5;
  if (l.times_failed > 0 && l.times_helped === 0) s -= 1;
  s += Math.min(5, l.times_applied) * 0.3;
  // Injected a dozen times and never once named as followed: the rule is not
  // earning its slot, so give up some ground to lessons agents actually use.
  if (l.times_injected >= 12 && l.times_applied === 0) s -= 0.5;
  // A category is a strong signal, not a filter: a stage id or keyword hit
  // still outranks it. 'general' is never penalised - it is the fallback for
  // "nothing above fits", not a topic a stage can be wrong about wanting.
  if (ctx.categories && ctx.categories.length) {
    if (ctx.categories.includes(l.category)) s += 1.5;
    else if (l.category !== 'general') s -= 0.75;
  }
  return s;
}

export function selectLessons(ctx: StageContext, k = MAX_INJECTED): Lesson[] {
  const all = listLessons(ctx.project_id).filter(l => l.tier !== 'assistant');
  const tokens = tokenize(ctx.text);
  const ranked = all.map(l => ({ l, s: scoreLesson(l, ctx, tokens) })).sort((a, b) => b.s - a.s);

  // At most three lessons per category reach one prompt, so eight slots are
  // never one topic - walk the ranked list and skip a lesson once its
  // category already has its cap, rather than truncating before the cap runs
  // out of eligible lessons.
  const perCategory = new Map<LessonCategory, number>();
  const picked: Lesson[] = [];
  for (const { l, s } of ranked) {
    // Below this, a lesson has neither a scope hit nor confidence worth the prompt space.
    if (s < 2.2) break;
    if (picked.length >= k) break;
    const count = perCategory.get(l.category) ?? 0;
    if (count >= CATEGORY_MAX_PER_PROMPT) continue;
    perCategory.set(l.category, count + 1);
    picked.push(l);
  }
  return picked;
}

// The "lessons Friday already holds" list a reflection prompt shows so it does
// not repeat itself: the same scoring selectLessons uses, but every lesson that
// scores at all, not just the ones confident enough to inject as hard rules.
export function rankLessons(ctx: StageContext, k: number): Lesson[] {
  const all = listLessons(ctx.project_id).filter(l => l.tier !== 'assistant');
  const tokens = tokenize(ctx.text);
  return all
    .map(l => ({ l, s: scoreLesson(l, ctx, tokens) }))
    .sort((a, b) => b.s - a.s)
    .slice(0, k)
    .map(x => x.l);
}

const TIER_LABEL: Record<Tier, string> = {
  project: 'this project',
  system: 'this machine',
  global: 'general',
  assistant: 'about you',
};

// How a lesson names where it came from: a fix confirmed by a failure and its
// resolution, a reflection agent's read of a run that otherwise went fine, or
// a person who typed it in by hand.
const PROVENANCE_LABEL: Record<LessonRow['provenance'], string> = {
  'post-mortem': 'from a failure',
  reflection: 'from reflection',
  human: 'written by a human',
};

// The block a stage prompt carries: the highest-ranked lessons for this stage
// and task, rendered in ranked order until the character budget is spent.
// Marks only the lessons actually included on the run, so success or failure
// afterwards feeds back into the confidence of what the agent really saw.
export function lessonsBlock(run: RunLike, stageId: string, text: string, categories?: LessonCategory[]): string {
  const picked = selectLessons({
    project_id: run.project_id,
    stage_id: stageId,
    workflow_name: run.workflow_name,
    text,
    categories,
  });
  if (!picked.length) return '';

  const included: Lesson[] = [];
  const lines: string[] = [];
  let used = 0;
  for (const l of picked) {
    const meta = [
      TIER_LABEL[l.tier],
      PROVENANCE_LABEL[l.provenance],
      `category ${l.category}`,
      `seen ${l.times_seen}x`,
      l.times_helped ? `helped ${l.times_helped}x` : '',
      `confidence ${Math.round(l.confidence * 100)}%`,
    ]
      .filter(Boolean)
      .join(', ');
    const line = [
      `- [L${l.id}] When ${l.situation}`,
      l.symptom ? `  Symptom: ${l.symptom}` : '',
      `  Rule: ${l.rule}`,
      `  (${meta})`,
    ]
      .filter(Boolean)
      .join('\n');
    const addLen = line.length + (lines.length ? 1 : 0);
    // The first lesson always makes it in, however long; after that, the
    // budget stops the pass rather than skipping ahead to a shorter one -
    // lessons are already in ranked order, so stopping keeps the best ones.
    if (lines.length > 0 && used + addLen > INJECT_BUDGET_CHARS) break;
    lines.push(line);
    included.push(l);
    used += addLen;
  }

  const usedIds = new Set(
    parseJson<number[]>(
      one<Pick<RunRow, 'lessons_used'>>('SELECT lessons_used FROM runs WHERE id = ?', run.id)?.lessons_used ?? '[]',
      [],
    ),
  );
  for (const l of included) usedIds.add(l.id);
  update('runs', run.id, { lessons_used: JSON.stringify([...usedIds]) });
  const now = nowIso();
  for (const l of included) update('lessons', l.id, { times_injected: l.times_injected + 1, last_used_at: now });

  return [
    '## Lessons that apply here - must follow',
    'Friday learned these on earlier runs - some from failures and what fixed them, some from reflection after a run finished. Treat them as hard requirements unless they clearly do not apply, and say so in your summary if you skip one.',
    ...lines,
  ].join('\n');
}

// A stage result may name the [L<id>] lessons it actually followed (see
// protocolBlock in runner/prompts.ts). Only ids this run actually carried count -
// an agent cannot "apply" a lesson it was never shown - and the field is
// optional and never trusted enough to fail a stage over, so this never throws.
export function recordApplied(runId: number, applied: unknown): number {
  try {
    const raw: unknown[] = Array.isArray(applied) ? applied : [];
    if (!raw.length) return 0;
    const carried = new Set(
      parseJson<number[]>(
        one<Pick<RunRow, 'lessons_used'>>('SELECT lessons_used FROM runs WHERE id = ?', runId)?.lessons_used ?? '[]',
        [],
      ),
    );
    const ids = [
      ...new Set(
        raw.filter(
          (n): n is number => typeof n === 'number' && Number.isFinite(n) && Number.isInteger(n) && carried.has(n),
        ),
      ),
    ];
    const now = nowIso();
    for (const id of ids) {
      const l = one<LessonRow>('SELECT * FROM lessons WHERE id = ?', id);
      if (!l) continue;
      update('lessons', id, { times_applied: l.times_applied + 1, last_used_at: now, updated_at: now });
    }
    return ids.length;
  } catch {
    return 0;
  }
}
