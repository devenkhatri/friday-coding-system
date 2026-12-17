import { describe, it, expect, beforeEach } from 'vitest';
import { one, run, update } from '../db.js';
import { makeJob, makeUser } from '../test/fixtures.js';
import * as goals from './goals.js';
import { operatorPrompt } from './computer/operatorPrompt.js';
import type { AssistantJobRow } from '../db/rows.js';

beforeEach(() => run('DELETE FROM assistant_goals'));

describe('goals', () => {
  it('lists active first, then paused, by priority, soonest deadline, then newest', () => {
    const u = makeUser();
    const late = goals.create(u.id, { title: 'late p2', priority: 2, deadline: '2026-12-01' });
    const soon = goals.create(u.id, { title: 'soon p2', priority: 2, deadline: '2026-11-01' });
    const none = goals.create(u.id, { title: 'none p2', priority: 2 });
    const urgent = goals.create(u.id, { title: 'urgent p1', priority: 1 });
    const paused = goals.update(u.id, goals.create(u.id, { title: 'paused p1', priority: 1 }).id, {
      status: 'paused',
    });
    const done = goals.finish(u.id, goals.create(u.id, { title: 'done p1', priority: 1 }).id);
    expect(goals.list(u.id).map(g => g.id)).toEqual([urgent.id, soon.id, late.id, none.id, paused.id]);
    expect(goals.list(u.id, true).map(g => g.id)).toEqual([urgent.id, soon.id, late.id, none.id, paused.id, done.id]);
  });

  it('breaks a tie on newest update first', () => {
    const u = makeUser();
    const a = goals.create(u.id, { title: 'first' });
    const b = goals.create(u.id, { title: 'second' });
    update('assistant_goals', a.id, { updated_at: '2030-01-01T00:00:00.000Z' });
    expect(goals.list(u.id).map(g => g.id)).toEqual([a.id, b.id]);
  });

  it('only lists the user own goals', () => {
    const a = makeUser();
    const b = makeUser();
    goals.create(a.id, { title: 'mine' });
    expect(goals.list(b.id)).toEqual([]);
  });

  it('validates on create', () => {
    const u = makeUser();
    expect(() => goals.create(u.id, { title: '   ' })).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => goals.create(u.id, { title: 'x', deadline: 'next week' })).toThrow(
      expect.objectContaining({ status: 400 }),
    );
    expect(goals.create(u.id, { title: 'x' }).priority).toBe(2);
    expect(goals.create(u.id, { title: 'x', priority: 9 }).priority).toBe(4);
    expect(goals.create(u.id, { title: 'x', priority: 0 }).priority).toBe(1);
    const g = goals.create(u.id, { title: '  trimmed  ', deadline: '2026-11-01', next_action: ' go ' });
    expect(g).toMatchObject({ title: 'trimmed', deadline: '2026-11-01', next_action: 'go', status: 'active' });
  });

  it('updates, finishes and reopens a goal, and refuses another user', () => {
    const u = makeUser();
    const other = makeUser();
    const g = goals.create(u.id, { title: 'ship invoices', deadline: '2026-11-01' });
    const up = goals.update(u.id, g.id, { next_action: 'write the migration', deadline: null, priority: 1 });
    expect(up).toMatchObject({ next_action: 'write the migration', deadline: null, priority: 1 });
    expect(() => goals.update(other.id, g.id, { notes: 'x' })).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => goals.finish(other.id, g.id)).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => goals.update(u.id, 99999, {})).toThrow(expect.objectContaining({ status: 404 }));
    const done = goals.finish(u.id, g.id);
    expect(done.status).toBe('done');
    expect(done.finished_at).toBeTruthy();
    expect(goals.update(u.id, g.id, { status: 'active' }).finished_at).toBeNull();
  });

  it('matches active goals that share enough words, best first, up to k', () => {
    const u = makeUser();
    const a = goals.create(u.id, { title: 'Ship the invoices feature' });
    goals.create(u.id, { title: 'Plan the holiday' });
    const paused = goals.create(u.id, { title: 'Ship the invoices export' });
    goals.update(u.id, paused.id, { status: 'paused' });
    const m = goals.matching(u.id, 'open the invoices feature and ship it');
    expect(m.map(g => g.id)).toEqual([a.id]);
    expect(goals.matching(u.id, 'walk a dog outside')).toEqual([]);
    expect(goals.matching(u.id, 'ship invoices feature', 0)).toEqual([]);
  });

  it('writes the snapshot line, capped at eight goals', () => {
    const u = makeUser();
    expect(goals.goalsLine(u.id)).toBe('');
    const a = goals.create(u.id, { title: 'A', priority: 1, deadline: '2026-11-01', next_action: 'start' });
    const b = goals.create(u.id, { title: 'B' });
    expect(goals.goalsLine(u.id)).toBe(`Goals: #${a.id} [P1] A (by 2026-11-01) - next: start; #${b.id} [P2] B`);
    for (let i = 0; i < 9; i++) goals.create(u.id, { title: `extra ${i}`, priority: 3 });
    expect(goals.goalsLine(u.id).split('; ')).toHaveLength(8);
    goals.finish(u.id, a.id);
    expect(goals.goalsLine(u.id)).not.toContain('A (by');
  });

  it('builds the operator section only when a goal matches', () => {
    const u = makeUser();
    expect(goals.promptSection(u, 'ship the invoices feature')).toBe('');
    const g = goals.create(u.id, {
      title: 'Ship the invoices feature',
      next_action: 'write the migration',
      notes: 'n'.repeat(400),
    });
    const text = goals.promptSection(u, 'ship the invoices feature now');
    expect(text.startsWith('## Active goals this may serve\n')).toBe(true);
    expect(text).toContain(
      `#${g.id} Ship the invoices feature - next: write the migration\n  ${'n'.repeat(300)} ...[truncated]`,
    );
  });

  it('reaches the operator prompt through the registered section', () => {
    const u = makeUser();
    goals.create(u.id, { title: 'Ship the invoices feature' });
    const job = makeJob(u.id, { goal: 'ship the invoices feature' });
    const row = one<AssistantJobRow>('SELECT * FROM assistant_jobs WHERE id = ?', job.id)!;
    expect(operatorPrompt(row, { id: u.id, name: u.name })).toContain('## Active goals this may serve');
  });
});
