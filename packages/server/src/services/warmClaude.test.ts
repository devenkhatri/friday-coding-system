import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as warm from './warmClaude.js';

// The warm pool talks to a fake CLI that speaks the stream-json protocol, so
// the contract that matters is exercised for real: many turns on one process,
// per-turn cost deltas, serialized turns, and recovery when the process dies.

beforeAll(() => {
  process.env.FRIDAY_FAKE_CLAUDE = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../test/fake-claude.mjs',
  );
});
afterAll(() => {
  delete process.env.FRIDAY_FAKE_CLAUDE;
});

describe('warm claude', () => {
  it('answers several turns on one process and reports the cost of each turn, not the running total', async () => {
    const key = 'test:a';
    expect(warm.isFresh(key)).toBe(true);
    const a = await warm.warmTurn(key, 'first');
    expect(a.text).toBe('echo: first');
    expect(a.cost).toBeCloseTo(0.01, 5);
    expect(a.sessionId).toBe('fake-session-1');
    expect(warm.isFresh(key)).toBe(false);
    const b = await warm.warmTurn(key, 'second');
    expect(b.text).toBe('echo: second');
    expect(b.cost).toBeCloseTo(0.01, 5);
    expect(warm.warmStats().sessions).toBe(1);
    warm.endWarm(key);
    expect(warm.warmStats().sessions).toBe(0);
  });

  it('serializes concurrent turns on the same key in order', async () => {
    const key = 'test:b';
    const [x, y, z] = await Promise.all([
      warm.warmTurn(key, 'one'),
      warm.warmTurn(key, 'two'),
      warm.warmTurn(key, 'three'),
    ]);
    expect([x.text, y.text, z.text]).toEqual(['echo: one', 'echo: two', 'echo: three']);
    warm.endWarm(key);
  });

  it('rejects a failed turn and keeps the session; rejects and drops the session when the process dies', async () => {
    const key = 'test:c';
    await expect(warm.warmTurn(key, 'please fail')).rejects.toThrow(/boom/);
    expect(warm.warmStats().sessions).toBe(1);
    await expect(warm.warmTurn(key, 'now crash')).rejects.toThrow(/warm session ended/);
    expect(warm.warmStats().sessions).toBe(0);
    // The next turn gets a fresh process.
    expect(warm.isFresh(key)).toBe(true);
    const r = await warm.warmTurn(key, 'again');
    expect(r.text).toBe('echo: again');
    warm.endWarm(key);
  });

  it('prewarm starts the process and sends only the warm-up, never a real turn on its own', async () => {
    const key = 'test:d';
    warm.prewarm(key);
    expect(warm.warmStats().sessions).toBe(1);
    expect(warm.isFresh(key)).toBe(true);
    const r = await warm.warmTurn(key, 'hi');
    expect(r.text).toBe('echo: hi');
    warm.endWarm(key);
  });

  // Step 4.2: the assistant speaks the first sentence of a reply while the rest
  // is still being written, which it can only do if the CLI is told to report
  // partial messages and this pool passes them on. The fake writes those lines
  // only when --include-partial-messages is on its argv, so seeing them here is
  // also how the flag itself is checked.
  it('reports the answer as it is written, then resolves with the whole of it', async () => {
    const key = 'test:e';
    const deltas: string[] = [];
    const r = await warm.warmTurn(key, 'reply with <<REPLY>>Two are in review.', { onDelta: t => deltas.push(t) });
    expect(r.text).toBe('Two are in review.');
    expect(deltas.join('')).toBe('Two are in review.');
    // Written a piece at a time, not handed over in one lump at the end.
    expect(deltas.length).toBeGreaterThan(1);
    warm.endWarm(key);
  });

  it('answers a caller that wants no deltas exactly as it did before', async () => {
    const key = 'test:f';
    const r = await warm.warmTurn(key, 'reply with <<REPLY>>Two are in review.');
    expect(r.text).toBe('Two are in review.');
    warm.endWarm(key);
  });

  // Step 6.4: a warm session may now be given Read (assistant.ts's screenshot
  // pass), and the pool must not leak a process when the tools a caller asks
  // for on the same key change turn to turn.
  it('answers turns that ask for different tools on the same key without leaking a process', async () => {
    const key = 'test:g';
    const a = await warm.warmTurn(key, 'first', { allowedTools: ['Read'] });
    expect(a.text).toBe('echo: first');
    expect(warm.warmStats().sessions).toBe(1);
    const b = await warm.warmTurn(key, 'second', { allowedTools: [] });
    expect(b.text).toBe('echo: second');
    expect(warm.warmStats().sessions).toBe(1);
    warm.endWarm(key);
  });

  // Voice latency (docs/voice-fix-plan.md, Findings B): a warm process used to
  // load every MCP server the machine had configured and think for seconds
  // before its first word, because nothing here restricted either. A caller
  // that wants a plain brain instead just replaces the same session, the same
  // way a model or tools change already does.
  it('replaces the session, not just its options, when the system prompt changes on the same key', async () => {
    const key = 'test:h';
    const a = await warm.warmTurn(key, 'first', { systemPrompt: 'You are Friday.' });
    expect(a.text).toBe('echo: first');
    expect(warm.warmStats().sessions).toBe(1);
    const b = await warm.warmTurn(key, 'second', { systemPrompt: 'You are a different brain.' });
    expect(b.text).toBe('echo: second');
    expect(warm.warmStats().sessions).toBe(1);
    warm.endWarm(key);
  });
});

