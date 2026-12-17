import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { insert, one, run, update } from '../../db.js';
import type { AssistantJobRow } from '../../db/rows.js';
import { bus } from '../../sse.js';
import { HttpError } from '../../util.js';
import { makeJob, makeOwner, makeUser } from '../../test/fixtures.js';
import { FakeHost } from '../../test/fakeHost.js';

const killTree = vi.fn();
vi.mock('../claude.js', () => ({
  runClaude: vi.fn(),
  killTree: (...args: unknown[]) => killTree(...args),
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
}));

const jobs = await import('./jobs.js');
const stop = await import('./stop.js');
const hostModule = await import('./host.js');
const browserModule = await import('./browser.js');
type DriverResult = import('./jobs.js').DriverResult;

interface Call {
  kind: 'start' | 'resume';
  text: string;
  resolve: (r: DriverResult) => void;
  cancel: ReturnType<typeof vi.fn>;
}
let calls: Call[] = [];
let nextPid = 5000;

function handle(kind: Call['kind'], text: string) {
  let resolve!: (r: DriverResult) => void;
  const promise = new Promise<DriverResult>(r => (resolve = r));
  const cancel = vi.fn();
  calls.push({ kind, text, resolve, cancel });
  return { pid: nextPid++, promise, cancel };
}

const row = (id: number) => one<AssistantJobRow>('SELECT * FROM assistant_jobs WHERE id = ?', id)!;
const marker = (o: Record<string, unknown>) => `done.\nFRIDAY_JOB_RESULT ${JSON.stringify(o)}`;
const flush = () => new Promise(r => setImmediate(r));

beforeEach(() => {
  killTree.mockReset();
  calls = [];
  nextPid = 5000;
  for (const t of ['tool_confirmations', 'tool_executions', 'assistant_jobs']) run(`DELETE FROM ${t}`);
  jobs._handles().clear();
  stop.clear();
  jobs.setDriver({
    start: (_job, prompt) => handle('start', prompt),
    resume: (_job, message) => handle('resume', message),
  });
});

afterEach(() => jobs.setDriver(null));

