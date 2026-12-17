import path from 'node:path';
import type { AssistantMemory, MemoryKind } from '@friday/shared';
import { many, one, insert, update, parseJson } from '../db.js';
import type { AssistantMemoryRow } from '../db/rows.js';
import { DATA_DIR } from '../env.js';
import { log } from '../log.js';
import { HttpError, errorMessage, nowIso, parseMarker, redactSecrets, truncate } from '../util.js';
import { runClaude } from './claude.js';
import { runAs } from './builtinAgents.js';
import { addPromptSection } from './computer/operatorPrompt.js';
import * as learning from './learning.js';
import { clamp, jaccard, tokenize } from './learning/types.js';

// What the assistant remembers about a person and their machine
// (docs/cognitive-architecture-plan.md, "Assistant memory"): facts, preferences,
// episodes and relationships. Both brains retrieve them under a character budget,
// ranked by how well they match what was just said, how much they matter and how
// recently they helped. A cheap agent writes new ones after a session or a job;
// ones nobody uses fade and retire; ones a person wrote down never do.

export const MARKER = 'FRIDAY_MEMORIES';
export const KINDS: readonly MemoryKind[] = ['fact', 'preference', 'episode', 'relationship'];

const MAX_RECALLED = 12;
const MAX_KEYWORDS = 12;
const MAX_FORMED = 8;
const DAY_MS = 86_400_000;
const DEDUP_AT = 0.6;

function toMemory(r: AssistantMemoryRow): AssistantMemory {
  return {
    ...r,
    kind: KINDS.find(k => k === r.kind) ?? 'fact',
    keywords: parseJson<string[]>(r.keywords, []),
    source: r.source === 'job' || r.source === 'human' ? r.source : 'turn',
    status: r.status === 'retired' ? 'retired' : 'active',
  };
}

function byId(id: number): AssistantMemory | null {
  const r = one<AssistantMemoryRow>('SELECT * FROM assistant_memories WHERE id = ?', id);
  return r ? toMemory(r) : null;
}

function active(userId: number): AssistantMemory[] {
  return list(userId, false);
}

export function list(userId: number, includeRetired = false): AssistantMemory[] {
  return many<AssistantMemoryRow>(
    `SELECT * FROM assistant_memories WHERE user_id = ? ${includeRetired ? '' : "AND status = 'active'"} ORDER BY importance DESC, updated_at DESC`,
    userId,
  ).map(toMemory);
}

const topTokens = (text: string, extra: string[] = []): string[] => {
  const words = new Set<string>();
  for (const k of extra) for (const w of tokenize(k)) words.add(w);
  for (const w of tokenize(text)) words.add(w);
  return [...words].slice(0, MAX_KEYWORDS);
};

// The memory of the same kind that says the same thing, if there is one.
function duplicateOf(userId: number, kind: MemoryKind, text: string): AssistantMemory | null {
  const mine = tokenize(text);
  return active(userId).find(m => m.kind === kind && jaccard(mine, tokenize(m.text)) >= DEDUP_AT) ?? null;
}

function bump(m: AssistantMemory): AssistantMemory {
  update('assistant_memories', m.id, {
    importance: Math.min(1, m.importance + 0.1),
    times_used: m.times_used + 1,
    updated_at: nowIso(),
  });
  return byId(m.id)!;
}

interface NewMemory {
  kind: MemoryKind;
  text: string;
  keywords: string[];
  importance: number;
  confidence: number;
  source: 'turn' | 'job' | 'human';
  sourceId: number | null;
}

function add(userId: number, m: NewMemory): AssistantMemory {
  const now = nowIso();
  const id = insert('assistant_memories', {
    user_id: userId,
    kind: m.kind,
    text: m.text,
    keywords: JSON.stringify(m.keywords),
    importance: m.importance,
    confidence: m.confidence,
    source: m.source,
    source_id: m.sourceId,
    created_at: now,
    updated_at: now,
  });
  return byId(id)!;
}

// Something the person told Friday to remember, in their words.
export function remember(userId: number, text: string, kind: MemoryKind = 'fact'): AssistantMemory {
  const clean = truncate(String(text ?? '').trim(), 1000);
  if (!clean) throw new HttpError(400, 'say what to remember');
  const same = duplicateOf(userId, kind, clean);
  if (same) return bump(same);
  return add(userId, {
    kind,
    text: clean,
    keywords: topTokens(clean),
    importance: 0.8,
    confidence: 0.9,
    source: 'human',
    sourceId: null,
  });
}