// The warm pool talks to the fake CLI over pipes, not the NDJSON file
// claude.test.ts reads its argv back from, so a plain-brain spawn's argv and
// env are asserted the way the fake CLI itself offers them back: written to a
// file named by FRIDAY_FAKE_CLAUDE_ARGV_FILE (see fake-claude.mjs).
describe('the plain-brain options', () => {
  function withArgvFile(): {
    file: string;
    read: () => { argv: string[]; env: { MAX_THINKING_TOKENS: string | null } };
  } {
    const file = path.join(os.tmpdir(), `fake-claude-argv-${process.pid}-${Date.now()}-${Math.random()}.json`);
    process.env.FRIDAY_FAKE_CLAUDE_ARGV_FILE = file;
    return { file, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
  }

  it('spawns with --system-prompt, an isolated MCP config and thinking off when asked', async () => {
    const key = 'test:plain-brain';
    const { file, read } = withArgvFile();
    try {
      await warm.warmTurn(key, 'hi', { systemPrompt: 'You are Friday.', noMcp: true, allowedTools: ['Read'] });
      const { argv, env } = read();
      const systemPromptAt = argv.indexOf('--system-prompt');
      expect(argv[systemPromptAt + 1]).toBe('You are Friday.');
      const mcpConfigAt = argv.indexOf('--mcp-config');
      expect(argv[mcpConfigAt + 1]).toMatch(/[/\\]mcp[/\\]none\.json$/);
      // --strict-mcp-config comes right after the config file, exactly as the
      // cold path already sends it (claude.ts).
      expect(argv[mcpConfigAt + 2]).toBe('--strict-mcp-config');
      expect(env.MAX_THINKING_TOKENS).toBe('0');
    } finally {
      delete process.env.FRIDAY_FAKE_CLAUDE_ARGV_FILE;
      fs.rmSync(file, { force: true });
      warm.endWarm(key);
    }
  });

  it('spawns with neither flag, and thinking untouched, when not asked', async () => {
    const key = 'test:not-plain-brain';
    const { file, read } = withArgvFile();
    try {
      await warm.warmTurn(key, 'hi');
      const { argv, env } = read();
      expect(argv).not.toContain('--system-prompt');
      expect(argv).not.toContain('--mcp-config');
      expect(env.MAX_THINKING_TOKENS).toBeNull();
    } finally {
      delete process.env.FRIDAY_FAKE_CLAUDE_ARGV_FILE;
      fs.rmSync(file, { force: true });
      warm.endWarm(key);
    }
  });

  // The assistant's effort is a Settings choice now (services/builtinAgents.ts),
  // so the pool passes whatever it is given rather than a fixed 'low', treats a
  // change the way it treats a model change, and sends no flag for an empty one.
  it('spawns with the effort it is given, swaps the process when it changes, and sends none for an empty one', async () => {
    const key = 'test:effort';
    const { file, read } = withArgvFile();
    const effortOf = (argv: string[]) => (argv.includes('--effort') ? argv[argv.indexOf('--effort') + 1] : null);
    try {
      await warm.warmTurn(key, 'hi', { effort: 'high' });
      expect(effortOf(read().argv)).toBe('high');
      expect(warm.warmStats().sessions).toBe(1);
      await warm.warmTurn(key, 'hi', { effort: '' });
      expect(effortOf(read().argv)).toBeNull();
      expect(warm.warmStats().sessions).toBe(1);
      // Nothing said about effort still means the assistant's long-standing 'low'.
      await warm.warmTurn(key, 'hi');
      expect(effortOf(read().argv)).toBe('low');
    } finally {
      delete process.env.FRIDAY_FAKE_CLAUDE_ARGV_FILE;
      fs.rmSync(file, { force: true });
      warm.endWarm(key);
    }
  });
});

// The CLI initialises lazily on its first turn rather than at spawn, so a
// prewarmed process still paid a cold start on whatever the first real
// message happened to be - measured at 13s on the live app, against ~3.6s for
// a later warm turn. prewarm now pays that cost itself with a one-off warm-up
// turn, which must never look like a real turn of the conversation.
describe('the warm-up', () => {
  it('goes from cold, to warming, to ready as prewarm spawns and warms the process', async () => {
    const key = 'test:warmup-state';
    expect(warm.warmState(key)).toBe('cold');
    warm.prewarm(key);
    // The process exists the instant prewarm returns, but the warm-up is a
    // real message on the wire and the fake CLI answers it asynchronously, so
    // there is a real (if short) window where the state is 'warming'.
    expect(warm.warmState(key)).toBe('warming');
    // Polled rather than slept on: how long the fake CLI takes to answer is a
    // property of how busy the machine is, and a fixed wait turned that into a
    // failure whenever the suite ran this file next to a heavy one.
    await vi.waitFor(() => expect(warm.warmState(key)).toBe('ready'), { timeout: 5000, interval: 25 });
    // The warm-up itself must not have used up the fresh conversation: the
    // assistant's real first turn still needs the full first-prompt shape,
    // not the terser follow-up one isFresh(key) === false would trigger.
    expect(warm.isFresh(key)).toBe(true);
    warm.endWarm(key);
    expect(warm.warmState(key)).toBe('cold');
  });

  it('queues a real turn sent right after prewarm behind the warm-up instead of racing it', async () => {
    const key = 'test:warmup-queue';
    warm.prewarm(key);
    expect(warm.warmState(key)).toBe('warming');
    expect(warm.isFresh(key)).toBe(true);
    const r = await warm.warmTurn(key, 'hi');
    expect(r.text).toBe('echo: hi');
    // The warm-up finished first (it was written to stdin before this turn's
    // own message), so by the time the real turn resolves the process is
    // ready and the real turn - not the warm-up - is what used up freshness.
    expect(warm.warmState(key)).toBe('ready');
    expect(warm.isFresh(key)).toBe(false);
    warm.endWarm(key);
  });
});

// Step 6.1: while the desktop's wake word is armed, a key's process must not
// just sit idle-reaped away, and must come back on its own if anything takes
// it down - a crash, or even a deliberate endWarm ("that's all" still stops
// the process the person heard stop; standby gets it back a moment later).
describe('keeping a key warm', () => {
  it('brings the process back after it crashes, but not once released', async () => {
    const key = 'test:keep-crash';
    warm.keepWarm(key);
    expect(warm.warmStats().sessions).toBe(1);
    await expect(warm.warmTurn(key, 'now crash')).rejects.toThrow(/warm session ended/);
    expect(warm.warmStats().sessions).toBe(0);
    // The respawn rides its own timer, not the failed turn's promise - so wait
    // for it to land rather than for a fixed span the machine may overrun.
    await vi.waitFor(() => expect(warm.warmStats().sessions).toBe(1), { timeout: 8000, interval: 50 });
    expect(warm.isFresh(key)).toBe(true);

    // The wake word turned off: the same crash must not bring it back again.
    warm.releaseWarm(key);
    warm.endWarm(key);
    expect(warm.warmStats().sessions).toBe(0);
    await new Promise(r => setTimeout(r, 1300));
    expect(warm.warmStats().sessions).toBe(0);
  }, 10_000);

  it('still ends the process on endWarm at once, then re-prewarms it a moment later', async () => {
    const key = 'test:keep-end';
    warm.keepWarm(key);
    await warm.warmTurn(key, 'hello');
    warm.endWarm(key);
    // "That's all" is heard as the process really stopping, not as nothing happening.
    expect(warm.warmStats().sessions).toBe(0);
    await vi.waitFor(() => expect(warm.warmStats().sessions).toBe(1), { timeout: 8000, interval: 50 });
    expect(warm.isFresh(key)).toBe(true);
    warm.releaseWarm(key);
    warm.endWarm(key);
  }, 10_000);
});

// The reaper's 30-minute idle window is a singleton timer for the life of the
// process, so proving a keep-warm key survives it needs a fresh copy of the
// module with both shrunk to something a test can actually wait out, rather
// than the `warm` instance every other test in this file shares.
describe('the idle reaper', () => {
  it('reaps a plain key once idle, but leaves a keep-warm one alone', async () => {
    vi.resetModules();
    process.env.FRIDAY_WARM_IDLE_MS = '50';
    process.env.FRIDAY_WARM_REAPER_TICK_MS = '20';
    try {
      const fresh = await import('./warmClaude.js');
      const plainKey = 'test:idle-plain';
      const keptKey = 'test:idle-kept';
      fresh.prewarm(plainKey);
      fresh.keepWarm(keptKey);
      expect(fresh.warmStats().sessions).toBe(2);
      // The plain session can only be reaped once its warm-up has finished (a
      // pending session is never reaped) and the tiny idle window has passed
      // after that. Under full-suite load the fake process can take longer to
      // boot than any fixed sleep allows for, so wait for the reap itself
      // rather than for a guessed number of ticks.
      await vi.waitFor(() => expect(fresh.warmStats().keys).not.toContain(plainKey), {
        timeout: 8000,
        interval: 20,
      });
      // A few more ticks past the idle window: the keep-warm session stays.
      await new Promise(r => setTimeout(r, 150));
      expect(fresh.warmStats().keys).toContain(keptKey);
      fresh.releaseWarm(keptKey);
      fresh.endWarm(keptKey);
    } finally {
      delete process.env.FRIDAY_WARM_IDLE_MS;
      delete process.env.FRIDAY_WARM_REAPER_TICK_MS;
      vi.resetModules();
    }
  }, 15_000);
});
