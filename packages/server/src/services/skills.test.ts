import { describe, it, expect, beforeEach, vi } from 'vitest';
import { insert, one, run, update } from '../db.js';
import type { AssistantJobRow, SkillVersionRow } from '../db/rows.js';
import { bus } from '../sse.js';
import { makeJob, makeUser } from '../test/fixtures.js';
import type { ClaudeResult } from './claude.js';
import { operatorPrompt } from './computer/operatorPrompt.js';

const runClaude = vi.fn();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: vi.fn(),
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
}));

const skills = await import('./skills.js');

function reply(text: string) {
  runClaude.mockReturnValueOnce({
    promise: Promise.resolve({ ok: true, resultText: text, costUsd: 0 } as ClaudeResult),
    cancel: vi.fn(),
  });
}

const marker = (o: Record<string, unknown>) => `Here.\n${skills.MARKER} ${JSON.stringify(o)}`;
const jobRow = (id: number) => one<AssistantJobRow>('SELECT * FROM assistant_jobs WHERE id = ?', id)!;
const versionRow = (id: number) => one<SkillVersionRow>('SELECT * FROM skill_versions WHERE id = ?', id)!;

// An accepted skill, written straight to the tables.
function seedSkill(userId: number, name: string, description: string, keywords: string[] = [], body = '1. Do it.') {
  const now = new Date().toISOString();
  const id = insert('skills', {
    user_id: userId,
    name,
    description,
    keywords: JSON.stringify(keywords),
    body,
    created_at: now,
    updated_at: now,
  });
  insert('skill_versions', {
    skill_id: id,
    version: 1,
    body,
    source: 'learner',
    status: 'accepted',
    created_at: now,
    decided_at: now,
  });
  return id;
}

// A finished job with n allowed tool calls.
function finishedJob(
  userId: number,
  n: number,
  opts: { status?: string; skills_used?: number[]; goal?: string } = {},
): AssistantJobRow {
  const { id } = makeJob(userId, { goal: opts.goal ?? 'rename the files in Downloads', status: opts.status ?? 'done' });
  update('assistant_jobs', id, { summary: 'Renamed them', skills_used: JSON.stringify(opts.skills_used ?? []) });
  for (let i = 0; i < n; i++)
    insert('tool_executions', {
      job_id: id,
      tool: 'fs.list',
      risk: 'low',
      decision: 'allow',
      input: '{"path":"C:/Downloads"}',
      output: 'a.txt',
      ok: 1,
      created_at: new Date().toISOString(),
    });
  return jobRow(id);
}

beforeEach(() => {
  runClaude.mockReset();
  run('DELETE FROM skill_versions');
  run('DELETE FROM skills');
  run('DELETE FROM tool_executions');
});

