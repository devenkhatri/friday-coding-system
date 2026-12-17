import path from 'node:path';
import { one, many, insert, update, parseJson } from '../db.js';
import type { AssistantCorrectionRow, ProjectRow, TaskRow, LabelRow, UserRow } from '../db/rows.js';
import { runClaude } from './claude.js';
import { runAs } from './builtinAgents.js';
import * as learning from './learning.js';
import { DATA_DIR } from '../env.js';
import { nowIso, truncate, parseMarker } from '../util.js';
import { ASSISTANT_LEXICON } from './assistantLexicon.js';

// Habit learning for the assistant: how this person talks to Friday.
//
// A correction ("no, the other one", "I said P1", "not that project") is the
// signal. It is recorded with what was said, what Friday did, and what was
// meant, then a cheap post-mortem turns it into an assistant-tier lesson:
// "when Jwal says 'the auth thing' he means the OAuth task". Lessons are
// injected into the brain's prompt, gain confidence when turns go through
// without a correction, lose it when the same thing is corrected again, and
// are visible on the Memory page like every other lesson. The same store
// feeds the ears: names and phrasings the transcriber should get right.

const MARKER = 'FRIDAY_HABITS';
const MAX_INJECTED = 10;

export type Correction = AssistantCorrectionRow;

export function recordCorrection(
  userId: number,
  sessionId: number | null,
  said: string,
  fridayDid: string,
  meant: string,
): Correction {
  const id = insert('assistant_corrections', {
    user_id: userId,
    session_id: sessionId,
    said: truncate(said, 500),
    friday_did: truncate(fridayDid, 500),
    meant: truncate(meant, 500),
    lesson_id: null,
    reflected: 0,
    created_at: nowIso(),
  });
  // A lesson about this exact confusion may already exist: it was not enough.
  const fp = fingerprint(meant);
  const existing = learning.assistantLessons(userId).find(l => l.fingerprint === fp);
  if (existing)
    update('lessons', existing.id, {
      times_failed: existing.times_failed + 1,
      confidence: Math.max(0.1, existing.confidence - 0.15),
      updated_at: nowIso(),
    });
  return one<Correction>('SELECT * FROM assistant_corrections WHERE id = ?', id)!;
}

const fingerprint = (meant: string): string =>
  'habit:' +
  String(meant)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(w => w.length > 2)
    .slice(0, 8)
    .join(' ');

export function listCorrections(userId: number, limit = 40): Correction[] {
  return many<Correction>(
    'SELECT * FROM assistant_corrections WHERE user_id = ? ORDER BY id DESC LIMIT ?',
    userId,
    limit,
  );
}

// The block the brain reads: what it already knows about this person.
export function lessonsBlock(user: { id: number; name: string }): { text: string; ids: number[] } {
  const lessons = learning.assistantLessons(user.id).slice(0, MAX_INJECTED);
  if (!lessons.length) return { text: '', ids: [] };
  const lines = lessons.map(
    l =>
      `- ${l.situation}: ${l.rule}${l.confidence >= 0.8 ? ' (certain: act on it without asking)' : l.confidence < 0.5 ? ' (unsure: confirm in one short line if it matters)' : ''}`,
  );
  return {
    text: [
      `## What you have learned about ${user.name}`,
      'From earlier corrections. Apply these before anything else when resolving what they mean.',
      ...lines,
    ].join('\n'),
    ids: lessons.map(l => l.id),
  };
}

// A turn went through with no correction: every lesson that was in the prompt
// earned a little trust. Capped so a long session cannot inflate one lesson.
export function reinforce(ids: number[]): void {
  const now = nowIso();
  for (const id of ids) {
    const l = learning.getLesson(id);
    if (!l || l.confidence >= 0.95) continue;
    update('lessons', id, {
      times_helped: l.times_helped + 1,
      confidence: Math.min(0.95, l.confidence + 0.03),
      last_used_at: now,
      updated_at: now,
    });
  }
}

// Words the transcriber should get right for this person: project, task and
// label names, teammates, and phrasings the lessons have confirmed. The
// static ASSISTANT_LEXICON (backlog, retry, Plan, P0..P3, ...) is appended
// after these names, not mixed into the same Set, so that when the combined
// list runs past the cap it is the generic lexicon entries that get dropped,
// never a project, task or teammate's actual name.
export function vocabulary(userId: number, projectId: number | null): string[] {
  const words = new Set<string>();
  for (const p of many<Pick<ProjectRow, 'name'>>('SELECT name FROM projects')) words.add(p.name);
  if (projectId) {
    for (const t of many<Pick<TaskRow, 'title'>>(
      'SELECT title FROM tasks WHERE project_id = ? ORDER BY updated_at DESC LIMIT 40',
      projectId,
    ))
      words.add(t.title);
    for (const l of many<Pick<LabelRow, 'name'>>('SELECT name FROM labels WHERE project_id = ?', projectId))
      words.add(l.name);
    for (const m of many<Pick<UserRow, 'name'>>(
      'SELECT u.name FROM project_members pm JOIN users u ON u.id = pm.user_id WHERE pm.project_id = ?',
      projectId,
    ))
      words.add(m.name);
  }
  for (const l of learning.assistantLessons(userId))
    for (const k of l.scope.keywords ?? []) if (k.length > 3) words.add(k);
  const names = [...words].map(w => String(w).trim()).filter(w => w.length >= 3 && w.length <= 60);
  // 150, not 120: the web side's setVocabulary caps a vocabulary at 150 words
  // too (see assistant/localSpeech.ts), and matching that means the lexicon
  // below reaches the transcriber instead of being cut before it gets there.
  return [...new Set([...names, ...ASSISTANT_LEXICON])].slice(0, 150);
}

