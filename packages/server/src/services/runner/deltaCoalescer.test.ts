import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DeltaCoalescer } from './deltaCoalescer.js';

// The CLI writes one text_delta per token with --include-partial-messages -
// far too fast to put each one on the SSE bus and the run file on its own
// (docs/task-chat-plan.md step 1). DeltaCoalescer gathers a turn's deltas for
// a short window and flushes them as one merged piece of text.

describe('DeltaCoalescer', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('merges deltas for the same turn arriving within the window into one flush', () => {
    const flushes: { turn: string; text: string }[] = [];
    const c = new DeltaCoalescer({ windowMs: 100, onFlush: d => flushes.push(d) });

    c.delta('t1', 'Hel');
    c.delta('t1', 'lo');
    vi.advanceTimersByTime(99);
    expect(flushes).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(flushes).toEqual([{ turn: 't1', text: 'Hello' }]);
  });

  it('flushes immediately when the settled event for the turn arrives, before the window elapses', () => {
    const flushes: { turn: string; text: string }[] = [];
    const c = new DeltaCoalescer({ windowMs: 100, onFlush: d => flushes.push(d) });

    c.delta('t1', 'Hel');
    c.delta('t1', 'lo');
    c.settle('t1');
    expect(flushes).toEqual([{ turn: 't1', text: 'Hello' }]);

    // The window elapsing afterwards must not produce a second, empty flush.
    vi.advanceTimersByTime(200);
    expect(flushes).toEqual([{ turn: 't1', text: 'Hello' }]);
  });

  it('settling a turn with nothing buffered is a no-op', () => {
    const flushes: { turn: string; text: string }[] = [];
    const c = new DeltaCoalescer({ windowMs: 100, onFlush: d => flushes.push(d) });

    c.settle('nothing-pending');
    expect(flushes).toEqual([]);
  });

  it('flushes every pending turn when the handle ends', () => {
    const flushes: { turn: string; text: string }[] = [];
    const c = new DeltaCoalescer({ windowMs: 100, onFlush: d => flushes.push(d) });

    c.delta('t1', 'a');
    c.delta('t2', 'b');
    c.end();

    expect(flushes.sort((a, b) => a.turn.localeCompare(b.turn))).toEqual([
      { turn: 't1', text: 'a' },
      { turn: 't2', text: 'b' },
    ]);
  });

  // Fix round 1, finding minor: end() must close the coalescer, not just
  // flush what happens to be buffered at that moment - a delta arriving for
  // this attempt after its handle is gone (a straggling line the drain loop
  // picks up after the process has already exited) must not arm a fresh timer
  // and eventually emit for an attempt that is already finished.
  it('ignores deltas and settles that arrive after end()', () => {
    const flushes: { turn: string; text: string }[] = [];
    const c = new DeltaCoalescer({ windowMs: 100, onFlush: d => flushes.push(d) });

    c.delta('t1', 'before');
    c.end();
    expect(flushes).toEqual([{ turn: 't1', text: 'before' }]);

    c.delta('t1', 'after');
    c.settle('t1');
    vi.advanceTimersByTime(200);

    expect(flushes).toEqual([{ turn: 't1', text: 'before' }]);
  });

  it('keeps two interleaved turns separate rather than mixing their text', () => {
    const flushes: { turn: string; text: string }[] = [];
    const c = new DeltaCoalescer({ windowMs: 100, onFlush: d => flushes.push(d) });

    c.delta('t1', 'A1');
    c.delta('t2', 'B1');
    c.delta('t1', 'A2');
    c.settle('t1');
    c.delta('t2', 'B2');
    c.settle('t2');

    expect(flushes).toEqual([
      { turn: 't1', text: 'A1A2' },
      { turn: 't2', text: 'B1B2' },
    ]);
  });
});