describe('startJob and finishing', () => {
  it('runs the job, then stores the marker result, summary, cost and session id', async () => {
    const u = makeOwner();
    const job = jobs.startJob(u, '  open the report  ');
    expect(job.status).toBe('running');
    expect(job.goal).toBe('open the report');
    expect(calls[0].kind).toBe('start');
    expect(calls[0].text).toContain('## The goal\nopen the report');
    expect(calls[0].text).toContain(u.name);
    expect(row(job.id).pid).toBe(5000);
    expect(row(job.id).token).toMatch(/^[0-9a-f]{48}$/);

    calls[0].resolve({
      ok: true,
      resultText: marker({ status: 'done', summary: 'Opened it', verified: ['saw it'], assumed: [], learned: ['x'] }),
      sessionId: 'sess-1',
      costUsd: 0.25,
    });
    await flush();
    const r = row(job.id);
    expect(r.status).toBe('done');
    expect(r.summary).toBe('Opened it');
    expect(JSON.parse(r.result)).toMatchObject({ status: 'done', verified: ['saw it'], learned: ['x'] });
    expect(r.cost_usd).toBeCloseTo(0.25);
    expect(r.claude_session_id).toBe('sess-1');
    expect(r.pid).toBeNull();
    expect(r.finished_at).not.toBeNull();
    expect(jobs._handles().size).toBe(0);
    expect(jobs.jobDetail(job.id)!.result).toMatchObject({ status: 'done', summary: 'Opened it' });
  });

  it('fails a job whose output has no marker, using the error or the text as the summary', async () => {
    const u = makeOwner();
    const job = jobs.startJob(u, 'go');
    calls[0].resolve({ ok: false, resultText: 'rambling', error: 'it crashed' });
    await flush();
    expect(row(job.id).status).toBe('failed');
    expect(row(job.id).summary).toBe('it crashed');
    expect(row(job.id).result).toBe('{}');
    expect(jobs.jobDetail(job.id)!.result).toBeNull();
  });

  it('fails a job whose promise rejects', async () => {
    const u = makeOwner();
    jobs.setDriver({
      start: () => ({ pid: null, promise: Promise.reject(new Error('boom')), cancel: () => {} }),
      resume: () => handle('resume', ''),
    });
    const job = jobs.startJob(u, 'go');
    await flush();
    expect(row(job.id)).toMatchObject({ status: 'failed', summary: 'boom' });
  });

  it('marks a needs_person result', async () => {
    const job = jobs.startJob(makeOwner(), 'go');
    calls[0].resolve({ ok: true, resultText: marker({ status: 'needs_person', summary: 'Which one?' }) });
    await flush();
    expect(row(job.id)).toMatchObject({ status: 'needs_person', summary: 'Which one?' });
  });

  it('rejects a second job for the same user while one is active, but not another user', () => {
    const u = makeOwner();
    jobs.startJob(u, 'one');
    expect(() => jobs.startJob(u, 'two')).toThrow(/already running/);
    expect(() => jobs.startJob(makeOwner(), 'other')).not.toThrow();
  });

  it('lets an owner or an admin operate, and refuses a member with 403', () => {
    expect(() => jobs.startJob(makeUser(), 'x')).toThrow(
      expect.objectContaining({ status: 403, message: 'only an owner or admin can operate this machine' }),
    );
    expect(() => jobs.startJob(makeUser({ role: 'admin' }), 'x')).not.toThrow();
    expect(() => jobs.startJob({ id: 999999, name: 'ghost' }, 'x')).toThrow(expect.objectContaining({ status: 403 }));
  });

  it('a new job clears an earlier stop instead of asking to resume', () => {
    const u = makeOwner();
    stop.halt('panic');
    expect(stop.halted()).toBe('panic');
    expect(jobs.startJob(u, 'x').status).toBe('running');
    expect(stop.halted()).toBeNull();
  });

  it('refuses an empty goal', () => {
    const u = makeOwner();
    expect(() => jobs.startJob(u, '   ')).toThrow(HttpError);
    expect(jobs.startJob(u, 'a'.repeat(5000)).goal).toBe('a'.repeat(4000) + ' ...[truncated]');
  });

  it('marks the job failed and rethrows when the driver cannot start', () => {
    const u = makeOwner();
    jobs.setDriver(null);
    expect(() => jobs.startJob(u, 'x')).toThrow('no operator is available on this machine');
    const [only] = jobs.listJobs(u.id);
    expect(only).toMatchObject({ status: 'failed', summary: 'no operator is available on this machine' });
  });

  it('lists newest first and finds the active job', () => {
    const u = makeOwner();
    const a = makeJob(u.id, { status: 'done' });
    const b = makeJob(u.id, { status: 'waiting' });
    expect(jobs.listJobs(u.id).map(j => j.id)).toEqual([b.id, a.id]);
    expect(jobs.activeJob(u.id)!.id).toBe(b.id);
  });
});

