import { one, many, insert, update, run as dbRun, parseJson } from '../../db.js';
import { emitState } from '../../sse.js';
import { nowIso, truncate, HttpError } from '../../util.js';
import { TIERS, clamp, jaccard, toLesson, tokenize } from './types.js';
import type { Lesson, LessonRow, LessonScope, Tier } from './types.js';
import { classify, isCategory } from './categories.js';
import type { LessonCategory } from './categories.js';

// ---------- lessons ----------

// Everything that could apply to a project: its own tier plus the shared tiers.
export function listLessons(projectId: number, includeRetired = false): Lesson[] {
  return many<LessonRow>(
    `SELECT * FROM lessons WHERE (project_id = ? OR project_id IS NULL) ${includeRetired ? '' : "AND status = 'active'"}
     ORDER BY status, confidence DESC, updated_at DESC`,
    projectId,
  ).map(toLesson);
}

// One person's assistant lessons, most trusted first.
export function assistantLessons(userId: number, includeRetired = false): Lesson[] {
  return many<LessonRow>(
    `SELECT * FROM lessons WHERE tier = 'assistant' ${includeRetired ? '' : "AND status = 'active'"} ORDER BY confidence DESC, updated_at DESC`,
  )
    .map(toLesson)
    .filter(l => l.scope.user_id === userId);
}

export function getLesson(id: number): Lesson | null {
  const r = one<LessonRow>('SELECT * FROM lessons WHERE id = ?', id);
  return r ? toLesson(r) : null;
}

export interface LessonInput {
  tier: Tier;
  situation: string;
  symptom?: string;
  rule: string;
  scope?: LessonScope;
  confidence?: number;
  fingerprint?: string | null;
  provenance?: LessonRow['provenance'];
  evidence?: number[];
  // A valid category wins outright; anything else (absent, or outside the
  // vocabulary) falls back to classify() - see upsertLesson.
  category?: string | null;
}

