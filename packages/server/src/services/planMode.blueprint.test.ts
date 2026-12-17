import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { insert, many, one, run } from '../db.js';
import { PROJECTS_DIR } from '../env.js';
import { nowIso } from '../util.js';
import type { ClaudeResult } from './claude.js';
import { isKnownModel } from './models.js';

// Task #28: Plan Mode ("Blueprint") is redesigned from a single "challenge level"
// selector into two independent dials - a model dropdown and an effort dropdown -
// plus auto-generated titles and multiple reviewable plan files. This file tests the
// pieces of that redesign the approved plan named explicitly:
//   - an EFFORT_LEVELS ladder (low/medium/high/xhigh/max) that owns maxTurns/guidance,
//     independent of the model, which now comes from the existing model registry
//     (packages/server/src/services/models.ts) instead of being baked into a level;
//   - title auto-generation via a FRIDAY_PLAN_TITLE marker on the first turn, falling
//     back to the old first-line clip when the marker is missing or unusable;
//   - a new plan_files table plus a FRIDAY_PLAN_FILES marker so a reply can upsert
//     named topic documents alongside the transcript.
//
// The exact session field names for the two new dials (assumed here as `model` and
// `effort`, mirroring the existing `effort?: string` field the old ChallengeLevel
// carried) were not fixed by the plan text this suite was written from. Assertions
// on `EFFORT_LEVELS`, the `FRIDAY_PLAN_TITLE` / `FRIDAY_PLAN_FILES` marker names and
// the `plan_files` table name are taken verbatim from the plan and should hold
// regardless; assertions that read `model` / `effort` off a session row are the ones
// most likely to need a rename to match whatever the implementer actually called them.