describe('match and promptSection', () => {
  it('matches active, accepted skills above the threshold, best first, at most k', () => {
    const u = makeUser();
    const best = seedSkill(u.id, 'Rename files in a folder', 'Rename many files at once', ['rename', 'files']);
    const some = seedSkill(u.id, 'Open a folder', 'Open a folder in Explorer to rename things');
    seedSkill(u.id, 'Send an email', 'Compose and send mail', ['outlook']);
    const retired = seedSkill(u.id, 'Rename files fast', 'Rename files fast', ['rename']);
    update('skills', retired, { status: 'retired' });
    const goal = 'rename the files in my folder';
    expect(skills.match(u.id, goal).map(s => s.id)).toEqual([best, some]);
    expect(skills.match(u.id, goal, 1).map(s => s.id)).toEqual([best]);
    expect(skills.match(u.id, 'water the plants')).toEqual([]);
  });

  it('never returns a version-0 proposal unless asked, and not another user skills', () => {
    const u = makeUser();
    const other = makeUser();
    const now = new Date().toISOString();
    const p = insert('skills', {
      user_id: u.id,
      name: 'Rename files',
      keywords: '["rename"]',
      body: '',
      version: 0,
      created_at: now,
      updated_at: now,
    });
    seedSkill(other.id, 'Rename files', 'rename files', ['rename']);
    expect(skills.match(u.id, 'rename files')).toEqual([]);
    expect(skills.list(u.id)).toEqual([]);
    expect(skills.list(u.id, { includeProposed: true }).map(s => s.id)).toEqual([p]);
  });

  it('writes the Procedures you know section, and nothing when none match', () => {
    const u = makeUser();
    const id = seedSkill(u.id, 'Rename files', 'Rename many files at once', ['rename'], '1. List.\n2. Rename.');
    expect(skills.promptSection(u, 'rename the files')).toBe(
      '## Procedures you know\nFollow these when they fit; say in your summary which you used.\n' +
        `### Rename files (skill #${id}, v1)\nRename many files at once\n\n1. List.\n2. Rename.`,
    );
    expect(skills.promptSection(u, 'water the plants')).toBe('');
  });

  it('is part of the operator prompt', () => {
    const u = makeUser();
    seedSkill(u.id, 'Rename files', 'Rename many files at once', ['rename']);
    const { id } = makeJob(u.id, { goal: 'rename the files' });
    expect(operatorPrompt(jobRow(id), u)).toContain('## Procedures you know');
  });
});

describe('used', () => {
  it('counts a use, a success on done, a failure on failed', () => {
    const u = makeUser();
    const id = seedSkill(u.id, 'Rename files', 'x');
    skills.used(u.id, [id], 'done');
    skills.used(u.id, [id], 'failed');
    skills.used(u.id, [id], 'needs_person');
    skills.used(u.id, [id], 'stopped');
    expect(skills.get(u.id, id)).toMatchObject({ times_used: 4, times_succeeded: 1, times_failed: 1 });
  });

  it('ignores a skill that is not the user own', () => {
    const u = makeUser();
    const id = seedSkill(makeUser().id, 'Theirs', 'x');
    skills.used(u.id, [id], 'done');
    expect(one<{ times_used: number }>('SELECT times_used FROM skills WHERE id = ?', id)?.times_used).toBe(0);
  });
});

describe('parseSkill', () => {
  it('reads a full marker, with a revision id', () => {
    expect(
      skills.parseSkill(
        marker({ name: 'N', description: 'd', keywords: ['a', 3, 'b'], body: '1. x', reason: 'why', skill_id: 4 }),
      ),
    ).toEqual({ name: 'N', description: 'd', keywords: ['a', 'b'], body: '1. x', reason: 'why', skill_id: 4 });
  });

  it('refuses a missing name or body, no marker, or an empty reply', () => {
    expect(skills.parseSkill(marker({ body: 'x' }))).toBeNull();
    expect(skills.parseSkill(marker({ name: 'x' }))).toBeNull();
    expect(skills.parseSkill(marker({ name: ' ', body: 'x' }))).toBeNull();
    expect(skills.parseSkill('nothing worth keeping')).toBeNull();
    expect(skills.parseSkill(undefined)).toBeNull();
  });
});

