import crypto from 'node:crypto';
import type { LessonCategory } from '@friday/shared';
import { parseJson } from '../../db.js';
import type { IncidentRow as DbIncidentRow, LessonRow as DbLessonRow } from '../../db/rows.js';

export type { LessonCategory };

// The shared types, tunables, and pure leaf helpers behind the failure
// learning loop (see ./index.ts for the full picture). Kept dependency-free
// of the other sibling modules so every one of them can import from here
// without risking a cycle.

// 'assistant' lessons are about one person's way of speaking to Friday; they
// never reach a run's stage prompt, only the assistant's.
export type Tier = 'project' | 'system' | 'global' | 'assistant';
export const TIERS: Tier[] = ['project', 'system', 'global', 'assistant'];

export type IncidentKind =
  | 'stage_failed'
  | 'run_failed'
  | 'aborted'
  | 'budget_stop'
  | 'changes_requested'
  | 'reopened'
  | 'plan_edited'
  | 'followup_failed';

// Same columns as incidents in db/rows.ts, with `kind` narrowed from plain string
// to the closed set this module actually writes.
export type IncidentRow = Omit<DbIncidentRow, 'kind'> & { kind: IncidentKind };

export interface LessonScope {
  stage_ids?: string[];
  workflow?: string | null;
  keywords?: string[];
  files?: string[];
  user_id?: number;
}

// Same columns as lessons in db/rows.ts, with tier/provenance/status narrowed
// from plain string to the closed sets this module actually writes.
export type LessonRow = Omit<DbLessonRow, 'tier' | 'provenance' | 'status'> & {
  tier: Tier;
  provenance: 'post-mortem' | 'reflection' | 'human';
  status: 'active' | 'retired';
};

export interface Lesson extends Omit<LessonRow, 'scope' | 'evidence' | 'category'> {
  scope: LessonScope;
  evidence: number[];
  category: LessonCategory;
}

// The closed vocabulary a lesson is classified into
// (docs/memory-categories-plan.md). A hand-kept mirror of @friday/shared's
// LESSON_CATEGORIES: the server may only `import type` from that package (see
// packages/shared/src/index.ts), so the runtime list lives here instead.
// services/learning/categories.ts re-exports both, and is where the rest of
// the tree should import them from - they live here only so toLesson below can
// use them without categories.ts having to depend back on this file.
export const LESSON_CATEGORIES: readonly LessonCategory[] = [
  'testing',
  'verification',
  'git',
  'tooling',
  'architecture',
  'data',
  'ui',
  'process',
  'domain',
  'general',
];

export function isCategory(x: unknown): x is LessonCategory {
  return typeof x === 'string' && (LESSON_CATEGORIES as readonly string[]).includes(x);
}

export interface RunLike {
  id: number;
  task_id: number;
  project_id: number;
  workflow_name: string;
  repo_id?: number | null;
}

// The fields the post-mortem and success-summary read off a run's frozen stage
// array (runs.stages). Kept local and narrow rather than importing
// runner/state.ts's fuller StageState, since only these are read here.
export interface StageSummary {
  id: string;
  title: string;
  status: string;
  attempts?: number;
  summary?: string;
}

// Signals a human sends by hand carry more weight per occurrence than an agent's
// own failed attempt, and a plan tweak is barely a signal at all.
export const KIND_WEIGHT: Record<IncidentKind, number> = {
  stage_failed: 1,
  run_failed: 1.5,
  aborted: 1,
  budget_stop: 0.5,
  changes_requested: 1.5,
  reopened: 2,
  plan_edited: 0.25,
  followup_failed: 1,
};

// Recurrences of one fingerprint (weighted) before Friday opens a ticket about it.
export const ESCALATION_THRESHOLD = 3;
// How many lessons a stage prompt carries at most, before the character budget
// below has its own say.
export const MAX_INJECTED = 8;
// lessonsBlock stops adding ranked lessons once their rendered lines would pass
// this many characters, so a project with many confident lessons cannot make a
// stage prompt grow without bound. Lowered from 2500 (docs/workflow-speed-plan.md,
// Phase 4): a lesson a stage cannot act on because the budget already spent its
// room on earlier ones is noise, not help.
export const INJECT_BUDGET_CHARS = 1200;

// ---------- fingerprints ----------

// Two failures are "the same failure" when they hit the same stage for the same
// class of reason. Paths, numbers, hashes and quoted values change between runs;
// the words around them do not.
export function normalizeSymptom(text: string): string {
  return String(text ?? '')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[a-z]:\\[^\s'"]+|\/[^\s'"]+/g, ' ') // paths
    .replace(/\b[0-9a-f]{7,}\b/g, ' ') // hashes, ids
    .replace(/"[^"]*"|'[^']*'|`[^`]*`/g, ' ') // quoted values
    .replace(/\d+/g, ' ')
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2 && !STOP.has(w))
    .slice(0, 14)
    .join(' ');
}

export const STOP = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'was',
  'were',
  'not',
  'but',
  'are',
  'has',
  'have',
  'from',
  'into',
  'after',
  'stage',
  'attempt',
  'attempts',
  'failed',
  'error',
  'run',
]);

export function fingerprint(stageId: string | null, kind: IncidentKind, symptom: string): string {
  // Human signals share a class regardless of wording: "reopened" is one situation.
  const body = kind === 'reopened' || kind === 'plan_edited' ? kind : `${kind}:${normalizeSymptom(symptom)}`;
  return crypto
    .createHash('sha1')
    .update(`${stageId ?? '-'}|${body}`)
    .digest('hex')
    .slice(0, 16);
}

// ---------- lesson row shaping ----------

export function toLesson(r: LessonRow): Lesson {
  return {
    ...r,
    scope: parseJson<LessonScope>(r.scope, {}),
    evidence: parseJson<number[]>(r.evidence, []),
    // Null (not yet classified by the boot backfill) or anything outside the
    // vocabulary (an older export, a hand-edited row) reads as 'general' rather
    // than showing the API a hole.
    category: isCategory(r.category) ? r.category : 'general',
  };
}

// ---------- shared pure helpers ----------

export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

export const tokenize = (s: string): Set<string> =>
  new Set(
    String(s ?? '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter(w => w.length > 2),
  );

// Token Jaccard overlap: how much two bags of words share, independent of order
// or length. 1 for identical vocabularies, 0 for none in common.
export function jaccard(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let intersection = 0;
  for (const w of a) if (b.has(w)) intersection++;
  return intersection / (a.size + b.size - intersection);
}