export function forget(userId: number, id: number): AssistantMemory {
  const m = byId(id);
  if (!m || m.user_id !== userId) throw new HttpError(404, 'memory not found');
  update('assistant_memories', id, { status: 'retired', updated_at: nowIso() });
  return byId(id)!;
}

// ---------- recall ----------

const daysSince = (iso: string, now: Date): number => Math.max(0, (now.getTime() - Date.parse(iso)) / DAY_MS);

export function score(m: AssistantMemory, tokens: Set<string>, now: Date): number {
  const own = new Set([...m.keywords, ...tokenize(m.text)]);
  return 4 * jaccard(tokens, own) + 2 * m.importance + 1 / (1 + daysSince(m.last_used_at ?? m.created_at, now) / 30);
}

// Retrieval, not injection: a memory is recalled when it shares words with what
// was said. Up to two very important ones (>= 0.9) ride along without a match.
const ALWAYS_IMPORTANT = 0.9;
const MAX_UNMATCHED = 2;

export function recall(userId: number, text: string, budget: number): AssistantMemory[] {
  const tokens = tokenize(text);
  const now = new Date();
  const matched: { m: AssistantMemory; s: number }[] = [];
  const unmatched: { m: AssistantMemory; s: number }[] = [];
  for (const m of active(userId)) {
    const own = new Set([...m.keywords, ...tokenize(m.text)]);
    const entry = { m, s: score(m, tokens, now) };
    if (jaccard(tokens, own) > 0) matched.push(entry);
    else if (m.importance >= ALWAYS_IMPORTANT) unmatched.push(entry);
  }
  const byScore = (a: { s: number }, b: { s: number }) => b.s - a.s;
  const ranked = [...matched.sort(byScore), ...unmatched.sort(byScore).slice(0, MAX_UNMATCHED)];
  const out: AssistantMemory[] = [];
  let used = 0;
  for (const { m } of ranked) {
    if (out.length >= MAX_RECALLED) break;
    if (used + m.text.length > budget) continue;
    out.push(m);
    used += m.text.length;
  }
  return out;
}

export function recallBlock(
  user: { id: number; name: string },
  text: string,
  budget: number,
): { text: string; ids: number[] } {
  const found = recall(user.id, text, budget);
  if (!found.length) return { text: '', ids: [] };
  return {
    text: [`## What you remember about ${user.name}`, ...found.map(m => `- [M${m.id}] (${m.kind}) ${m.text}`)].join(
      '\n',
    ),
    ids: found.map(m => m.id),
  };
}

// The memory helped: it counts as used now, which keeps it from fading.
export function touch(ids: number[]): void {
  const now = nowIso();
  for (const id of ids) {
    const m = byId(id);
    if (m) update('assistant_memories', id, { times_used: m.times_used + 1, last_used_at: now });
  }
}

// ---------- decay ----------

// A memory nobody used for 30 days loses 0.05 importance per full 30 days, and
// is retired below 0.15. What a person wrote down (source 'human') never fades.
// updated_at moves on every decay, so a memory is charged once per 30 days.
export function decay(now = new Date()): number {
  let retired = 0;
  const rows = many<AssistantMemoryRow>(
    "SELECT * FROM assistant_memories WHERE status = 'active' AND source != 'human'",
  );
  for (const r of rows) {
    const idle = Math.min(daysSince(r.last_used_at ?? r.created_at, now), daysSince(r.updated_at, now));
    const steps = Math.floor(idle / 30);
    if (steps < 1) continue;
    const importance = Math.max(0, r.importance - 0.05 * steps);
    const dead = importance < 0.15;
    if (dead) retired++;
    update('assistant_memories', r.id, {
      importance,
      status: dead ? 'retired' : 'active',
      updated_at: now.toISOString(),
    });
  }
  return retired;
}

// ---------- formation ----------

export interface FormInput {
  source: 'turn' | 'job';
  sourceId: number;
  transcript: string;
}