describe('propose', () => {
  const learn = { name: 'Rename files', description: 'Rename in bulk', keywords: ['rename'], body: '1. List.' };

  it('needs four allowed calls, and a done job when no skill was used', async () => {
    const u = makeUser();
    reply(marker(learn));
    expect(await skills.propose(finishedJob(u.id, 3), u)).toBeNull();
    expect(await skills.propose(finishedJob(u.id, 5, { status: 'failed' }), u)).toBeNull();
    expect(runClaude).not.toHaveBeenCalled();
    expect(skills.proposals(u.id)).toEqual([]);
  });

  it('does not count refused or confirm rows toward the four', async () => {
    const u = makeUser();
    const job = finishedJob(u.id, 3);
    insert('tool_executions', {
      job_id: job.id,
      tool: 'fs.delete',
      risk: 'high',
      decision: 'refused',
      created_at: new Date().toISOString(),
    });
    expect(await skills.propose(job, u)).toBeNull();
    expect(runClaude).not.toHaveBeenCalled();
  });

  it('creates a version-0 skill and a proposed v1 for a new procedure, and emits the event', async () => {
    const u = makeUser();
    const job = finishedJob(u.id, 4);
    reply(marker({ ...learn, reason: 'first time' }));
    const events: Record<string, unknown>[] = [];
    const on = (e: { job_id: number; event: Record<string, unknown> }) => events.push(e.event);
    bus.on('job_event', on);
    const states = vi.fn();
    bus.on('state', states);
    const p = await skills.propose(job, u);
    bus.off('job_event', on);
    bus.off('state', states);
    expect(p).toMatchObject({ is_new: true, skill: { name: 'Rename files', version: 0, body: '' } });
    expect(p!.version).toMatchObject({
      version: 1,
      status: 'proposed',
      source: 'learner',
      job_id: job.id,
      reason: 'first time',
      body: '1. List.',
    });
    expect(skills.list(u.id)).toEqual([]);
    expect(skills.proposals(u.id)).toHaveLength(1);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'skill_proposed',
        version_id: p!.version.id,
        skill_id: p!.skill.id,
        name: 'Rename files',
        is_new: true,
      }),
    );
    expect(events.some(e => e.type === 'skill_accepted')).toBe(false);
    expect(states).toHaveBeenCalled();
    const call = runClaude.mock.calls[0][0];
    expect(call.allowedTools).toEqual([]);
    expect(call.maxTurns).toBe(1);
    expect(call.timeoutMs).toBe(120_000);
    expect(String(call.outFile)).toMatch(/skills-\d+-\d+\.jsonl$/);
    expect(String(call.prompt)).toContain('rename the files in Downloads');
    expect(String(call.prompt)).toContain('fs.list allow ok: {"path":"C:/Downloads"} -> a.txt');
    expect(String(call.prompt)).toContain('numbered steps naming the tools');
  });

  it('proposes v2 with skill_id when a used skill is revised, for a done or failed job', async () => {
    const u = makeUser();
    const id = seedSkill(u.id, 'Rename files', 'Rename in bulk', ['rename'], '1. Old.');
    const job = finishedJob(u.id, 4, { status: 'failed', skills_used: [id] });
    reply(marker({ ...learn, body: '1. New.', reason: 'old step failed', skill_id: id }));
    const p = await skills.propose(job, u);
    expect(p).toMatchObject({ is_new: false, skill: { id, version: 1, body: '1. Old.' } });
    expect(p!.version).toMatchObject({ version: 2, body: '1. New.', status: 'proposed', job_id: job.id });
    expect(String(runClaude.mock.calls[0][0].prompt)).toContain(`skill #${id}, v1)\n1. Old.`);
    expect(String(runClaude.mock.calls[0][0].prompt)).toContain(`"skill_id":${id}`);
    expect(skills.list(u.id)).toHaveLength(1);
  });

  it('refuses a revision of a skill the job did not use', async () => {
    const u = makeUser();
    const used = seedSkill(u.id, 'A', 'a');
    const other = seedSkill(u.id, 'B', 'b');
    reply(marker({ ...learn, skill_id: other }));
    expect(await skills.propose(finishedJob(u.id, 4, { skills_used: [used] }), u)).toBeNull();
    expect(skills.proposals(u.id)).toEqual([]);
  });

  it('skips a candidate that overlaps a pending proposal', async () => {
    const u = makeUser();
    reply(marker(learn));
    expect(await skills.propose(finishedJob(u.id, 4), u)).not.toBeNull();
    reply(marker({ ...learn, name: 'Rename the files', body: '1. Again.' }));
    expect(await skills.propose(finishedJob(u.id, 4), u)).toBeNull();
    expect(skills.proposals(u.id)).toHaveLength(1);
    // Another person's pending proposal is not theirs.
    reply(marker(learn));
    const other = makeUser();
    expect(await skills.propose(finishedJob(other.id, 4), other)).not.toBeNull();
  });

  it('skips a candidate that overlaps an active skill the job did not use, and revises one it did', async () => {
    const u = makeUser();
    const id = seedSkill(u.id, 'Rename files', 'Rename in bulk', ['rename'], '1. Old.');
    reply(marker({ ...learn, name: 'Rename the files', description: 'Rename files in bulk' }));
    expect(await skills.propose(finishedJob(u.id, 4), u)).toBeNull();
    expect(skills.proposals(u.id)).toEqual([]);

    reply(marker({ ...learn, body: '1. New.', skill_id: id }));
    const p = await skills.propose(finishedJob(u.id, 4, { skills_used: [id] }), u);
    expect(p).toMatchObject({ is_new: false, skill: { id } });
    expect(p!.version).toMatchObject({ version: 2, status: 'proposed' });
  });

  it('still proposes a candidate that is only loosely related to what exists', async () => {
    const u = makeUser();
    seedSkill(u.id, 'Archive old downloads', 'Zip and move stale downloads', ['zip']);
    reply(marker(learn));
    expect(await skills.propose(finishedJob(u.id, 4), u)).toMatchObject({ is_new: true });
  });

  it('yields null when the learner answers with no marker, or Claude throws', async () => {
    const u = makeUser();
    reply('');
    expect(await skills.propose(finishedJob(u.id, 4), u)).toBeNull();
    runClaude.mockImplementationOnce(() => {
      throw new Error('boom');
    });
    expect(await skills.propose(finishedJob(u.id, 4), u)).toBeNull();
    expect(skills.proposals(u.id)).toEqual([]);
  });

  it('accepts straight away when auto-accept is on, and says so', async () => {
    const u = makeUser();
    skills.setAutoAccept(u.id, true);
    expect(skills.autoAccept(u.id)).toBe(true);
    reply(marker(learn));
    const events: Record<string, unknown>[] = [];
    const on = (e: { job_id: number; event: Record<string, unknown> }) => events.push(e.event);
    bus.on('job_event', on);
    const p = await skills.propose(finishedJob(u.id, 4), u);
    bus.off('job_event', on);
    expect(p!.skill).toMatchObject({ version: 1, body: '1. List.' });
    expect(skills.list(u.id).map(s => s.name)).toEqual(['Rename files']);
    expect(skills.proposals(u.id)).toEqual([]);
    expect(events.map(e => e.type)).toEqual(['skill_proposed', 'skill_accepted']);
    skills.setAutoAccept(u.id, false);
    expect(skills.autoAccept(u.id)).toBe(false);
  });
});

