import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import type { AssistantGoal, AssistantMemory } from '@friday/shared';
import { run } from '../db.js';
import { makeUser, startTestApp } from '../test/fixtures.js';
import { memoriesRouter } from './memories.js';
import * as assistantMemory from '../services/assistantMemory.js';
import * as goals from '../services/goals.js';

const app = await startTestApp(memoriesRouter);
afterAll(() => app.close());
beforeEach(() => run('DELETE FROM assistant_memories'));

const json = { 'content-type': 'application/json' };
const listFor = async (userId: number) =>
  ((await (await app.fetchAs(userId, '/api/assistant/memories')).json()) as { memories: AssistantMemory[] }).memories;

describe('assistant memory routes', () => {
  it('lists, creates and forgets', async () => {
    const u = makeUser();
    const created = await app.fetchAs(u.id, '/api/assistant/memories', {
      method: 'POST',
      headers: json,
      body: JSON.stringify({ text: 'Prefers tea', kind: 'preference' }),
    });
    expect(created.status).toBe(200);
    const { memory } = (await created.json()) as { memory: AssistantMemory };
    expect(memory).toMatchObject({ text: 'Prefers tea', kind: 'preference', source: 'human', user_id: u.id });
    expect((await listFor(u.id)).map(m => m.id)).toEqual([memory.id]);

    const gone = await app.fetchAs(u.id, `/api/assistant/memories/${memory.id}`, { method: 'DELETE' });
    expect(gone.status).toBe(200);
    expect(((await gone.json()) as { memory: AssistantMemory }).memory.status).toBe('retired');
    expect((await listFor(u.id))[0].status).toBe('retired');
  });

  it('refuses an empty text or a bad kind', async () => {
    const u = makeUser();
    for (const body of [{ text: '  ' }, { text: 'x', kind: 'whim' }]) {
      const res = await app.fetchAs(u.id, '/api/assistant/memories', {
        method: 'POST',
        headers: json,
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(400);
    }
  });

  it('is a 404 for another user memory, and leaves it active', async () => {
    const mine = makeUser();
    const theirs = makeUser();
    const m = assistantMemory.remember(theirs.id, 'Not yours');
    const res = await app.fetchAs(mine.id, `/api/assistant/memories/${m.id}`, { method: 'DELETE' });
    expect(res.status).toBe(404);
    expect(assistantMemory.list(theirs.id)).toHaveLength(1);
  });
});

describe('assistant goal routes', () => {
  beforeEach(() => run('DELETE FROM assistant_goals'));
  const send = (userId: number, path: string, method: string, body?: unknown) =>
    app.fetchAs(userId, `/api/assistant/goals${path}`, {
      method,
      headers: json,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  it('creates, patches and lists goals, done ones included', async () => {
    const u = makeUser();
    const created = await send(u.id, '', 'POST', { title: ' Ship invoices ', priority: 1, deadline: '2026-11-01' });
    expect(created.status).toBe(200);
    const { goal } = (await created.json()) as { goal: AssistantGoal };
    expect(goal).toMatchObject({ title: 'Ship invoices', priority: 1, deadline: '2026-11-01', status: 'active' });

    const patched = await send(u.id, `/${goal.id}`, 'PATCH', { next_action: 'write the migration' });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { goal: AssistantGoal }).goal).toMatchObject({
      next_action: 'write the migration',
      deadline: '2026-11-01',
    });

    await send(u.id, `/${goal.id}`, 'PATCH', { status: 'done' });
    const listed = (await (await send(u.id, '', 'GET')).json()) as { goals: AssistantGoal[] };
    expect(listed.goals.map(g => [g.id, g.status])).toEqual([[goal.id, 'done']]);

    const cleared = await send(u.id, `/${goal.id}`, 'PATCH', { deadline: null });
    expect(((await cleared.json()) as { goal: AssistantGoal }).goal.deadline).toBeNull();
  });

  it('refuses bad bodies', async () => {
    const u = makeUser();
    for (const body of [{ title: ' ' }, { title: 'x', priority: 5 }, { title: 'x', deadline: 'soon' }]) {
      expect((await send(u.id, '', 'POST', body)).status).toBe(400);
    }
    const g = goals.create(u.id, { title: 'x' });
    expect((await send(u.id, `/${g.id}`, 'PATCH', { status: 'finished' })).status).toBe(400);
  });

  it('patches a valid deadline and refuses an impossible date', async () => {
    const u = makeUser();
    const g = goals.create(u.id, { title: 'x' });
    const ok = await send(u.id, `/${g.id}`, 'PATCH', { deadline: '2026-12-24' });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { goal: AssistantGoal }).goal.deadline).toBe('2026-12-24');
    expect((await send(u.id, `/${g.id}`, 'PATCH', { deadline: '2026-02-31' })).status).toBe(400);
    expect((await send(u.id, '', 'POST', { title: 'y', deadline: '2026-02-31' })).status).toBe(400);
    expect(goals.list(u.id)[0].deadline).toBe('2026-12-24');
  });

  it('is a 404 to patch another user goal', async () => {
    const mine = makeUser();
    const theirs = makeUser();
    const g = goals.create(theirs.id, { title: 'Not yours' });
    expect((await send(mine.id, `/${g.id}`, 'PATCH', { status: 'done' })).status).toBe(404);
    expect(goals.list(theirs.id)).toHaveLength(1);
    expect(((await (await send(mine.id, '', 'GET')).json()) as { goals: AssistantGoal[] }).goals).toEqual([]);
  });
});