describe('confirmations', () => {
  it('parks the job waiting, then confirm resumes it through the driver', async () => {
    const u = makeOwner();
    const job = jobs.startJob(u, 'send it');
    const conf = jobs.requestConfirmation(job.id, 'type', { text: 'hi' }, 'type hi');
    expect(conf.verdict).toBe('pending');
    expect(row(job.id).status).toBe('waiting');
    // The parked process ending on its own is the end of a segment, not a result.
    calls[0].resolve({ ok: true, resultText: 'stopped talking' });
    await flush();
    expect(row(job.id).status).toBe('waiting');

    const resumed = jobs.confirm(job.id, conf.id, u);
    expect(resumed.status).toBe('running');
    expect(calls[1]).toMatchObject({ kind: 'resume', text: 'Confirmed: go ahead with type hi.' });
    expect(row(job.id).attempt).toBe(1);
    expect(jobs.jobDetail(job.id)!.confirmations[0]).toMatchObject({ verdict: 'allowed', decided_by: u.id });
    calls[1].resolve({ ok: true, resultText: marker({ status: 'done', summary: 'ok' }) });
    await flush();
    expect(row(job.id).status).toBe('done');
  });

  it('deny sends the Denied message', async () => {
    const u = makeOwner();
    const job = jobs.startJob(u, 'x');
    const conf = jobs.requestConfirmation(job.id, 'click', {}, 'click delete');
    calls[0].resolve({ ok: true });
    await flush();
    jobs.deny(job.id, conf.id, u);
    expect(calls[1].text).toBe('Denied: do not click delete. Choose another way, or finish and say what is left.');
    expect(jobs.jobDetail(job.id)!.confirmations[0].verdict).toBe('denied');
  });

  it('say resumes a waiting job with the typed hint and leaves the confirmation pending', async () => {
    const u = makeOwner({ name: 'Ada' });
    const job = jobs.startJob(u, 'x');
    const conf = jobs.requestConfirmation(job.id, 'click', {}, 'click delete');
    expect(() => jobs.say(job.id, makeOwner(), 'hi')).toThrow(/not your job/);
    calls[0].resolve({ ok: true });
    await flush();
    const resumed = jobs.say(job.id, u, 'use the other button');
    expect(resumed.status).toBe('running');
    expect(calls[1]).toMatchObject({ kind: 'resume', text: 'Ada says: use the other button' });
    expect(jobs.jobDetail(job.id)!.confirmations[0]).toMatchObject({ id: conf.id, verdict: 'pending' });
    expect(() => jobs.say(job.id, u, 'again')).toThrow(/not waiting/);
    expect(() => jobs.say(999999, u, 'x')).toThrow(/not found/);
  });

  it('holds a confirm that arrives before the segment settles, then resumes when it ends', async () => {
    const u = makeOwner();
    const job = jobs.startJob(u, 'send it');
    const conf = jobs.requestConfirmation(job.id, 'type', { text: 'hi' }, 'type hi');
    const held = jobs.confirm(job.id, conf.id, u);
    expect(held.status).toBe('waiting');
    expect(calls).toHaveLength(1);
    expect(jobs.jobDetail(job.id)!.confirmations[0].verdict).toBe('allowed');

    calls[0].resolve({ ok: true, sessionId: 'sess-1', costUsd: 0.1 });
    await flush();
    expect(calls[1]).toMatchObject({ kind: 'resume', text: 'Confirmed: go ahead with type hi.' });
    expect(row(job.id).status).toBe('running');
    expect(row(job.id).claude_session_id).toBe('sess-1');
  });

  it('holds a hint the same way, and a stop drops it', async () => {
    const u = makeOwner({ name: 'Ada' });
    const job = jobs.startJob(u, 'x');
    jobs.requestConfirmation(job.id, 'click', {}, 'click delete');
    expect(jobs.say(job.id, u, 'use the menu').status).toBe('waiting');
    expect(calls).toHaveLength(1);
    calls[0].resolve({ ok: true });
    await flush();
    expect(calls[1]).toMatchObject({ kind: 'resume', text: 'Ada says: use the menu' });

    const other = jobs.startJob(makeOwner(), 'y');
    const conf = jobs.requestConfirmation(other.id, 't', {}, 's');
    jobs.confirm(other.id, conf.id, { id: other.user_id });
    jobs.stopJob(other.id);
    await flush();
    expect(calls.filter(c => c.kind === 'resume')).toHaveLength(1);
  });

  it('stores the session id from the init event before any settle', () => {
    jobs.setDriver({
      start: (_job, _prompt, onEvent) => {
        onEvent({ type: 'init', model: 'm', session_id: 'early-1' });
        return handle('start', '');
      },
      resume: (_job, message) => handle('resume', message),
    });
    const job = jobs.startJob(makeOwner(), 'x');
    expect(row(job.id).claude_session_id).toBe('early-1');
  });

  it('guards the preconditions', () => {
    const u = makeOwner();
    const job = jobs.startJob(u, 'x');
    const conf = jobs.requestConfirmation(job.id, 't', {}, 's');
    expect(() => jobs.requestConfirmation(job.id, 't', {}, 's')).toThrow(/not running/);
    expect(() => jobs.requestConfirmation(999999, 't', {}, 's')).toThrow(/not found/);
    expect(() => jobs.confirm(job.id, conf.id, makeOwner())).toThrow(/not your job/);
    expect(() => jobs.confirm(job.id, 999999, u)).toThrow(/not found/);
    jobs.confirm(job.id, conf.id, u);
    expect(() => jobs.confirm(job.id, conf.id, u)).toThrow(/already decided/);
  });

  it('consumes an allowed confirmation once, matching key-reordered input', () => {
    const u = makeOwner();
    const job = jobs.startJob(u, 'x');
    const conf = jobs.requestConfirmation(job.id, 'type', { a: 1, b: { c: 2, d: 3 } }, 's');
    expect(jobs.consumeConfirmation(job.id, 'type', { a: 1, b: { c: 2, d: 3 } })).toBe(false);
    jobs.confirm(job.id, conf.id, u);
    expect(jobs.consumeConfirmation(job.id, 'type', { b: { d: 3, c: 2 }, a: 1 })).toBe(true);
    expect(jobs.consumeConfirmation(job.id, 'type', { a: 1, b: { c: 2, d: 3 } })).toBe(false);
    expect(jobs.jobDetail(job.id)!.confirmations[0].verdict).toBe('used');
  });
});

