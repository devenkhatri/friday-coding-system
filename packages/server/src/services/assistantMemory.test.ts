import { describe, it, expect, beforeEach, vi } from 'vitest';
import { insert, one, run, update } from '../db.js';
import type { AssistantMemoryRow } from '../db/rows.js';
import { makeUser } from '../test/fixtures.js';
import type { ClaudeResult } from './claude.js';
import { tokenize } from './learning/types.js';

const runClaude = vi.fn();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: vi.fn(),
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
}));

const mem = await import('./assistantMemory.js');

function reply(text: string) {
  runClaude.mockReturnValueOnce({
    promise: Promise.resolve({ ok: true, resultText: text, costUsd: 0 } as ClaudeResult),
    cancel: vi.fn(),
  });
}

const row = (id: number) => one<AssistantMemoryRow>('SELECT * FROM assistant_memories WHERE id = ?', id)!;
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

// A memory written straight to the table, with whatever importance and age a case needs.
function seedMemory(userId: number, text: string, patch: Partial<AssistantMemoryRow> = {}): number {
  const now = new Date().toISOString();
  const id = insert('assistant_memories', {
    user_id: userId,
    kind: 'fact',
    text,
    keywords: JSON.stringify([...tokenize(text)]),
    importance: 0.8,
    source: 'human',
    created_at: now,
    updated_at: now,
  });
  update('assistant_memories', id, patch);
  return id;
}

beforeEach(() => {
  runClaude.mockReset();
  run('DELETE FROM assistant_memories');
});

describe('score', () => {
  const now = new Date();
  it('ranks a keyword match above importance alone', () => {
    const u = makeUser();
    const match = mem.remember(u.id, 'The invoices live in the D drive Finance folder');
    const other = mem.remember(u.id, 'Prefers dark mode everywhere');
    update('assistant_memories', other.id, { importance: 0.9 });
    const tokens = tokenize('where are the invoices in the finance folder');
    const byId = new Map(mem.list(u.id).map(m => [m.id, m]));
    expect(mem.score(byId.get(match.id)!, tokens, now)).toBeGreaterThan(mem.score(byId.get(other.id)!, tokens, now));
  });

  it('ranks a recent memory above a stale one at equal match', () => {
    const u = makeUser();
    const fresh = seedMemory(u.id, 'Backups go to the NAS', { last_used_at: daysAgo(1) });
    const stale = seedMemory(u.id, 'Backups go to the NAS', { last_used_at: daysAgo(200) });
    const tokens = tokenize('backups nas');
    const byId = new Map(mem.list(u.id).map(m => [m.id, m]));
    expect(mem.score(byId.get(fresh)!, tokens, now)).toBeGreaterThan(mem.score(byId.get(stale)!, tokens, now));
  });
});

describe('recall and recallBlock', () => {
  it('recalls by overlap: an important unrelated memory stays out, a related low-importance one is in', () => {
    const u = makeUser();
    seedMemory(u.id, 'Prefers dark mode everywhere', { importance: 0.85 });
    seedMemory(u.id, 'Quarterly invoices are filed under Finance', { importance: 0.2 });
    expect(mem.recall(u.id, 'where are the invoices', 1000).map(m => m.text)).toEqual([
      'Quarterly invoices are filed under Finance',
    ]);
  });

  it('admits at most two 0.9+ memories without any overlap', () => {
    const u = makeUser();
    for (const t of ['Alpha zebra', 'Bravo yak', 'Charlie xerus']) seedMemory(u.id, t, { importance: 0.95 });
    expect(mem.recall(u.id, 'something else entirely', 1000)).toHaveLength(2);
  });

  it('skips an entry that does not fit the budget and keeps filling with smaller ones', () => {
    const u = makeUser();
    seedMemory(u.id, 'invoices ' + 'long '.repeat(20), { importance: 0.9 });
    seedMemory(u.id, 'invoices short note', { importance: 0.5 });
    const got = mem.recall(u.id, 'invoices', 40);
    expect(got.map(m => m.text)).toEqual(['invoices short note']);
    expect(mem.recall(u.id, 'invoices', 0)).toHaveLength(0);
  });

  it('never returns more than twelve', () => {
    const u = makeUser();
    for (let i = 0; i < 15; i++) seedMemory(u.id, `Fact number ${i} about the project`, { importance: 0.9 });
    expect(mem.recall(u.id, 'project', 100_000)).toHaveLength(12);
  });

  it('renders a heading and one line per memory, and nothing when there is none', () => {
    const u = makeUser();
    expect(mem.recallBlock({ id: u.id, name: 'Jwal' }, 'anything', 600)).toEqual({ text: '', ids: [] });
    const m = mem.remember(u.id, 'Prefers PDFs over Word', 'preference');
    const block = mem.recallBlock({ id: u.id, name: 'Jwal' }, 'pdfs', 600);
    expect(block.ids).toEqual([m.id]);
    expect(block.text).toBe(`## What you remember about Jwal\n- [M${m.id}] (preference) Prefers PDFs over Word`);
  });

  it('keeps one person memories from another', () => {
    const a = makeUser();
    const b = makeUser();
    mem.remember(a.id, 'Secret handshake is a wave');
    expect(mem.recall(b.id, 'handshake wave', 600)).toEqual([]);
  });
});