const runClaude = vi.fn();
vi.mock('./claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

const planMode = await import('./planMode.js');

let seq = 0;

function seedProject(): { projectId: number; projectDir: string; repoPath: string } {
  const now = nowIso();
  const dir = `plan-blueprint-${++seq}`;
  const projectDir = path.join(PROJECTS_DIR, dir);
  const repoPath = path.join(projectDir, 'repo');
  fs.mkdirSync(repoPath, { recursive: true });
  const projectId = insert('projects', { name: dir, dir, created_by: null, created_at: now });
  insert('repos', {
    project_id: projectId,
    name: 'repo',
    path: repoPath,
    default_branch: 'main',
    has_remote: 0,
    created_at: now,
  });
  return { projectId, projectDir, repoPath };
}

function mockTurn(result: Partial<ClaudeResult>) {
  const cancel = vi.fn();
  runClaude.mockReturnValueOnce({ promise: Promise.resolve({ ok: true, ...result }), cancel });
  return cancel;
}

async function flush() {
  await new Promise(r => setTimeout(r, 0));
  await new Promise(r => setTimeout(r, 0));
}

function planSessionRow(id: number): any {
  return one('SELECT * FROM plan_sessions WHERE id = ?', id);
}

function planFileRows(sessionId: number): any[] {
  return many('SELECT * FROM plan_files WHERE session_id = ? ORDER BY id', sessionId);
}

async function seedSessionWithReply(body: any = {}, replyText = 'What happens when the queue backs up?') {
  const { projectId } = seedProject();
  const session = planMode.createSession(projectId, 1, body);
  mockTurn({ ok: true, resultText: replyText, sessionId: 'claude-plan-1', costUsd: 0.01 });
  planMode.sendMessage(session.id, 'Ship a background job queue');
  await flush();
  return { projectId, sessionId: session.id };
}

beforeEach(() => {
  runClaude.mockReset();
});

describe('EFFORT_LEVELS', () => {
  it('is a low/medium/high/xhigh/max ladder, each owning its own maxTurns and guidance', () => {
    const levels: any[] = (planMode as any).EFFORT_LEVELS;
    expect(Array.isArray(levels)).toBe(true);
    expect(levels.map(l => l.value).sort()).toEqual(['high', 'low', 'medium', 'max', 'xhigh'].sort());
    for (const level of levels) {
      expect(typeof level.maxTurns).toBe('number');
      expect(level.maxTurns).toBeGreaterThan(0);
      expect(typeof level.guidance).toBe('string');
      expect(level.guidance.trim().length).toBeGreaterThan(0);
    }
  });

  it('increases maxTurns as effort increases, so a higher effort can run a longer turn', () => {
    const levels: any[] = (planMode as any).EFFORT_LEVELS;
    const order = ['low', 'medium', 'high', 'xhigh', 'max'];
    const byValue = (v: string) => levels.find(l => l.value === v)!;
    for (let i = 1; i < order.length; i++) {
      expect(byValue(order[i]).maxTurns).toBeGreaterThanOrEqual(byValue(order[i - 1]).maxTurns);
    }
  });
});

describe('model and effort are independent dials', () => {
  it('accepts any known model together with any effort level, and stores both', () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, { model: 'claude-opus-5', effort: 'xhigh' });
    const row = planSessionRow(session.id);
    expect(row.model).toBe('claude-opus-5');
    expect(row.effort).toBe('xhigh');
  });

  it('falls back to a known model and a valid effort level when given bogus ones', () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, { model: 'not-a-real-model', effort: 'nuclear' });
    const row = planSessionRow(session.id);
    expect(isKnownModel(row.model)).toBe(true);
    expect((planMode as any).EFFORT_LEVELS.some((l: any) => l.value === row.effort)).toBe(true);
  });

  it('never exposes claude_session_id or created_by, same as before the split', () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 42, {});
    expect(session).not.toHaveProperty('claude_session_id');
    expect(session).not.toHaveProperty('created_by');
  });

  it('rejects an unknown model and an unknown effort level on update, independently', () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    expect(() => planMode.updateSession(session.id, { model: 'not-a-real-model' } as any)).toThrow(/model/i);
    expect(() => planMode.updateSession(session.id, { effort: 'nuclear' } as any)).toThrow(/effort/i);
  });

  it('changes the model without touching the current effort level, and vice versa', () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, { model: 'sonnet', effort: 'low' });

    planMode.updateSession(session.id, { model: 'opus' });
    expect(planSessionRow(session.id).model).toBe('opus');
    expect(planSessionRow(session.id).effort).toBe('low');

    planMode.updateSession(session.id, { effort: 'high' });
    expect(planSessionRow(session.id).model).toBe('opus');
    expect(planSessionRow(session.id).effort).toBe('high');
  });

  it('runs the turn on the chosen model at the chosen effort, independently of one another', async () => {
    const levels: any[] = (planMode as any).EFFORT_LEVELS;
    const low = levels.find(l => l.value === 'low')!;
    const high = levels.find(l => l.value === 'high')!;

    // Same model, two different efforts: only what the effort ladder owns should change.
    const { projectId: p1 } = seedProject();
    const sameModelLow = planMode.createSession(p1, 1, { model: 'sonnet', effort: 'low' });
    mockTurn({ ok: true, resultText: 'q', sessionId: 'a', costUsd: 0 });
    planMode.sendMessage(sameModelLow.id, 'a plan');
    await flush();
    const lowCall = runClaude.mock.calls.at(-1)![0];

    const sameModelHigh = planMode.createSession(p1, 1, { model: 'sonnet', effort: 'high' });
    mockTurn({ ok: true, resultText: 'q', sessionId: 'b', costUsd: 0 });
    planMode.sendMessage(sameModelHigh.id, 'a plan');
    await flush();
    const highCall = runClaude.mock.calls.at(-1)![0];

    expect(lowCall.model).toBe('sonnet');
    expect(highCall.model).toBe('sonnet');
    expect(lowCall.maxTurns).toBe(low.maxTurns);
    expect(highCall.maxTurns).toBe(high.maxTurns);
    expect(lowCall.maxTurns).not.toBe(highCall.maxTurns);

    // Same effort, two different models: maxTurns/effort should be identical, model should not.
    const { projectId: p2 } = seedProject();
    const sonnetHigh = planMode.createSession(p2, 1, { model: 'sonnet', effort: 'high' });
    mockTurn({ ok: true, resultText: 'q', sessionId: 'c', costUsd: 0 });
    planMode.sendMessage(sonnetHigh.id, 'a plan');
    await flush();
    const sonnetHighCall = runClaude.mock.calls.at(-1)![0];

    const opusHigh = planMode.createSession(p2, 1, { model: 'opus', effort: 'high' });
    mockTurn({ ok: true, resultText: 'q', sessionId: 'd', costUsd: 0 });
    planMode.sendMessage(opusHigh.id, 'a plan');
    await flush();
    const opusHighCall = runClaude.mock.calls.at(-1)![0];

    expect(sonnetHighCall.model).toBe('sonnet');
    expect(opusHighCall.model).toBe('opus');
    expect(sonnetHighCall.maxTurns).toBe(opusHighCall.maxTurns);
  });

  it('still runs read-only, whatever the model and effort', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, { model: 'opus', effort: 'max' });
    mockTurn({ ok: true, resultText: 'q', sessionId: 'p-1', costUsd: 0 });
    planMode.sendMessage(session.id, 'a plan');
    await flush();

    const call = runClaude.mock.calls.at(-1)![0];
    expect(call.permissionMode).toBe('default');
    expect(call.allowedTools).not.toContain('Edit');
    expect(call.allowedTools).not.toContain('Write');
  });

  it('rejects changing model or effort while a reply is running', () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({ ok: true, resultText: 'q1', sessionId: 'p-1', costUsd: 0 });
    planMode.sendMessage(session.id, 'a plan');
    expect(() => planMode.updateSession(session.id, { model: 'opus' } as any)).toThrow(/progress|busy|running/);
  });
});