export function parseMemories(
  text: string | undefined,
): { kind: MemoryKind; text: string; keywords: string[]; importance: number }[] {
  const raw = parseMarker(text, MARKER);
  const items = raw && typeof raw === 'object' ? (raw as { memories?: unknown }).memories : null;
  if (!Array.isArray(items)) return [];
  const out: { kind: MemoryKind; text: string; keywords: string[]; importance: number }[] = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    const kind = KINDS.find(k => k === r.kind);
    const body = typeof r.text === 'string' ? r.text.trim() : '';
    if (!kind || !body) continue;
    const keywords = Array.isArray(r.keywords) ? r.keywords.filter((k): k is string => typeof k === 'string') : [];
    const importance = clamp(Number(r.importance) || 0.5, 0.1, 1);
    out.push({ kind, text: truncate(body, 500), keywords, importance });
    if (out.length >= MAX_FORMED) break;
  }
  return out;
}

function formPrompt(user: { id: number; name: string }, input: FormInput, existing: AssistantMemory[]): string {
  const source = input.source === 'turn' ? 'a conversation with Friday' : 'a job Friday carried out on their computer';
  return [
    `You are Friday's memory keeper. Below is ${source} with ${user.name}. Decide what Friday should remember about ${user.name} for later.`,
    `## The transcript\n${truncate(redactSecrets(input.transcript), 6000)}`,
    existing.length
      ? `## What Friday already remembers about ${user.name}\n${existing
          .slice(0, 40)
          .map(m => `[M${m.id}] (${m.kind}) ${m.text}`)
          .join('\n')}`
      : '',
    "## Rules\nWrite down only what will matter in a later conversation or job: a fact about the person, their machine, their folders, their accounts' names (never a secret), a preference they stated or showed, an event worth recalling, or how two things relate. Nothing generic, nothing Friday already knows above, nothing about Friday itself. Most sessions yield nothing; an empty list is the expected answer.",
    `## Format\nkind is one of ${KINDS.join(', ')}. importance is 0.1 to 1. End your reply with a single line, raw JSON, no code fence:\n${MARKER} {"memories":[{"kind":"fact","text":"...","keywords":["..."],"importance":0.6}]}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

// Never throws into its caller: a failed formation is logged and yields nothing.
export async function form(user: { id: number; name: string }, input: FormInput): Promise<AssistantMemory[]> {
  try {
    if (!input.transcript.trim()) return [];
    const existing = active(user.id);
    const agent = runAs('memory_former');
    const res = await runClaude({
      cwd: DATA_DIR,
      prompt: formPrompt(user, input, existing),
      outFile: path.join(DATA_DIR, 'assistant', `memory-${user.id}-${Date.now()}.jsonl`),
      model: agent.model,
      effort: agent.effort,
      permissionMode: 'default',
      allowedTools: [],
      maxTurns: 1,
      timeoutMs: 90_000,
    }).promise;
    const made: AssistantMemory[] = [];
    for (const c of parseMemories(res.resultText)) {
      const same = duplicateOf(user.id, c.kind, c.text);
      made.push(
        same
          ? bump(same)
          : add(user.id, {
              kind: c.kind,
              text: c.text,
              keywords: topTokens(c.text, c.keywords),
              importance: c.importance,
              confidence: 0.6,
              source: input.source,
              sourceId: input.sourceId,
            }),
      );
    }
    return made;
  } catch (err) {
    log.warn(`[assistant] memory formation failed: ${truncate(errorMessage(err), 200)}`);
    return [];
  }
}

// ---------- the sweep ----------

let daily: NodeJS.Timeout | null = null;
let first: NodeJS.Timeout | null = null;

function sweep(): void {
  try {
    decay();
    learning.decay();
  } catch (err) {
    log.warn(`[assistant] memory decay failed: ${truncate(errorMessage(err), 200)}`);
  }
}

export function startSweep(): void {
  if (daily) return;
  daily = setInterval(sweep, 24 * 3600_000);
  daily.unref();
  first = setTimeout(sweep, 60_000);
  first.unref();
}

export function stopSweep(): void {
  if (daily) clearInterval(daily);
  if (first) clearTimeout(first);
  daily = null;
  first = null;
}

// The operator reads what it remembers about this person before it starts.
addPromptSection((job, user) => recallBlock(user, job.goal, 1500).text);