describe('touch, remember and forget', () => {
  it('touch counts a use and stamps last_used_at', () => {
    const u = makeUser();
    const m = mem.remember(u.id, 'Uses Chrome for work');
    mem.touch([m.id, 99999]);
    expect(row(m.id).times_used).toBe(1);
    expect(row(m.id).last_used_at).not.toBeNull();
  });

  it('remember stores a human memory and bumps a duplicate instead of adding one', () => {
    const u = makeUser();
    const a = mem.remember(u.id, 'My accountant is called Priya Shah');
    expect(a).toMatchObject({ source: 'human', importance: 0.8, confidence: 0.9, kind: 'fact' });
    expect(a.keywords.length).toBeGreaterThan(0);
    const again = mem.remember(u.id, 'my accountant is called Priya Shah');
    expect(again.id).toBe(a.id);
    expect(again.importance).toBeCloseTo(0.9);
    expect(again.times_used).toBe(1);
    expect(mem.list(u.id)).toHaveLength(1);
    expect(() => mem.remember(u.id, '   ')).toThrow(/remember/);
  });

  it('forget retires one memory, and a missing or foreign id is a 404', () => {
    const u = makeUser();
    const other = makeUser();
    const m = mem.remember(u.id, 'Likes short answers');
    expect(() => mem.forget(other.id, m.id)).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => mem.forget(u.id, 99999)).toThrow(expect.objectContaining({ status: 404 }));
    expect(mem.forget(u.id, m.id).status).toBe('retired');
    expect(mem.list(u.id)).toHaveLength(0);
    expect(mem.list(u.id, true)).toHaveLength(1);
  });
});

describe('decay', () => {
  it('lowers importance 0.05 per full 30 idle days, retires below 0.15, and spares human memories', () => {
    const u = makeUser();
    const old = { created_at: daysAgo(65), updated_at: daysAgo(65) };
    const slow = seedMemory(u.id, 'Slowly fading thing', { ...old, source: 'job', importance: 0.5 });
    const dying = seedMemory(u.id, 'Nearly gone thing', { ...old, source: 'turn', importance: 0.18 });
    const human = seedMemory(u.id, 'Written by a person', { ...old, importance: 0.18 });
    const young = seedMemory(u.id, 'Recent thing', { source: 'job', importance: 0.5 });
    const usedLately = seedMemory(u.id, 'Used lately', {
      ...old,
      source: 'job',
      importance: 0.5,
      last_used_at: daysAgo(3),
    });
    expect(mem.decay()).toBe(1);
    expect(row(slow).importance).toBeCloseTo(0.4);
    expect(row(slow).status).toBe('active');
    expect(row(dying).status).toBe('retired');
    expect(row(human)).toMatchObject({ importance: 0.18, status: 'active' });
    expect(row(young).importance).toBe(0.5);
    expect(row(usedLately).importance).toBe(0.5);
    // Charged once: a second run the same day changes nothing.
    expect(mem.decay()).toBe(0);
    expect(row(slow).importance).toBeCloseTo(0.4);
  });
});