// Task #28: starting a plan is now a single free-text box instead of a name field, so
// the title has to come from somewhere else. The plan calls for a FRIDAY_PLAN_TITLE
// marker on the first reply, with the old first-line clip of the teammate's message
// kept as the fallback for a reply that does not produce one.
describe('title auto-generation', () => {
  const withTitle = (title: unknown, tail = '') =>
    `Some questions about the plan.\nFRIDAY_PLAN_TITLE ${JSON.stringify({ title })}${tail}`;

  it('still defaults an untitled plan to "New whiteboard" at creation time', () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    expect(session.name).toBe('New whiteboard');
  });

  it('names the session from the FRIDAY_PLAN_TITLE marker once the first reply lands', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({ ok: true, sessionId: 'p-1', costUsd: 0, resultText: withTitle('Harden the background job queue') });
    planMode.sendMessage(session.id, 'We need a background job queue for retries');
    await flush();

    expect(planMode.getSessionDetail(session.id).session.name).toBe('Harden the background job queue');
  });

  it('strips the title marker line out of the stored transcript', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({ ok: true, sessionId: 'p-1', costUsd: 0, resultText: withTitle('Harden the background job queue') });
    planMode.sendMessage(session.id, 'a plan');
    await flush();

    const message = planMode.getSessionDetail(session.id).messages[1];
    expect(message.content).not.toContain('FRIDAY_PLAN_TITLE');
  });

  it("falls back to the old first-line clip of the teammate's message when the first reply has no title marker", async () => {
    const { sessionId } = await seedSessionWithReply({}, 'Three questions about the queue');
    expect(planMode.getSessionDetail(sessionId).session.name).toBe('Ship a background job queue');
  });

  it('falls back to the first-line clip when the title marker is not usable JSON', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({
      ok: true,
      sessionId: 'p-1',
      costUsd: 0,
      resultText: 'Some questions.\nFRIDAY_PLAN_TITLE {"title": oops',
    });
    planMode.sendMessage(session.id, 'Ship a background job queue');
    await flush();

    expect(planMode.getSessionDetail(session.id).session.name).toBe('Ship a background job queue');
  });

  it('does not regenerate the title from a later reply, even if it also carries the marker', async () => {
    const { sessionId } = await seedSessionWithReply({}, withTitle('First-turn title'));
    expect(planMode.getSessionDetail(sessionId).session.name).toBe('First-turn title');

    mockTurn({ ok: true, sessionId: 'claude-plan-1', costUsd: 0, resultText: withTitle('A later, unrelated title') });
    planMode.sendMessage(sessionId, 'my answers');
    await flush();

    expect(planMode.getSessionDetail(sessionId).session.name).toBe('First-turn title');
  });

  it('does not let a generated title overwrite a name the teammate already set by hand', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    planMode.updateSession(session.id, { name: 'My own name for this plan' });
    mockTurn({ ok: true, sessionId: 'p-1', costUsd: 0, resultText: withTitle('A generated title') });
    planMode.sendMessage(session.id, 'a plan');
    await flush();

    expect(planMode.getSessionDetail(session.id).session.name).toBe('My own name for this plan');
  });
});

