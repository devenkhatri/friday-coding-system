import { describe, it, expect, vi } from 'vitest';
import { BrainReadiness } from './brainReadiness';
import type { AssistantBrainStatus } from '../api';

// A small manual clock, in the same shape as proactive.test.ts's harness, so the
// poller can be driven a millisecond at a time without a real network or timer.
function harness(respond: () => Promise<AssistantBrainStatus>) {
  let now = 0;
  const changes: string[] = [];
  const timers = new Map<number, { at: number; fn: () => void }>();
  let next = 1;
  const readiness = new BrainReadiness({
    fetchStatus: respond,
    onChange: status => changes.push(status),
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = next++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: id => {
      timers.delete(id);
    },
  });
  return {
    readiness,
    changes,
    pendingTimers: () => timers.size,
    // Runs every timer due by `end`, in order, the way a real clock would -
    // including ones a fired timer schedules for before `end` itself.
    async advance(ms: number) {
      const end = now + ms;
      for (;;) {
        let due: [number, { at: number; fn: () => void }] | null = null;
        for (const e of timers) if (e[1].at <= end && (!due || e[1].at < due[1].at)) due = e;
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        // Let the fetch promise's .then/.catch run before looking for the next timer.
        await Promise.resolve();
        await Promise.resolve();
      }
      now = end;
    },
  };
}

const status = (over: Partial<AssistantBrainStatus> = {}): AssistantBrainStatus => ({
  talk: 'warming',
  query: 'ready',
  ready: false,
  ...over,
});

describe('BrainReadiness', () => {
  it('polls every 1.5s, reports cold/warming as it goes, and stops the moment it is ready', async () => {
    const calls: number[] = [];
    let n = 0;
    const h = harness(async () => {
      n++;
      calls.push(n);
      if (n === 1) return status({ talk: 'cold' });
      if (n === 2) return status({ talk: 'warming' });
      return status({ talk: 'ready', ready: true });
    });

    h.readiness.start();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.changes).toEqual(['cold']);

    await h.advance(1500);
    expect(h.changes).toEqual(['cold', 'warming']);

    await h.advance(1500);
    expect(h.changes).toEqual(['cold', 'warming', 'ready']);

    // Nothing left scheduled - polling for a brain that is already ready would
    // just be load on the server for no reason.
    expect(h.pendingTimers()).toBe(0);
    await h.advance(10_000);
    expect(calls).toHaveLength(3);
  });

  it('backs off to 5s between polls once a cold start has run past 20s', async () => {
    const h = harness(async () => status({ talk: 'warming' }));
    h.readiness.start();
    await Promise.resolve();
    await Promise.resolve();

    // Before 20s: still the fast 1.5s rate.
    await h.advance(18_000);
    const fastPolls = h.changes.length;
    expect(fastPolls).toBeGreaterThan(1);

    // Push well past the 20s mark and count how many polls land in one 10s
    // window - at 5s apart that is 2, at 1.5s apart it would be 6 or 7.
    await h.advance(2_000); // crosses 20s
    const before = h.changes.length;
    await h.advance(10_000);
    const after = h.changes.length - before;
    expect(after).toBeLessThanOrEqual(3);
    expect(after).toBeGreaterThanOrEqual(1);
  });

  it('stops polling on demand and starts fresh, at the fast rate, when asked again', async () => {
    const h = harness(async () => status({ talk: 'warming' }));
    h.readiness.start();
    await Promise.resolve();
    await Promise.resolve();
    h.readiness.stop();
    expect(h.pendingTimers()).toBe(0);

    await h.advance(10_000);
    expect(h.changes).toEqual(['warming']); // no more calls after stop

    // A turn failing, or the panel reopening after a long gap, restarts it -
    // and the restart polls again immediately rather than waiting out whatever
    // backoff the previous run had reached.
    h.readiness.start();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.changes).toEqual(['warming', 'warming']);
    await h.advance(1500);
    expect(h.changes).toEqual(['warming', 'warming', 'warming']);
  });

  it('keeps polling at the same rate through a dropped request rather than guessing a status', async () => {
    let fail = true;
    const h = harness(async () => {
      if (fail) {
        fail = false;
        throw new Error('network error');
      }
      return status({ talk: 'ready', ready: true });
    });
    h.readiness.start();
    await Promise.resolve();
    await Promise.resolve();
    expect(h.changes).toEqual([]); // a dropped request reports nothing

    await h.advance(1500);
    expect(h.changes).toEqual(['ready']);
  });
});

// A sanity check that the class is usable with the real global timers too -
// the provider wires window.setTimeout/clearTimeout directly.
describe('BrainReadiness with real timers', () => {
  it('resolves against Date.now() and window timers without throwing', async () => {
    vi.useFakeTimers();
    try {
      const onChange = vi.fn();
      const readiness = new BrainReadiness({
        fetchStatus: () => Promise.resolve(status({ talk: 'ready', ready: true })),
        onChange,
        now: () => Date.now(),
        setTimeout: (fn, ms) => window.setTimeout(fn, ms),
        clearTimeout: id => window.clearTimeout(id),
      });
      readiness.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(onChange).toHaveBeenCalledWith('ready');
    } finally {
      vi.useRealTimers();
    }
  });
});