describe('the retry on the deep model', () => {
  const failed = (summary: string) => marker({ status: 'failed', summary });

  it('starts a second run at attempt 2 with the first summary, and a retry event', async () => {
    const u = makeOwner({ name: 'Ada' });
    const job = jobs.startJob(u, 'file the report');
    const seen: Record<string, unknown>[] = [];
    const l = (p: { event: Record<string, unknown> }) => seen.push(p.event);
    bus.on('job_event', l);
    try {
      calls[0].resolve({ ok: true, resultText: failed('Could not find the report'), sessionId: 's1', costUsd: 0.3 });
      await flush();
    } finally {
      bus.off('job_event', l);
    }
    expect(calls).toHaveLength(2);
    expect(calls[1].kind).toBe('start');
    expect(calls[1].text).toContain('## A first attempt failed\nCould not find the report');
    expect(calls[1].text).toContain('Ada');
    expect(row(job.id)).toMatchObject({ status: 'running', attempt: 2, model: '', claude_session_id: null, pid: 5001 });
    expect(row(job.id).cost_usd).toBeCloseTo(0.3);
    expect(seen).toContainEqual(
      expect.objectContaining({ type: 'retry', attempt: 2, prior: 'Could not find the report' }),
    );
  });

  it('finishes the job as failed when the second attempt fails too', async () => {
    const job = jobs.startJob(makeOwner(), 'x');
    calls[0].resolve({ ok: true, resultText: failed('first'), costUsd: 0.1 });
    await flush();
    calls[1].resolve({ ok: true, resultText: failed('second'), costUsd: 0.2 });
    await flush();
    expect(calls).toHaveLength(2);
    expect(row(job.id)).toMatchObject({ status: 'failed', summary: 'second', attempt: 2 });
    expect(row(job.id).cost_usd).toBeCloseTo(0.3);
  });

  it('does not retry a stopped operator, a crash, or a needs_person result', async () => {
    const a = jobs.startJob(makeOwner(), 'x');
    calls[0].resolve({ ok: false, error: 'crashed' });
    await flush();
    expect(row(a.id)).toMatchObject({ status: 'failed', attempt: 1 });
    const b = jobs.startJob(makeOwner(), 'y');
    calls[1].resolve({ ok: true, resultText: marker({ status: 'needs_person', summary: 'which?' }) });
    await flush();
    expect(row(b.id).status).toBe('needs_person');
    expect(calls).toHaveLength(2);
  });
});

