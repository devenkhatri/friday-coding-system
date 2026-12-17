import { describe, it, expect, beforeEach, vi } from 'vitest';
import { one, run } from '../../db.js';
import type { AssistantJobRow } from '../../db/rows.js';
import { makeJob, makeUser } from '../../test/fixtures.js';

const killTree = vi.fn();
vi.mock('../claude.js', () => ({
  runClaude: vi.fn(),
  killTree: (...args: unknown[]) => killTree(...args),
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
}));

const stop = await import('./stop.js');
const { setHost, NullHost } = await import('./host.js');
const { FakeHost } = await import('../../test/fakeHost.js');

const status = (id: number) => one<AssistantJobRow>('SELECT * FROM assistant_jobs WHERE id = ?', id)!;

beforeEach(() => {
  killTree.mockReset();
  for (const t of ['assistant_jobs', 'tool_executions', 'settings']) run(`DELETE FROM ${t}`);
  stop.clear();
  setHost(new NullHost());
});

describe('halt', () => {
  it('stops running and waiting jobs, leaves finished ones, kills each pid, and sets the flag', () => {
    const u = makeUser().id;
    const running = makeJob(u, { status: 'running', pid: 111 });
    const waiting = makeJob(u, { status: 'waiting', pid: 222 });
    const noPid = makeJob(u, { status: 'running' });
    const done = makeJob(u, { status: 'done', pid: 333 });
    const out = stop.halt('user pressed stop');
    expect(out).toEqual({ jobs: 3, pids: [111, 222] });
    expect(killTree).toHaveBeenCalledTimes(2);
    expect(killTree).toHaveBeenCalledWith(111);
    expect(killTree).toHaveBeenCalledWith(222);
    for (const j of [running, waiting, noPid]) {
      expect(status(j.id).status).toBe('stopped');
      expect(status(j.id).finished_at).toBeTruthy();
    }
    expect(status(done.id).status).toBe('done');
    expect(stop.halted()).toBe('user pressed stop');
    stop.clear();
    expect(stop.halted()).toBeNull();
  });

  it('keeps stopping jobs when a kill throws', () => {
    const u = makeUser().id;
    const first = makeJob(u, { pid: 1 });
    const second = makeJob(u, { pid: 2 });
    killTree.mockImplementationOnce(() => {
      throw new Error('kill failed');
    });
    const out = stop.halt('x');
    expect(out.jobs).toBe(2);
    expect(out.pids).toEqual([2]);
    expect(status(first.id).status).toBe('stopped');
    expect(status(second.id).status).toBe('stopped');
  });

  it('uses "stopped" for an empty reason and releases the host without awaiting it', () => {
    const call = vi.fn().mockRejectedValue(new Error('gone'));
    setHost({ platform: 'test', supported: true, operable: true, call, displays: () => [], stop: () => {} });
    stop.halt('');
    expect(stop.halted()).toBe('stopped');
    expect(call).toHaveBeenCalledWith('release', {});
  });
});

describe('halt release', () => {
  it('does not call release on an unsupported host, and does on a supported one', () => {
    const nullHost = new NullHost();
    const spy = vi.spyOn(nullHost, 'call');
    setHost(nullHost);
    stop.halt('x');
    expect(spy).not.toHaveBeenCalled();
    const fake = new FakeHost();
    setHost(fake);
    stop.halt('x');
    expect(fake.calls).toEqual([{ op: 'release', args: {} }]);
  });
});

describe('stop token', () => {
  it('is stable, accepted, and rejects wrong or empty values', () => {
    const t = stop.ensureStopToken();
    expect(t).toMatch(/^[0-9a-f]{48}$/);
    expect(stop.ensureStopToken()).toBe(t);
    expect(stop.verifyStopToken(t)).toBe(true);
    expect(stop.verifyStopToken('wrong')).toBe(false);
    expect(stop.verifyStopToken('')).toBe(false);
    expect(stop.verifyStopToken(null)).toBe(false);
    expect(stop.verifyStopToken(undefined)).toBe(false);
  });
});
