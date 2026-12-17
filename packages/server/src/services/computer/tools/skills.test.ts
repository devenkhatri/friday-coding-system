import { beforeEach, describe, expect, it } from 'vitest';
import { insert, run } from '../../../db.js';
import { makeUser } from '../../../test/fixtures.js';
import { install, job } from '../../../test/computerTools.js';
import { get } from '../registry.js';

beforeEach(() => {
  install();
  run('DELETE FROM skill_versions');
  run('DELETE FROM skills');
});

function seed(userId: number, name: string, description: string, body: string, keywords: string[] = []): void {
  const now = new Date().toISOString();
  insert('skills', {
    user_id: userId,
    name,
    description,
    keywords: JSON.stringify(keywords),
    body,
    created_at: now,
    updated_at: now,
  });
}

const callAs = async (userId: number, input: Record<string, unknown>) => {
  const tool = get('skills.load')!;
  return tool.run(tool.input.parse(input), { ...job(), userId });
};

describe('skills.load', () => {
  it('is registered as a low-risk tool', () => {
    expect(get('skills.load')?.risk).toBe('low');
  });

  it('loads a skill by its name, ignoring case', async () => {
    const u = makeUser();
    seed(u.id, 'Rename files', 'bulk rename', '1. List.\n2. Rename.');
    expect((await callAs(u.id, { name: 'RENAME FILES' })).text).toBe('1. List.\n2. Rename.');
  });

  it('falls back to the best match for the text', async () => {
    const u = makeUser();
    seed(u.id, 'Rename files', 'bulk rename of many files', '1. Rename.', ['rename']);
    seed(u.id, 'Send mail', 'compose an email', '1. Mail.', ['outlook']);
    expect((await callAs(u.id, { name: 'rename many files' })).text).toBe('1. Rename.');
  });

  it('says so when nothing fits, and never reads another user skills', async () => {
    const u = makeUser();
    seed(makeUser().id, 'Rename files', 'bulk rename', '1. Theirs.');
    expect((await callAs(u.id, { name: 'Rename files' })).text).toBe('No skill named like "Rename files".');
  });
});