describe('a parked job whose process settles', () => {
  function park() {
    const u = makeOwner();
    const job = jobs.startJob(u, 'x');
    jobs.requestConfirmation(job.id, 't', {}, 's');
    return { u, job };
  }

  it('keeps waiting at the end of a segment, storing session and cost and clearing the pid', async () => {
    const { job } = park();
    calls[0].resolve({ ok: true, resultText: 'asked', sessionId: 'sess-9', costUsd: 0.1 });
    await flush();
    const r = row(job.id);
    expect(r).toMatchObject({ status: 'waiting', claude_session_id: 'sess-9', pid: null });
    expect(r.cost_usd).toBeCloseTo(0.1);
    // stopping it later has no stale pid to kill
    jobs.stopJob(job.id);
    expect(killTree).not.toHaveBeenCalled();
  });

  it('fails the job when the process crashes while waiting', async () => {
    const { job } = park();
    calls[0].resolve({ ok: false, error: 'crashed' });
    await flush();
    expect(row(job.id)).toMatchObject({ status: 'failed', summary: 'crashed' });
  });

  it('finishes the job when a result marker arrives while waiting', async () => {
    const { job } = park();
    calls[0].resolve({ ok: true, resultText: marker({ status: 'done', summary: 'all done' }), costUsd: 0.2 });
    await flush();
    expect(row(job.id)).toMatchObject({ status: 'done', summary: 'all done' });
    expect(row(job.id).cost_usd).toBeCloseTo(0.2);
  });

  it('halt() does not kill a pid for a waiting job whose segment ended', async () => {
    const { job } = park();
    calls[0].resolve({ ok: true, resultText: 'asked' });
    await flush();
    stop.halt('x');
    expect(row(job.id).status).toBe('stopped');
    expect(killTree).not.toHaveBeenCalled();
  });
});

describe('stop and recovery', () => {
  it('stopJob cancels the handle, kills the pid, and a later settle changes nothing', async () => {
    const job = jobs.startJob(makeOwner(), 'x');
    const out = jobs.stopJob(job.id);
    expect(out.status).toBe('stopped');
    expect(calls[0].cancel).toHaveBeenCalled();
    expect(killTree).toHaveBeenCalledWith(5000);
    calls[0].resolve({ ok: true, resultText: marker({ status: 'done', summary: 'late' }) });
    await flush();
    expect(row(job.id).status).toBe('stopped');
    expect(jobs.stopJob(job.id).status).toBe('stopped');
    expect(() => jobs.stopJob(999999)).toThrow(/not found/);
  });

  it('halt() stops the job, cancels its handle, and emits a stopped job_event', () => {
    const u = makeOwner();
    const job = jobs.startJob(u, 'x');
    const seen: Array<{ job_id: number; user_id: number; event: Record<string, unknown> }> = [];
    const l = (p: (typeof seen)[number]) => seen.push(p);
    bus.on('job_event', l);
    try {
      stop.halt('enough');
    } finally {
      bus.off('job_event', l);
    }
    expect(row(job.id).status).toBe('stopped');
    expect(calls[0].cancel).toHaveBeenCalled();
    expect(seen).toContainEqual({
      job_id: job.id,
      user_id: u.id,
      event: expect.objectContaining({ type: 'status', status: 'stopped', reason: 'enough' }),
    });
  });

  it('halt() and stopJob() kill both hosts, then release on a fresh one', async () => {
    const host = new FakeHost();
    const browser = new FakeHost();
    hostModule.setHost(host);
    browserModule.setBrowser(browser);
    try {
      const u = makeOwner();
      stop.halt('enough');
      expect([host.stops, browser.stops]).toEqual([1, 1]);
      expect(host.calls.map(c => c.op)).toEqual(['release']);
      const job = jobs.startJob(u, 'x');
      jobs.stopJob(job.id);
      expect([host.stops, browser.stops]).toEqual([2, 2]);
      expect(host.calls.map(c => c.op)).toEqual(['release', 'release']);
    } finally {
      hostModule.setHost(new hostModule.NullHost());
      browserModule.setBrowser(new hostModule.NullHost());
    }
  });

  it('recoverJobs fails stale running and waiting jobs and leaves finished ones', () => {
    const u = makeOwner();
    const a = makeJob(u.id, { status: 'running' });
    const b = makeJob(u.id, { status: 'waiting' });
    const c = makeJob(u.id, { status: 'done' });
    expect(jobs.recoverJobs()).toBe(2);
    expect(row(a.id)).toMatchObject({ status: 'failed', summary: 'Friday restarted while this was running' });
    expect(row(b.id).status).toBe('failed');
    expect(row(c.id).status).toBe('done');
  });
});

