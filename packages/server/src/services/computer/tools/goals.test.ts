import { beforeEach, describe, expect, it } from 'vitest';
import { run } from '../../../db.js';
import { makeUser } from '../../../test/fixtures.js';
import { get } from '../registry.js';
import { install, job } from '../../../test/computerTools.js';
import * as goals from '../../goals.js';

beforeEach(() => {
  install();
  run('DELETE FROM assistant_goals');
});

const callAs = async (userId: number, input: Record<string, unknown>) => {
  const tool = get('goals.update')!;
  return tool.run(tool.input.parse(input), { ...job(), userId });
};

describe('goals.update', () => {
  it('is registered as a medium-risk tool', () => {
    expect(get('goals.update')?.risk).toBe('medium');
  });

  it('updates the goal of the job user', async () => {
    const u = makeUser();
    const g = goals.create(u.id, { title: 'Ship invoices' });
    const out = await callAs(u.id, { goal_id: g.id, next_action: 'send the PR', status: 'paused' });
    expect(out.text).toBe(`Goal #${g.id} updated.`);
    expect(goals.list(u.id)[0]).toMatchObject({ next_action: 'send the PR', status: 'paused' });
  });

  it('refuses a goal that belongs to another user', async () => {
    const u = makeUser();
    const other = makeUser();
    const g = goals.create(other.id, { title: 'Theirs' });
    await expect(callAs(u.id, { goal_id: g.id, notes: 'x' })).rejects.toMatchObject({ status: 404 });
    expect(goals.list(other.id)[0].notes).toBe('');
  });
});
