import { one, many, update, parseJson } from '../../db.js';
import type { RunRow } from '../../db/rows.js';
import { nowIso } from '../../util.js';
import { clamp } from './types.js';
import type { LessonRow } from './types.js';

// ---------- reinforcement and decay ----------

export function demote(l: LessonRow, runId: number): void {
  const evidence = [...new Set([...parseJson<number[]>(l.evidence, []), runId])].slice(-20);
  const confidence = clamp(l.confidence - 0.15, 0.05, 1);
  update('lessons', l.id, {
    times_failed: l.times_failed + 1,
    confidence,
    evidence: JSON.stringify(evidence),
    // Two strikes with nothing to show for it and the rule is not the fix.
    status: confidence < 0.25 && l.times_helped === 0 ? 'retired' : l.status,
    updated_at: nowIso(),
  });
}

// A run reached a terminal state: every lesson that was in its prompts either
// helped or did not. Recurrences were already demoted when they were recorded.
export function reinforce(runId: number, success: boolean): void {
  const row = one<Pick<RunRow, 'lessons_used'>>('SELECT lessons_used FROM runs WHERE id = ?', runId);
  const ids = parseJson<number[]>(row?.lessons_used ?? '[]', []);
  if (!ids.length || !success) return;
  const now = nowIso();
  for (const id of ids) {
    const l = one<LessonRow>('SELECT * FROM lessons WHERE id = ?', id);
    if (!l) continue;
    const evidence = [...new Set([...parseJson<number[]>(l.evidence, []), runId])].slice(-20);
    update('lessons', id, {
      times_helped: l.times_helped + 1,
      confidence: clamp(l.confidence + 0.05, 0, 0.98),
      evidence: JSON.stringify(evidence),
      last_used_at: now,
      updated_at: now,
    });
  }
}

// Unused lessons fade: prompts should not carry rules nothing has needed in months.
// Human-written lessons are exempt; they were put there on purpose.
export function decay(now = new Date()): number {
  const cutoff = new Date(now.getTime() - 60 * 86400_000).toISOString();
  const stale = many<LessonRow>(
    `SELECT * FROM lessons WHERE status = 'active' AND provenance != 'human'
     AND COALESCE(last_used_at, created_at) < ? AND updated_at < ?`,
    cutoff,
    cutoff,
  );
  let retired = 0;
  for (const l of stale) {
    const confidence = clamp(l.confidence - 0.1, 0, 1);
    const status = confidence < 0.2 ? 'retired' : 'active';
    if (status === 'retired') retired++;
    update('lessons', l.id, { confidence, status, updated_at: nowIso() });
  }
  return retired;
}