describe('parseJobResult', () => {
  it('rejects a bad status or missing summary', () => {
    expect(jobs.parseJobResult(marker({ status: 'weird', summary: 's' }))).toBeNull();
    expect(jobs.parseJobResult(marker({ status: 'done' }))).toBeNull();
    expect(jobs.parseJobResult('no marker here')).toBeNull();
    expect(jobs.parseJobResult(undefined)).toBeNull();
    expect(jobs.parseJobResult(marker({ status: 'done', summary: 's', verified: 'nope' }))).toBeNull();
  });

  it('clips the summary, items and list length', () => {
    const r = jobs.parseJobResult(
      marker({
        status: 'done',
        summary: 's'.repeat(3000),
        verified: Array.from({ length: 30 }, () => 'v'.repeat(400)),
      }),
    )!;
    expect(r.summary).toBe('s'.repeat(2000) + ' ...[truncated]');
    expect(r.verified).toHaveLength(20);
    expect(r.verified[0]).toBe('v'.repeat(300) + ' ...[truncated]');
    expect(r.assumed).toEqual([]);
  });
});

describe('memories in a job', () => {
  it('keeps the memory ids across a resume and counts a memory as used only once', async () => {
    const assistantMemory = await import('../assistantMemory.js');
    run('DELETE FROM assistant_memories');
    const u = makeOwner();
    const m = assistantMemory.remember(u.id, 'The quarterly report template lives in Documents');
    const job = jobs.startJob(u, 'open the quarterly report template');
    expect(JSON.parse(row(job.id).memories_used)).toEqual([m.id]);
    // A later segment whose recall finds nothing new must not drop the first one's ids.
    run('UPDATE assistant_jobs SET goal = ? WHERE id = ?', 'something unrelated entirely', job.id);
    const conf = jobs.requestConfirmation(job.id, 't', {}, 's');
    await flush();
    calls[0].resolve({ ok: true, resultText: 'paused' });
    await flush();
    jobs.confirm(job.id, conf.id, u);
    expect(JSON.parse(row(job.id).memories_used)).toEqual([m.id]);
    expect(
      one<{ times_used: number }>('SELECT times_used FROM assistant_memories WHERE id = ?', m.id)?.times_used,
    ).toBe(1);
  });

  it('writes the recalled ids into memories_used on start, and forms memories when it finishes done', async () => {
    const assistantMemory = await import('../assistantMemory.js');
    const form = vi.spyOn(assistantMemory, 'form').mockResolvedValue([]);
    run('DELETE FROM assistant_memories');
    const u = makeOwner();
    const m = assistantMemory.remember(u.id, 'The quarterly report template lives in Documents');
    const job = jobs.startJob(u, 'open the quarterly report template');
    expect(JSON.parse(row(job.id).memories_used)).toEqual([m.id]);
    expect(calls[0].text).toContain(`[M${m.id}] (fact) The quarterly report template lives in Documents`);
    expect(
      one<{ times_used: number }>('SELECT times_used FROM assistant_memories WHERE id = ?', m.id)?.times_used,
    ).toBe(1);

    calls[0].resolve({
      ok: true,
      resultText: marker({
        status: 'done',
        summary: 'Opened it',
        verified: [],
        assumed: [],
        learned: ['it is a docx'],
      }),
    });
    await flush();
    expect(form).toHaveBeenCalledTimes(1);
    const [who, input] = form.mock.calls[0];
    expect(who).toEqual({ id: u.id, name: u.name });
    expect(input).toMatchObject({ source: 'job', sourceId: job.id });
    expect(input.transcript).toBe('open the quarterly report template\nOpened it\nit is a docx');
    form.mockRestore();
  });
});