describe('accept, reject and edit', () => {
  async function proposeNew(userId: number) {
    reply(marker({ name: 'Rename files', description: 'd', keywords: [], body: '1. List.' }));
    return (await skills.propose(finishedJob(userId, 4), { id: userId, name: 'P' }))!;
  }

  it('accept sets the skill body and version and marks the version accepted', async () => {
    const u = makeUser();
    const p = await proposeNew(u.id);
    const s = skills.accept(u.id, p.version.id);
    expect(s).toMatchObject({ version: 1, body: '1. List.' });
    expect(versionRow(p.version.id).status).toBe('accepted');
    expect(versionRow(p.version.id).decided_at).not.toBeNull();
    expect(skills.list(u.id)).toHaveLength(1);
    expect(() => skills.accept(u.id, p.version.id)).toThrow(expect.objectContaining({ status: 409 }));
    expect(() => skills.reject(u.id, p.version.id)).toThrow(expect.objectContaining({ status: 409 }));
  });

  it('accept of a revision moves the skill to the new version', async () => {
    const u = makeUser();
    const id = seedSkill(u.id, 'Rename files', 'd', ['rename'], '1. Old.');
    reply(marker({ name: 'Rename files', body: '1. New.', skill_id: id }));
    const p = (await skills.propose(finishedJob(u.id, 4, { skills_used: [id] }), u))!;
    expect(skills.accept(u.id, p.version.id)).toMatchObject({ version: 2, body: '1. New.' });
    expect(skills.versions(u.id, id).map(v => [v.version, v.status])).toEqual([
      [2, 'accepted'],
      [1, 'accepted'],
    ]);
  });

  it('reject of a version-1 proposal deletes the empty skill row; of a revision keeps the skill', async () => {
    const u = makeUser();
    const p = await proposeNew(u.id);
    skills.reject(u.id, p.version.id);
    expect(skills.get(u.id, p.skill.id)).toBeNull();
    expect(one('SELECT id FROM skill_versions WHERE id = ?', p.version.id)).toBeNull();

    const id = seedSkill(u.id, 'Rename files', 'd', ['rename'], '1. Old.');
    reply(marker({ name: 'Rename files', body: '1. New.', skill_id: id }));
    const rev = (await skills.propose(finishedJob(u.id, 4, { skills_used: [id] }), u))!;
    skills.reject(u.id, rev.version.id);
    expect(skills.get(u.id, id)).toMatchObject({ version: 1, body: '1. Old.' });
    expect(versionRow(rev.version.id).status).toBe('rejected');
  });

  it('is a 404 for another user version', async () => {
    const u = makeUser();
    const p = await proposeNew(u.id);
    const other = makeUser();
    expect(() => skills.accept(other.id, p.version.id)).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => skills.reject(other.id, p.version.id)).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => skills.accept(u.id, 99999)).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => skills.versions(other.id, p.skill.id)).toThrow(expect.objectContaining({ status: 404 }));
    expect(skills.proposals(other.id)).toEqual([]);
  });

  it('edit of the body records an accepted human version; other fields do not', () => {
    const u = makeUser();
    const id = seedSkill(u.id, 'Rename files', 'd', [], '1. Old.');
    const renamed = skills.edit(u.id, id, { name: 'Rename in bulk', status: 'retired' });
    expect(renamed).toMatchObject({ name: 'Rename in bulk', status: 'retired', version: 1 });
    expect(skills.versions(u.id, id)).toHaveLength(1);
    const edited = skills.edit(u.id, id, { body: '1. Mine.', keywords: ['rename'] });
    expect(edited).toMatchObject({ version: 2, body: '1. Mine.', keywords: ['rename'] });
    expect(skills.versions(u.id, id)[0]).toMatchObject({ version: 2, source: 'human', status: 'accepted' });
    skills.edit(u.id, id, { body: '1. Mine.' });
    expect(skills.versions(u.id, id)).toHaveLength(2);
    expect(() => skills.edit(u.id, id, { body: ' ' })).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => skills.edit(makeUser().id, id, { body: 'x' })).toThrow(expect.objectContaining({ status: 404 }));
  });
});

describe('stale and mismatched decisions', () => {
  it('refuses to accept a proposal that is not newer than the skill, and a version under another skill id', async () => {
    const u = makeUser();
    const id = seedSkill(u.id, 'Rename files', 'd', ['rename'], '1. Old.');
    const now = new Date().toISOString();
    const stale = insert('skill_versions', { skill_id: id, version: 1, body: '1. Stale.', created_at: now });
    expect(() => skills.accept(u.id, stale)).toThrow(expect.objectContaining({ status: 409 }));
    expect(skills.get(u.id, id)?.body).toBe('1. Old.');
    const other = seedSkill(u.id, 'Other', 'd');
    const fresh = insert('skill_versions', { skill_id: id, version: 2, body: '1. New.', created_at: now });
    expect(() => skills.accept(u.id, fresh, other)).toThrow(expect.objectContaining({ status: 404 }));
    expect(() => skills.reject(u.id, fresh, other)).toThrow(expect.objectContaining({ status: 404 }));
    expect(skills.accept(u.id, fresh, id).version).toBe(2);
  });
});