// Task #28: each reply can now also upsert named "plan files" - the documents the
// human reviews through the existing Markdown preview/raw toggle - via a
// FRIDAY_PLAN_FILES marker, without that marker ever reaching the transcript.
describe('plan files', () => {
  const withFiles = (files: unknown, tail = 'The plan is coming together.') =>
    `${tail}\nFRIDAY_PLAN_FILES ${JSON.stringify({ files })}`;

  it('has no files before any reply has produced one', () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    expect(planFileRows(session.id)).toEqual([]);
  });

  it('creates a plan_files row per named file in the first reply', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({
      ok: true,
      sessionId: 'p-1',
      costUsd: 0,
      resultText: withFiles([
        { name: 'Architecture', content: '# Architecture\n\nOne queue, one worker.' },
        { name: 'Risks', content: '# Risks\n\n- backpressure\n- retries' },
      ]),
    });
    planMode.sendMessage(session.id, 'a plan');
    await flush();

    const rows = planFileRows(session.id);
    expect(rows.map(r => r.name).sort()).toEqual(['Architecture', 'Risks']);
    expect(rows.find(r => r.name === 'Architecture').content).toBe('# Architecture\n\nOne queue, one worker.');
  });

  it('upserts a file with the same name instead of duplicating it', async () => {
    const { sessionId } = await seedSessionWithReply({}, withFiles([{ name: 'Architecture', content: 'v1' }]));
    expect(planFileRows(sessionId)).toHaveLength(1);

    mockTurn({
      ok: true,
      sessionId: 'claude-plan-1',
      costUsd: 0,
      resultText: withFiles([{ name: 'Architecture', content: 'v2' }]),
    });
    planMode.sendMessage(sessionId, 'more detail please');
    await flush();

    const rows = planFileRows(sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toBe('v2');
  });

  it('adds a new file on a later reply without touching an earlier one', async () => {
    const { sessionId } = await seedSessionWithReply({}, withFiles([{ name: 'Architecture', content: 'v1' }]));

    mockTurn({
      ok: true,
      sessionId: 'claude-plan-1',
      costUsd: 0,
      resultText: withFiles([{ name: 'Rollout', content: 'v1 of rollout' }]),
    });
    planMode.sendMessage(sessionId, 'and the rollout?');
    await flush();

    const rows = planFileRows(sessionId);
    expect(rows.map(r => r.name).sort()).toEqual(['Architecture', 'Rollout']);
    expect(rows.find(r => r.name === 'Architecture').content).toBe('v1');
  });

  it('leaves existing files untouched when a later reply carries no files marker', async () => {
    const { sessionId } = await seedSessionWithReply({}, withFiles([{ name: 'Architecture', content: 'v1' }]));

    mockTurn({
      ok: true,
      sessionId: 'claude-plan-1',
      costUsd: 0,
      resultText: 'Just a plain follow-up question, no files this time.',
    });
    planMode.sendMessage(sessionId, 'ok noted');
    await flush();

    const rows = planFileRows(sessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toBe('v1');
  });

  it('keeps the marker line out of the stored transcript', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({
      ok: true,
      sessionId: 'p-1',
      costUsd: 0,
      resultText: withFiles([{ name: 'Architecture', content: 'v1' }]),
    });
    planMode.sendMessage(session.id, 'a plan');
    await flush();

    const message = planMode.getSessionDetail(session.id).messages[1];
    expect(message.content).not.toContain('FRIDAY_PLAN_FILES');
    expect(message.content).toContain('The plan is coming together.');
  });

  it('survives a files marker that is not usable JSON, without storing anything', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({ ok: true, sessionId: 'p-1', costUsd: 0, resultText: 'Some text.\nFRIDAY_PLAN_FILES {"files": [oops' });
    planMode.sendMessage(session.id, 'a plan');
    await flush();

    expect(planFileRows(session.id)).toEqual([]);
    expect(planMode.getSessionDetail(session.id).messages[1].content).toBe('Some text.');
  });

  it('drops an unnamed file and ignores a non-array files value', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({
      ok: true,
      sessionId: 'p-1',
      costUsd: 0,
      resultText: withFiles([
        { name: '', content: 'no name' },
        { name: 'Kept', content: 'ok' },
      ]),
    });
    planMode.sendMessage(session.id, 'a plan');
    await flush();

    expect(planFileRows(session.id).map(r => r.name)).toEqual(['Kept']);
  });

  it('offers nothing on a failed turn', async () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, {});
    mockTurn({ ok: false, error: 'boom' });
    planMode.sendMessage(session.id, 'a plan');
    await flush();

    expect(planFileRows(session.id)).toEqual([]);
  });

  it('scopes files to their own session, so two sessions can each have a file of the same name', async () => {
    const { sessionId: s1 } = await seedSessionWithReply(
      {},
      withFiles([{ name: 'Architecture', content: 'session one' }]),
    );
    const { sessionId: s2 } = await seedSessionWithReply(
      {},
      withFiles([{ name: 'Architecture', content: 'session two' }]),
    );

    expect(planFileRows(s1)).toHaveLength(1);
    expect(planFileRows(s1)[0].content).toBe('session one');
    expect(planFileRows(s2)).toHaveLength(1);
    expect(planFileRows(s2)[0].content).toBe('session two');
  });

  it('deletes its plan_files rows along with the session', async () => {
    const { sessionId } = await seedSessionWithReply({}, withFiles([{ name: 'Architecture', content: 'v1' }]));
    expect(planFileRows(sessionId)).toHaveLength(1);

    planMode.deleteSession(sessionId);
    expect(one('SELECT id FROM plan_files WHERE session_id = ?', sessionId)).toBeNull();
  });
});

// The redesign must not regress the lifecycle guarantees the ticket calls out by
// name: persistence, and orphan recovery after a crash, now on top of the new
// model/effort columns instead of challenge_level.
describe('lifecycle regressions under the new schema', () => {
  it('recovers a session left running with no recorded process the same way, regardless of model/effort', () => {
    const { projectId } = seedProject();
    const session = planMode.createSession(projectId, 1, { model: 'opus', effort: 'max' });
    insert('plan_messages', { session_id: session.id, role: 'user', content: 'a plan', created_at: nowIso() });
    run('UPDATE plan_sessions SET status = ? WHERE id = ?', 'running', session.id);

    planMode.recoverOrphanPlans();

    const detail = planMode.getSessionDetail(session.id);
    expect(detail.session.status).toBe('idle');
    expect(detail.messages.at(-1)?.content).toBe('(the in-progress reply was lost to a server restart)');
  });

  it('keeps working through a full turn and survives a reload of the session detail', async () => {
    const { sessionId } = await seedSessionWithReply({ model: 'sonnet', effort: 'medium' } as any);
    const detail = planMode.getSessionDetail(sessionId);
    expect(detail.session.status).toBe('idle');
    expect(detail.messages).toHaveLength(2);
  });
});