describe('skills in a job', () => {
  const seedSkill = (userId: number) => {
    const now = new Date().toISOString();
    return insert('skills', {
      user_id: userId,
      name: 'Rename files',
      description: 'Rename many files at once',
      keywords: '["rename"]',
      body: '1. List.',
      created_at: now,
      updated_at: now,
    });
  };

  it('writes the matched skill ids into skills_used on start, and credits and proposes when it finishes', async () => {
    const skills = await import('../skills.js');
    const used = vi.spyOn(skills, 'used');
    const propose = vi.spyOn(skills, 'propose').mockResolvedValue(null);
    run('DELETE FROM skills');
    const u = makeOwner();
    const id = seedSkill(u.id);
    const job = jobs.startJob(u, 'rename the files in Downloads');
    expect(JSON.parse(row(job.id).skills_used)).toEqual([id]);
    expect(calls[0].text).toContain(`### Rename files (skill #${id}, v1)`);

    calls[0].resolve({
      ok: true,
      resultText: marker({ status: 'done', summary: 'Renamed', verified: [], assumed: [], learned: [] }),
    });
    await flush();
    expect(used).toHaveBeenCalledWith(u.id, [id], 'done');
    expect(propose).toHaveBeenCalledTimes(1);
    expect(propose.mock.calls[0][0]).toMatchObject({ id: job.id, status: 'done' });
    expect(propose.mock.calls[0][1]).toEqual({ id: u.id, name: u.name });
    used.mockRestore();
    propose.mockRestore();
  });

  it('writes an empty list when nothing matches, and does not propose for needs_person', async () => {
    const skills = await import('../skills.js');
    const used = vi.spyOn(skills, 'used');
    const propose = vi.spyOn(skills, 'propose').mockResolvedValue(null);
    const u = makeOwner();
    const job = jobs.startJob(u, 'water the plants');
    expect(JSON.parse(row(job.id).skills_used)).toEqual([]);
    calls[0].resolve({
      ok: true,
      resultText: marker({ status: 'needs_person', summary: 'Need a code', verified: [], assumed: [], learned: [] }),
    });
    await flush();
    expect(used).not.toHaveBeenCalled();
    expect(propose).not.toHaveBeenCalled();
    used.mockRestore();
    propose.mockRestore();
  });

  it('counts a stopped job against the skill it used', async () => {
    const skills = await import('../skills.js');
    const used = vi.spyOn(skills, 'used');
    run('DELETE FROM skills');
    const u = makeOwner();
    const id = seedSkill(u.id);
    const job = jobs.startJob(u, 'rename the files in Downloads');
    jobs.stopJob(job.id);
    expect(used).toHaveBeenCalledWith(u.id, [id], 'stopped');
    used.mockRestore();
  });
});

describe('skills across a resume', () => {
  it('keeps earlier skill ids on resume and credits each skill exactly once at the end', async () => {
    const skills = await import('../skills.js');
    const propose = vi.spyOn(skills, 'propose').mockResolvedValue(null);
    run('DELETE FROM skills');
    const u = makeOwner();
    const now = new Date().toISOString();
    const id = insert('skills', {
      user_id: u.id,
      name: 'Rename files',
      description: 'Rename many files at once',
      keywords: '["rename"]',
      body: '1. List.',
      created_at: now,
      updated_at: now,
    });
    const job = jobs.startJob(u, 'rename the files in Downloads');
    update('assistant_jobs', job.id, { skills_used: JSON.stringify([id, 9999]) });
    const conf = jobs.requestConfirmation(job.id, 'fs.delete', { path: 'x' }, 'delete x');
    calls[0].resolve({ ok: true });
    await flush();
    jobs.confirm(job.id, conf.id, u);
    expect(JSON.parse(row(job.id).skills_used)).toEqual([id, 9999]);

    calls[1].resolve({
      ok: true,
      resultText: marker({ status: 'done', summary: 'Renamed', verified: [], assumed: [], learned: [] }),
    });
    await flush();
    expect(row(job.id).status).toBe('done');
    jobs.stopJob(job.id);
    jobs.finishJob(job.id, { ok: true });
    const s = one<{ times_used: number; times_succeeded: number }>(
      'SELECT times_used, times_succeeded FROM skills WHERE id = ?',
      id,
    )!;
    expect(s).toEqual({ times_used: 1, times_succeeded: 1 });
    expect(propose).toHaveBeenCalledTimes(1);
    propose.mockRestore();
  });
});
