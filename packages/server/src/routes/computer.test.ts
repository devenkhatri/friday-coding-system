import { describe, it, expect, beforeEach, afterAll, vi } from 'vitest';
import express, { Router } from 'express';
import { one, run } from '../db.js';
import type { AssistantJobRow } from '../db/rows.js';
import { FakeHost } from '../test/fakeHost.js';
import { makeJob, makeOwner, makeUser, startTestApp } from '../test/fixtures.js';

const killTree = vi.fn();
vi.mock('../services/claude.js', () => ({
  runClaude: vi.fn(),
  killTree: (...args: unknown[]) => killTree(...args),
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
}));

const { computerPublicRouter, computerRouter } = await import('./computer.js');
const computer = await import('../services/computer/index.js');

// The fixture app has no login flow, so a stand-in for requireAuth sits between
// the two routers exactly where index.ts mounts the real one.
const requireSession = Router();
requireSession.use((req, res, next) => {
  if (!(req as express.Request & { user?: unknown }).user) {
    res.status(401).json({ error: 'sign in' });
    return;
  }
  next();
});

const jobStatus = (id: number) => one<AssistantJobRow>('SELECT * FROM assistant_jobs WHERE id = ?', id)!.status;
const stopAsGuest = (token: string | null) =>
  fetch(`${app.baseUrl}/api/computer/stop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token ? { 'x-friday-stop-token': token } : {}) },
    body: JSON.stringify({ reason: 'test' }),
  });

const app = await startTestApp([computerPublicRouter, requireSession, computerRouter]);

beforeEach(() => {
  killTree.mockReset();
  run('DELETE FROM assistant_jobs');
  computer.clear();
});

afterAll(() => app.close());

describe('computer stop routes', () => {
  it('stops a running job with a valid stop token and no session', async () => {
    const job = makeJob(makeUser().id, { status: 'running', pid: 4242 });
    const res = await stopAsGuest(computer.ensureStopToken());
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, jobs: 1 });
    expect(jobStatus(job.id)).toBe('stopped');
    expect(killTree).toHaveBeenCalledWith(4242);
    expect(computer.halted()).toBe('test');
  });

  it('refuses a wrong token with no session and leaves the job running', async () => {
    const job = makeJob(makeUser().id, { status: 'running' });
    for (const token of ['not-the-token', null]) {
      const res = await stopAsGuest(token);
      expect(res.status).toBe(401);
    }
    expect(jobStatus(job.id)).toBe('running');
    expect(computer.halted()).toBeNull();
  });

  it('falls through a wrong token to the session router, so a signed-in user still stops', async () => {
    const user = makeUser();
    const job = makeJob(user.id, { status: 'running' });
    const res = await app.fetchAs(user.id, '/api/computer/stop', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-friday-stop-token': 'not-the-token' },
      body: '{}',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, jobs: 1 });
    expect(jobStatus(job.id)).toBe('stopped');
  });

  it('stops a job for a signed-in user without a token, defaulting the reason', async () => {
    const user = makeUser();
    const job = makeJob(user.id, { status: 'running' });
    const res = await app.fetchAs(user.id, '/api/computer/stop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    expect(await res.json()).toEqual({ ok: true, jobs: 1 });
    expect(jobStatus(job.id)).toBe('stopped');
    expect(computer.halted()).toBe('stop requested');
  });

  it('reports the halted flag on status and clears it on resume', async () => {
    const user = makeUser();
    await app.fetchAs(user.id, '/api/computer/stop', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason: 'enough' }),
    });
    const status = await app.fetchAs(user.id, '/api/computer/status');
    expect(await status.json()).toEqual({ halted: 'enough' });
    const resumed = await app.fetchAs(user.id, '/api/computer/resume', { method: 'POST' });
    expect(await resumed.json()).toEqual({ ok: true });
    expect(computer.halted()).toBeNull();
    const after = await app.fetchAs(user.id, '/api/computer/status');
    expect(await after.json()).toEqual({ halted: null });
  });
});

describe('computer job routes', () => {
  const post = (userId: number, path: string, body: unknown = {}) =>
    app.fetchAs(userId, path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  beforeEach(() => {
    run('DELETE FROM tool_confirmations');
    computer.setDriver({
      start: () => ({ pid: 777, promise: new Promise(() => {}), cancel: () => {} }),
      resume: () => ({ pid: 778, promise: new Promise(() => {}), cancel: () => {} }),
    });
  });

  afterAll(() => computer.setDriver(null));

  it('creates, lists and reads a job, and confirms a parked step', async () => {
    const user = makeOwner();
    const created = await post(user.id, '/api/computer/jobs', { goal: ' tidy the desktop ' });
    expect(created.status).toBe(201);
    const { job } = (await created.json()) as { job: { id: number; status: string; goal: string } };
    expect(job).toMatchObject({ status: 'running', goal: 'tidy the desktop' });

    const list = (await (await app.fetchAs(user.id, '/api/computer/jobs')).json()) as { jobs: { id: number }[] };
    expect(list.jobs.map(j => j.id)).toEqual([job.id]);

    const conf = computer.requestConfirmation(job.id, 'type', { text: 'hi' }, 'type hi');
    const detail = (await (await app.fetchAs(user.id, `/api/computer/jobs/${job.id}`)).json()) as {
      job: { status: string };
      confirmations: { id: number }[];
      executions: unknown[];
      result: unknown;
    };
    expect(detail.job.status).toBe('waiting');
    expect(detail.confirmations.map(c => c.id)).toEqual([conf.id]);
    expect(detail.executions).toEqual([]);
    expect(detail.result).toBeNull();

    const confirmed = await post(user.id, `/api/computer/jobs/${job.id}/confirm`, { confirmation_id: conf.id });
    expect(confirmed.status).toBe(200);
    // The first process is still finishing its turn, so the resume is held until it ends.
    expect(((await confirmed.json()) as { job: { status: string } }).job.status).toBe('waiting');
  });

  it('round-trips the computer settings per user', async () => {
    const user = makeOwner();
    const read = async () => (await app.fetchAs(user.id, '/api/computer/settings')).json();
    expect(await read()).toEqual({ policy: { medium: 'auto' } });
    const put = (body: unknown) =>
      app.fetchAs(user.id, '/api/computer/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const saved = await put({ policy: { medium: 'ask' } });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ policy: { medium: 'ask' } });
    expect(await read()).toEqual({ policy: { medium: 'ask' } });
    expect((await put({ policy: { medium: 'never' } })).status).toBe(400);
    expect(await (await app.fetchAs(makeUser().id, '/api/computer/settings')).json()).toEqual({
      policy: { medium: 'auto' },
    });
  });

  it('says a hint to a waiting job and answers 409 on a running one', async () => {
    const user = makeOwner();
    const { job } = (await (await post(user.id, '/api/computer/jobs', { goal: 'x' })).json()) as {
      job: { id: number };
    };
    const say = (text: string) => post(user.id, `/api/computer/jobs/${job.id}/say`, { text });
    expect((await say('hello')).status).toBe(409);
    computer.requestConfirmation(job.id, 't', {}, 's');
    expect((await say('')).status).toBe(400);
    const ok = await say('try the menu');
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { job: { status: string } }).job.status).toBe('waiting');
    expect((await post(makeUser().id, `/api/computer/jobs/${job.id}/say`, { text: 'x' })).status).toBe(403);
  });

  it('refuses a second active job and a missing goal', async () => {
    const user = makeOwner();
    expect((await post(user.id, '/api/computer/jobs', { goal: 'one' })).status).toBe(201);
    expect((await post(user.id, '/api/computer/jobs', { goal: 'two' })).status).toBe(409);
    expect((await post(makeUser().id, '/api/computer/jobs', { goal: '  ' })).status).toBe(400);
  });

  it('answers 403 to another user on detail, confirm and stop, lets an admin read and stop, and 404s a missing job', async () => {
    const owner = makeOwner();
    const other = makeUser();
    const admin = makeUser({ role: 'admin' });
    const { job } = (await (await post(owner.id, '/api/computer/jobs', { goal: 'x' })).json()) as {
      job: { id: number };
    };
    const conf = computer.requestConfirmation(job.id, 't', {}, 's');
    expect((await app.fetchAs(other.id, `/api/computer/jobs/${job.id}`)).status).toBe(403);
    expect((await post(other.id, `/api/computer/jobs/${job.id}/stop`)).status).toBe(403);
    expect((await post(other.id, `/api/computer/jobs/${job.id}/confirm`, { confirmation_id: conf.id })).status).toBe(
      403,
    );
    expect((await post(other.id, `/api/computer/jobs/${job.id}/confirm`, { confirmation_id: 999999 })).status).toBe(
      403,
    );
    expect((await app.fetchAs(admin.id, `/api/computer/jobs/${job.id}`)).status).toBe(200);
    expect((await app.fetchAs(owner.id, '/api/computer/jobs/999999')).status).toBe(404);
    expect((await post(owner.id, '/api/computer/jobs/999999/stop')).status).toBe(404);

    const stopped = await post(admin.id, `/api/computer/jobs/${job.id}/stop`);
    expect(((await stopped.json()) as { job: { status: string } }).job.status).toBe('stopped');
  });

  it('refuses a member with 403 and lets an admin start a job', async () => {
    const member = makeUser();
    const res = await post(member.id, '/api/computer/jobs', { goal: 'x' });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe('only an owner or admin can operate this machine');
    expect((await post(makeUser({ role: 'admin' }).id, '/api/computer/jobs', { goal: 'x' })).status).toBe(201);
  });

  it('requires project access when a project is named', async () => {
    const user = makeUser();
    const res = await post(user.id, '/api/computer/jobs', { goal: 'x', project_id: 999999 });
    expect(res.status).toBe(404);
  });
});

describe('operator tool routes', () => {
  const asJob = (token: string | null, path: string, body?: unknown) =>
    fetch(`${app.baseUrl}/api/computer/${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { 'x-friday-job-token': token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  beforeEach(() => {
    const host = new FakeHost();
    host.answers['clipboard.read'] = { text: 'copied text' };
    computer.setHost(host);
    computer.clearRegistry();
    computer.registerAllTools();
  });

  it('lists the tools and runs a call with the job token', async () => {
    const job = makeJob(makeUser().id, { status: 'running', token: 'tok-ok' });
    const list = await asJob('tok-ok', 'tools');
    expect(list.status).toBe(200);
    const { tools } = (await list.json()) as { tools: { name: string }[] };
    expect(tools.map(t => t.name)).toContain('screen_shot');

    const res = await asJob('tok-ok', 'call', { name: 'screen_shot', arguments: { nope: 1 } });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ isError: expect.any(Boolean), content: expect.any(Array) });
    const bad = await asJob('tok-ok', 'call', { name: 'nope' });
    expect(await bad.json()).toEqual({ content: [{ type: 'text', text: 'unknown tool nope' }], isError: true });
    expect(one<AssistantJobRow>('SELECT * FROM assistant_jobs WHERE id = ?', job.id)!.status).toBe('running');
  });

  it('answers 401 without a token, with an unknown token, and for a finished job', async () => {
    makeJob(makeUser().id, { status: 'done', token: 'tok-done' });
    for (const token of [null, 'unknown', 'tok-done']) {
      const list = await asJob(token, 'tools');
      expect(list.status).toBe(401);
      expect(await list.json()).toEqual({ error: 'job token required' });
      expect((await asJob(token, 'call', { name: 'screen_shot' })).status).toBe(401);
    }
  });
});