// ---------- the post-mortem ----------

// One lesson as the learner wrote it: the shape the prompt asks for, before any
// of it is believed. A model is free to send something else, which is why every
// field is still coerced (String, Number, Array.isArray) where it is read.
export interface RawHabitLesson {
  correction_id?: number;
  situation?: string;
  rule?: string;
  keywords?: string[];
  confidence?: number;
}

interface RawHabitReply {
  lessons?: RawHabitLesson[];
}

function parseHabitsMarker(text: string): RawHabitReply | null {
  const parsed = parseMarker(text, MARKER);
  return parsed && typeof parsed === 'object' ? parsed : null;
}

const keywordList = (v: string[] | undefined): string[] => (Array.isArray(v) ? v.map(k => String(k)) : []);

// Turns unreflected corrections into lessons. Cheap and asynchronous: the
// person is not waiting on it.
export async function reflect(user: { id: number; name: string }): Promise<learning.Lesson[]> {
  const pending = many<Correction>(
    'SELECT * FROM assistant_corrections WHERE user_id = ? AND reflected = 0 ORDER BY id LIMIT 6',
    user.id,
  );
  if (!pending.length) return [];
  const existing = learning.assistantLessons(user.id, true).slice(0, 30);
  const prompt = [
    `You are Friday's habit learner. ${user.name} corrected the Friday assistant. Turn each correction into a lesson about how ${user.name} talks, so the same misunderstanding does not happen again.`,
    '## Corrections',
    ...pending.map(
      c =>
        `### Correction ${c.id}\n${user.name} said: ${c.said}\nFriday did: ${c.friday_did}\n${user.name} meant: ${c.meant}`,
    ),
    existing.length
      ? `## Lessons Friday already holds about ${user.name} (do not repeat; refine one only if wrong)\n${existing.map(l => `- [${l.id}] ${l.situation}: ${l.rule}`).join('\n')}`
      : '',
    '## What a good lesson looks like',
    `- situation: the phrase or habit, as ${user.name} says it ("says 'the auth thing'", "says 'push it'", "names a task without saying the project").`,
    '- rule: what Friday should do or understand instead. Imperative, one sentence.',
    '- keywords: 2-6 lowercase words that identify the phrase (used to match it and to help the transcriber).',
    '- confidence 0.4-0.8. One lesson per distinct habit; a one-off slip of the tongue, a typo, or a mishearing that no habit explains produces no lesson.',
    `End your reply with a single line, raw JSON, no code fence: ${MARKER} {"lessons":[{"correction_id":1,"situation":"...","rule":"...","keywords":["..."],"confidence":0.6}]}`,
    'An empty list is a valid answer.',
  ]
    .filter(Boolean)
    .join('\n\n');

  const agent = runAs('habits');
  const res = await runClaude({
    cwd: DATA_DIR,
    prompt,
    outFile: path.join(DATA_DIR, 'assistant', `habits-${user.id}-${Date.now()}.jsonl`),
    model: agent.model,
    effort: agent.effort,
    permissionMode: 'default',
    allowedTools: [],
    maxTurns: 1,
    timeoutMs: 90_000,
  }).promise;
  const parsed = parseHabitsMarker(res.resultText ?? '');
  const applied: learning.Lesson[] = [];
  const byId = new Map(pending.map(c => [c.id, c]));
  for (const raw of (parsed?.lessons ?? []).slice(0, 6)) {
    const c = byId.get(Number(raw?.correction_id));
    try {
      const lesson = learning.upsertLesson(null, {
        tier: 'assistant',
        situation: String(raw?.situation ?? ''),
        rule: String(raw?.rule ?? ''),
        symptom: c ? truncate(c.said, 200) : '',
        scope: { keywords: keywordList(raw?.keywords), user_id: user.id },
        confidence: Number(raw?.confidence) || 0.6,
        fingerprint: fingerprint(c?.meant ?? String(raw?.situation ?? '')),
        provenance: 'post-mortem',
        evidence: [],
      });
      applied.push(lesson);
      if (c) update('assistant_corrections', c.id, { lesson_id: lesson.id });
    } catch {
      /* one bad lesson must not lose the rest */
    }
  }
  for (const c of pending) update('assistant_corrections', c.id, { reflected: 1 });
  return applied;
}

// Fingerprint the brain can use to decide whether a lesson already covers a
// meaning; exported for tests.
export const habitFingerprint = fingerprint;

export function stats(userId: number): { lessons: number; corrections: number } {
  return {
    lessons: learning.assistantLessons(userId).length,
    corrections: one<{ n: number }>('SELECT COUNT(*) n FROM assistant_corrections WHERE user_id = ?', userId)?.n ?? 0,
  };
}

// Keep the parse helper reachable for tests without running Claude.
export function parseHabits(text: string): RawHabitLesson[] {
  return parseHabitsMarker(text)?.lessons ?? [];
}

export const _internal = { parseJson };
