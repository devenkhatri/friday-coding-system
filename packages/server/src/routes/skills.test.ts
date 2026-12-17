import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import type { Skill, SkillProposal, SkillVersion } from '@friday/shared';
import { insert, run } from '../db.js';
import { makeUser, startTestApp } from '../test/fixtures.js';
import { memoriesRouter } from './memories.js';

const app = await startTestApp(memoriesRouter);
afterAll(() => app.close());

const json = { 'content-type': 'application/json' };
const now = new Date().toISOString();

// An accepted skill at version 1, and optionally a proposed version 2 on it.
function seedSkill(userId: number, proposed = false): { skillId: number; versionId: number | null } {
  const skillId = insert('skills', {
    user_id: userId,
    name: 'Rename files',
    description: 'bulk',
    body: '1. Old.',
    created_at: now,
    updated_at: now,
  });
  insert('skill_versions', { skill_id: skillId, version: 1, body: '1. Old.', status: 'accepted', created_at: now });
  const versionId = proposed
    ? insert('skill_versions', { skill_id: skillId, version: 2, body: '1. New.', created_at: now })
    : null;
  return { skillId, versionId };
}

const post = (userId: number, url: string) => app.fetchAs(userId, url, { method: 'POST' });

beforeEach(() => {
  run('DELETE FROM skill_versions');
  run('DELETE FROM skills');
});

describe('skill routes', () => {
  it('lists skills with proposals, and the versions of one', async () => {
    const u = makeUser();
    const { skillId, versionId } = seedSkill(u.id, true);
    const body = (await (await app.fetchAs(u.id, '/api/assistant/skills')).json()) as {
      skills: Skill[];
      proposals: SkillProposal[];
    };
    expect(body.skills.map(s => s.id)).toEqual([skillId]);
    expect(body.proposals.map(p => p.version.id)).toEqual([versionId]);
    const v = (await (await app.fetchAs(u.id, `/api/assistant/skills/${skillId}/versions`)).json()) as {
      versions: SkillVersion[];
    };
    expect(v.versions.map(x => x.version)).toEqual([2, 1]);
  });

  it('accepts and rejects a proposal', async () => {
    const u = makeUser();
    const { skillId, versionId } = seedSkill(u.id, true);
    const res = await post(u.id, `/api/assistant/skills/${skillId}/versions/${versionId}/accept`);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { skill: Skill }).skill).toMatchObject({ version: 2, body: '1. New.' });
    const again = await post(u.id, `/api/assistant/skills/${skillId}/versions/${versionId}/accept`);
    expect(again.status).toBe(409);

    const second = seedSkill(u.id, true);
    const rej = await post(u.id, `/api/assistant/skills/${second.skillId}/versions/${second.versionId}/reject`);
    expect(rej.status).toBe(200);
    expect(await rej.json()).toEqual({ ok: true });
  });

  it('is a 404 for another user version, skill and versions list', async () => {
    const mine = makeUser();
    const theirs = makeUser();
    const { skillId, versionId } = seedSkill(theirs.id, true);
    expect((await post(mine.id, `/api/assistant/skills/${skillId}/versions/${versionId}/accept`)).status).toBe(404);
    expect((await post(mine.id, `/api/assistant/skills/${skillId}/versions/${versionId}/reject`)).status).toBe(404);
    expect((await app.fetchAs(mine.id, `/api/assistant/skills/${skillId}/versions`)).status).toBe(404);
    const patch = await app.fetchAs(mine.id, `/api/assistant/skills/${skillId}`, {
      method: 'PATCH',
      headers: json,
      body: JSON.stringify({ status: 'retired' }),
    });
    expect(patch.status).toBe(404);
    const mineList = (await (await app.fetchAs(mine.id, '/api/assistant/skills')).json()) as {
      skills: Skill[];
      proposals: SkillProposal[];
    };
    expect(mineList).toEqual({ skills: [], proposals: [] });
  });

  it('edits a skill, recording a human version for a body change, and validates', async () => {
    const u = makeUser();
    const { skillId } = seedSkill(u.id);
    const patch = (body: unknown) =>
      app.fetchAs(u.id, `/api/assistant/skills/${skillId}`, {
        method: 'PATCH',
        headers: json,
        body: JSON.stringify(body),
      });
    const ok = await patch({ body: '1. Mine.', status: 'retired' });
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { skill: Skill }).skill).toMatchObject({
      version: 2,
      body: '1. Mine.',
      status: 'retired',
    });
    expect((await patch({ status: 'sleeping' })).status).toBe(400);
    expect((await patch({ body: '  ' })).status).toBe(400);
  });

  it('reads and writes the auto-accept setting per user', async () => {
    const u = makeUser();
    const other = makeUser();
    const read = async (id: number) =>
      (await (await app.fetchAs(id, '/api/assistant/skills/settings')).json()) as { auto_accept: boolean };
    expect(await read(u.id)).toEqual({ auto_accept: false });
    const put = await app.fetchAs(u.id, '/api/assistant/skills/settings', {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ auto_accept: true }),
    });
    expect(await put.json()).toEqual({ auto_accept: true });
    expect(await read(u.id)).toEqual({ auto_accept: true });
    expect(await read(other.id)).toEqual({ auto_accept: false });
    const bad = await app.fetchAs(u.id, '/api/assistant/skills/settings', {
      method: 'PUT',
      headers: json,
      body: JSON.stringify({ auto_accept: 'yes' }),
    });
    expect(bad.status).toBe(400);
  });
});

describe('skill route ids', () => {
  it('is a 404 when the version belongs to another skill than :id', async () => {
    const u = makeUser();
    const a = seedSkill(u.id, true);
    const b = seedSkill(u.id);
    expect((await post(u.id, `/api/assistant/skills/${b.skillId}/versions/${a.versionId}/accept`)).status).toBe(404);
    expect((await post(u.id, `/api/assistant/skills/${b.skillId}/versions/${a.versionId}/reject`)).status).toBe(404);
    expect((await post(u.id, `/api/assistant/skills/${a.skillId}/versions/${a.versionId}/accept`)).status).toBe(200);
  });
});