// Insert, or fold into the lesson that already covers this fingerprint. A rewrite
// after a recurrence keeps the history (seen/helped/failed) and takes the new rule.
export function upsertLesson(projectId: number | null, input: LessonInput): Lesson {
  const tier: Tier = TIERS.includes(input.tier) ? input.tier : 'project';
  const situation = String(input.situation ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  const rule = String(input.rule ?? '')
    .trim()
    .replace(/\s+/g, ' ');
  if (!situation || !rule) throw new HttpError(400, 'a lesson needs a situation and a rule');
  const scope: LessonScope = {
    stage_ids: (input.scope?.stage_ids ?? []).map(String).filter(Boolean).slice(0, 6),
    workflow: input.scope?.workflow ? String(input.scope.workflow) : null,
    keywords: (input.scope?.keywords ?? [])
      .map(k => String(k).toLowerCase().trim())
      .filter(k => k.length > 2)
      .slice(0, 12),
    files: (input.scope?.files ?? []).map(String).filter(Boolean).slice(0, 8),
    ...(input.scope?.user_id ? { user_id: Number(input.scope.user_id) } : {}),
  };
  const owner = tier === 'project' ? projectId : null;
  const now = nowIso();
  // A valid category the caller named wins outright. Failing that, the text a
  // classify() call would score is the same either way, so it is built once.
  const validCategory = isCategory(input.category) ? input.category : null;
  const classifyText = (): LessonCategory =>
    classify(`${situation} ${rule} ${input.symptom ?? ''} ${scope.keywords?.join(' ') ?? ''}`);
  const existing = input.fingerprint
    ? one<LessonRow>(
        `SELECT * FROM lessons WHERE fingerprint = ? AND tier = ? AND (project_id IS ? OR project_id = ?) ORDER BY id DESC LIMIT 1`,
        input.fingerprint,
        tier,
        owner,
        owner,
      )
    : null;
  if (existing) {
    const evidence = [...new Set([...parseJson<number[]>(existing.evidence, []), ...(input.evidence ?? [])])].slice(
      -20,
    );
    // A rewrite keeps the lesson's existing category unless the new input names
    // one; only a lesson with no category yet (an older row) falls back to
    // classify().
    const category = validCategory ?? (isCategory(existing.category) ? existing.category : classifyText());
    update('lessons', existing.id, {
      situation,
      rule,
      symptom: truncate(String(input.symptom ?? existing.symptom), 500),
      scope: JSON.stringify(scope),
      evidence: JSON.stringify(evidence),
      status: 'active',
      times_seen: existing.times_seen + 1,
      // A rewrite starts fresh in the middle: the old rule was demoted for a reason.
      confidence: clamp(input.confidence ?? 0.6, 0.3, 0.9),
      category,
      updated_at: now,
    });
    return getLesson(existing.id)!;
  }
  const id = insert('lessons', {
    project_id: owner,
    tier,
    situation,
    symptom: truncate(String(input.symptom ?? ''), 500),
    rule,
    scope: JSON.stringify(scope),
    fingerprint: input.fingerprint ?? null,
    confidence: clamp(input.confidence ?? 0.6, 0.2, 0.9),
    times_seen: 1,
    times_helped: 0,
    times_failed: 0,
    evidence: JSON.stringify((input.evidence ?? []).slice(-20)),
    provenance: input.provenance ?? 'post-mortem',
    status: 'active',
    category: validCategory ?? classifyText(),
    last_used_at: null,
    created_at: now,
    updated_at: now,
  });
  return getLesson(id)!;
}

export function editLesson(
  id: number,
  patch: { situation?: string; symptom?: string; rule?: string; status?: string; tier?: string; category?: string },
): Lesson {
  const l = getLesson(id);
  if (!l) throw new HttpError(404, 'lesson not found');
  const p: Record<string, unknown> = { updated_at: nowIso() };
  if (patch.situation !== undefined) p.situation = String(patch.situation).trim();
  if (patch.symptom !== undefined) p.symptom = truncate(String(patch.symptom).trim(), 500);
  if (patch.rule !== undefined) p.rule = String(patch.rule).trim();
  if (patch.tier !== undefined && TIERS.includes(patch.tier as Tier)) {
    p.tier = patch.tier;
    if (patch.tier !== 'project') p.project_id = null;
  }
  // A category change alone does not take ownership the way a text edit does:
  // it is bookkeeping, not a rewrite of the lesson's meaning.
  if (patch.category !== undefined) {
    if (!isCategory(patch.category)) throw new HttpError(400, 'unknown lesson category');
    p.category = patch.category;
  }
  if (patch.status !== undefined) {
    if (!['active', 'retired'].includes(patch.status)) throw new HttpError(400, 'status must be active or retired');
    p.status = patch.status;
    // Restoring a lesson by hand vouches for it.
    if (patch.status === 'active') p.confidence = Math.max(l.confidence, 0.6);
  }
  if ((p.situation !== undefined && !p.situation) || (p.rule !== undefined && !p.rule))
    throw new HttpError(400, 'situation and rule cannot be empty');
  // A human touched it: it is theirs now, and decay leaves it alone.
  if (patch.situation !== undefined || patch.rule !== undefined || patch.symptom !== undefined) p.provenance = 'human';
  update('lessons', id, p);
  // Only a lesson that is project-tier both before and after the edit belongs to one
  // project; anything else is visible instance-wide, or is moving between tiers, so
  // every project's memory list has to hear about it.
  emitState(l.tier === 'project' && l.project_id != null && !('project_id' in p) ? { project_id: l.project_id } : {});
  return getLesson(id)!;
}

export function deleteLesson(id: number): void {
  const l = getLesson(id);
  if (!l) throw new HttpError(404, 'lesson not found');
  dbRun('UPDATE incidents SET lesson_id = NULL WHERE lesson_id = ?', id);
  dbRun('DELETE FROM lessons WHERE id = ?', id);
  emitState(l.tier === 'project' && l.project_id != null ? { project_id: l.project_id } : {});
}

// A duplicate is caught by meaning, not by prefix: the reflection agent rewords
// what it already sees in "lessons Friday already holds", so the server compares
// vocabularies instead of trusting the model to recognize its own paraphrase.
// Scoped like the injection query: this tier's lessons for this project, plus
// whatever is instance-wide in that tier.
export function findSimilar(projectId: number | null, tier: Tier, text: string, threshold = 0.5): Lesson | null {
  const candidates = many<LessonRow>(
    `SELECT * FROM lessons WHERE status = 'active' AND tier = ? AND (project_id = ? OR project_id IS NULL)`,
    tier,
    projectId,
  ).map(toLesson);
  const textTokens = tokenize(text);
  let best: { lesson: Lesson; score: number } | null = null;
  for (const l of candidates) {
    const score = jaccard(textTokens, tokenize(`${l.situation} ${l.rule}`));
    if (score >= threshold && (!best || score > best.score)) best = { lesson: l, score };
  }
  return best?.lesson ?? null;
}
