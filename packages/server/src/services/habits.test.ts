import { describe, it, expect, beforeEach, vi } from 'vitest';
import { insert, run } from '../db.js';
import { nowIso } from '../util.js';
import type { ClaudeResult } from './claude.js';
import * as learning from './learning.js';

const runClaude = vi.fn();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: vi.fn(),
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
}));

const habits = await import('./habits.js');

function reply(text: string) {
  runClaude.mockReturnValueOnce({
    promise: Promise.resolve({ ok: true, resultText: text, costUsd: 0 } as ClaudeResult),
    cancel: vi.fn(),
  });
}

let seq = 0;
function seedUser() {
  return insert('users', {
    email: `h${++seq}@x.io`,
    name: 'Jwal',
    role: 'owner',
    password_hash: null,
    avatar_color: '#000',
    created_at: nowIso(),
  });
}

beforeEach(() => {
  runClaude.mockReset();
  for (const t of ['assistant_corrections', 'lessons', 'tasks', 'labels', 'projects']) run(`DELETE FROM ${t}`);
});

describe('habit learning', () => {
  it('turns a correction into an assistant lesson for that person only, injected into the brain prompt', async () => {
    const me = seedUser();
    const other = seedUser();
    habits.recordCorrection(me, 1, 'open the auth thing', 'Opened #3 Add search box', 'the OAuth login task, #5');
    reply(
      `FRIDAY_HABITS {"lessons":[{"correction_id":${habits.listCorrections(me)[0].id},"situation":"says 'the auth thing'","rule":"Treat it as the OAuth login task.","keywords":["auth","oauth","login"],"confidence":0.7}]}`,
    );
    const made = await habits.reflect({ id: me, name: 'Jwal' });
    expect(made).toHaveLength(1);
    expect(made[0].tier).toBe('assistant');
    expect(made[0].scope.user_id).toBe(me);
    expect(learning.assistantLessons(me)).toHaveLength(1);
    expect(learning.assistantLessons(other)).toHaveLength(0);
    expect(habits.listCorrections(me)[0].reflected).toBe(1);
    expect(habits.listCorrections(me)[0].lesson_id).toBe(made[0].id);

    const block = habits.lessonsBlock({ id: me, name: 'Jwal' });
    expect(block.ids).toEqual([made[0].id]);
    expect(block.text).toMatch(/learned about Jwal/);
    expect(block.text).toMatch(/the auth thing/);
    // The prompt the learner saw carried the correction.
    expect(String(runClaude.mock.calls[0][0].prompt)).toMatch(/Friday did: Opened #3/);
  });

  it('never lets assistant lessons into a stage prompt', () => {
    const me = seedUser();
    const p = insert('projects', { name: 'P', dir: 'p-h', created_by: me, created_at: nowIso() });
    learning.upsertLesson(null, {
      tier: 'assistant',
      situation: 'says push it',
      rule: 'move to ready',
      scope: { keywords: ['push'], user_id: me },
      confidence: 0.9,
    });
    learning.upsertLesson(p, {
      tier: 'project',
      situation: 'pushing a branch',
      rule: 'rebase first',
      scope: { keywords: ['push'] },
      confidence: 0.9,
    });
    const picked = learning.selectLessons({
      project_id: p,
      stage_id: 'implement',
      workflow_name: 'Feature',
      text: 'push the branch',
    });
    expect(picked.map(l => l.tier)).toEqual(['project']);
  });

  it('reinforces lessons that preceded a clean turn and demotes one that gets corrected again', () => {
    const me = seedUser();
    const l = learning.upsertLesson(null, {
      tier: 'assistant',
      situation: "says 'the auth thing'",
      rule: 'OAuth task',
      scope: { keywords: ['auth'], user_id: me },
      confidence: 0.6,
      fingerprint: habits.habitFingerprint('the OAuth login task'),
    });
    habits.reinforce([l.id]);
    expect(learning.getLesson(l.id)!.confidence).toBeCloseTo(0.63, 5);
    expect(learning.getLesson(l.id)!.times_helped).toBe(1);
    habits.recordCorrection(me, 1, 'the auth thing', 'Opened #9', 'the OAuth login task');
    expect(learning.getLesson(l.id)!.times_failed).toBe(1);
    expect(learning.getLesson(l.id)!.confidence).toBeCloseTo(0.48, 5);
  });

  it('builds the vocabulary from projects, tasks, labels and confirmed keywords', () => {
    const me = seedUser();
    const p = insert('projects', { name: 'Friday AI', dir: 'p-v', created_by: me, created_at: nowIso() });
    insert('tasks', {
      project_id: p,
      title: 'Fix OAuth redirect',
      description: '',
      status: 'backlog',
      priority: 'P2',
      position: 1,
      created_at: nowIso(),
    });
    insert('labels', { project_id: p, name: 'backend', color: '#000' });
    learning.upsertLesson(null, {
      tier: 'assistant',
      situation: 's',
      rule: 'r',
      scope: { keywords: ['whiteboard', 'ab'], user_id: me },
    });
    const words = habits.vocabulary(me, p);
    for (const w of ['Friday AI', 'Fix OAuth redirect', 'backend', 'whiteboard', 'Friday']) expect(words).toContain(w);
    expect(words).not.toContain('ab');
  });

  it('adds the static domain lexicon so board and action words survive transcription', () => {
    const me = seedUser();
    const words = habits.vocabulary(me, null);
    for (const w of [
      'backlog',
      'retry',
      'approve',
      'reopen',
      'confirm',
      'discard',
      'P0',
      'P1',
      'P2',
      'P3',
      'Generate with AI',
      'Improve with AI',
    ])
      expect(words).toContain(w);
  });

  it('keeps real names ahead of the lexicon when the list runs past the cap', () => {
    const me = seedUser();
    const p = insert('projects', { name: 'Vocab project', dir: 'p-vocab', created_by: me, created_at: nowIso() });
    for (let i = 0; i < 160; i++) insert('labels', { project_id: p, name: `label-${i}`, color: '#000' });
    const words = habits.vocabulary(me, p);
    // 1 project name + 160 labels are already past the 150-word cap on their
    // own, so the static lexicon (backlog, etc.) is crowded out entirely:
    // real names win every slot.
    expect(words).toHaveLength(150);
    expect(words.every(w => w === 'Vocab project' || /^label-\d+$/.test(w))).toBe(true);
    expect(words).not.toContain('backlog');
  });
});