describe('parseMemories', () => {
  it('drops a bad kind and empty text, clamps importance, and caps at eight', () => {
    const items = [
      { kind: 'fact', text: 'ok', keywords: ['a'], importance: 7 },
      { kind: 'nonsense', text: 'bad kind', importance: 0.5 },
      { kind: 'fact', text: '   ', importance: 0.5 },
      { kind: 'episode', text: 'low', importance: -3 },
      ...Array.from({ length: 10 }, (_, i) => ({ kind: 'fact', text: `many ${i}` })),
    ];
    const out = mem.parseMemories(`blah\nFRIDAY_MEMORIES ${JSON.stringify({ memories: items })}`);
    expect(out).toHaveLength(8);
    expect(out[0]).toEqual({ kind: 'fact', text: 'ok', keywords: ['a'], importance: 1 });
    expect(out[1]).toMatchObject({ kind: 'episode', importance: 0.1 });
    expect(mem.parseMemories('no marker here')).toEqual([]);
    expect(mem.parseMemories(undefined)).toEqual([]);
  });
});

describe('form', () => {
  const user = () => {
    const u = makeUser({ name: 'Jwal' });
    return { id: u.id, name: 'Jwal' };
  };

  it('inserts new memories, bumps a duplicate, and shows the prompt what is already known', async () => {
    const u = user();
    const known = mem.remember(u.id, 'The invoices folder is on the D drive', 'fact');
    reply(
      `FRIDAY_MEMORIES ${JSON.stringify({
        memories: [
          { kind: 'fact', text: 'The invoices folder is on the D drive', keywords: ['invoices'], importance: 0.6 },
          { kind: 'preference', text: 'Wants summaries in two sentences', keywords: ['summaries'], importance: 0.7 },
          {
            kind: 'relationship',
            text: 'Priya is the accountant who reads the invoices',
            keywords: ['priya'],
            importance: 0.5,
          },
        ],
      })}`,
    );
    const made = await mem.form(u, { source: 'turn', sourceId: 7, transcript: 'user: hello' });
    expect(made).toHaveLength(3);
    expect(mem.list(u.id)).toHaveLength(3);
    expect(row(known.id).importance).toBeCloseTo(0.9);
    expect(row(known.id).times_used).toBe(1);
    const created = made.filter(m => m.id !== known.id);
    expect(created.map(m => m.source)).toEqual(['turn', 'turn']);
    expect(created[0]).toMatchObject({ source_id: 7, confidence: 0.6, importance: 0.7 });
    expect(created[0].keywords).toContain('summaries');
    const call = runClaude.mock.calls[0][0];
    expect(call.allowedTools).toEqual([]);
    expect(call.maxTurns).toBe(1);
    expect(String(call.prompt)).toContain(`[M${known.id}] (fact) The invoices folder is on the D drive`);
    expect(String(call.prompt)).toContain('a conversation with Friday');
  });

  it('redacts secrets from the transcript before the prompt is built', async () => {
    const u = user();
    reply('Nothing.');
    const token = 'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8';
    await mem.form(u, { source: 'turn', sourceId: 1, transcript: `user: my token is ${token}` });
    expect(String(runClaude.mock.calls[0][0].prompt)).not.toContain(token);
  });

  it('yields nothing for a reply with no marker, and nothing when Claude throws', async () => {
    const u = user();
    reply('Nothing worth keeping.');
    expect(await mem.form(u, { source: 'job', sourceId: 1, transcript: 'x' })).toEqual([]);
    runClaude.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    expect(await mem.form(u, { source: 'job', sourceId: 1, transcript: 'x' })).toEqual([]);
    expect(mem.list(u.id)).toHaveLength(0);
  });
});

describe('startSweep', () => {
  it('is guarded against a double start and stops cleanly', () => {
    vi.useFakeTimers();
    try {
      const spy = vi.spyOn(globalThis, 'setInterval');
      mem.startSweep();
      mem.startSweep();
      expect(spy).toHaveBeenCalledTimes(1);
      mem.stopSweep();
      mem.startSweep();
      expect(spy).toHaveBeenCalledTimes(2);
      mem.stopSweep();
      spy.mockRestore();
    } finally {
      vi.useRealTimers();
    }
  });
});
