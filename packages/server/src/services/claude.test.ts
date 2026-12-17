import { test, describe, it, expect, beforeAll, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runClaude, pidAlive, type ClaudeEvent, type ClaudeResult } from './claude.js';

// attach mode with pid: null skips spawning a real CLI process and reads a
// pre-written NDJSON transcript instead, so these drive runClaude's result
// parsing deterministically against real `claude -p --output-format
// stream-json` shapes captured from prior runs.

function tmpOutFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-test-'));
  return path.join(dir, 'out.ndjson');
}

test('runClaude surfaces the real reason when the CLI hits its turn limit', async () => {
  const outFile = tmpOutFile();
  // Shape captured verbatim from data/runs/run-37-fix-a1-*.jsonl: the fix
  // stage's `maxTurns: 80` was reached mid tool-use, so the CLI never wrote
  // a `result` string, only `subtype`/`terminal_reason`/`errors`.
  const resultLine = JSON.stringify({
    type: 'result',
    subtype: 'error_max_turns',
    is_error: true,
    terminal_reason: 'max_turns',
    errors: ['Reached maximum number of turns (80)'],
    num_turns: 81,
    session_id: 'sess-1',
    total_cost_usd: 3.4,
  });
  fs.writeFileSync(outFile, resultLine + '\n');

  const handle = runClaude({ cwd: process.cwd(), outFile, attach: { pid: null, offset: 0 } });
  const result = await handle.promise;

  assert.equal(result.ok, false);
  // The runner used to collapse every non-success result into the generic
  // "agent reported an error", discarding `terminal_reason`/`errors`. That
  // string is what stage_failed, incidents, and postmortems all see, so a
  // max-turns exhaustion was indistinguishable from a genuine agent failure.
  assert.match(result.error ?? '', /max.?turns/i);
});

// Task #76. Telling a human why a stage stopped is not the same as letting the
// runner act on it. claude.ts already parses `terminal_reason` off the CLI's
// result line - it just folds it into prose and drops the value, so the only way
// for runStage to recognise a turn ceiling is to pattern-match an error message
// meant for people. Reaching the turn ceiling is a budget the workflow set, not
// a failure the agent produced, and the runner cannot treat it as one until the
// result says so structurally.
test('runClaude reports the turn ceiling as a machine-readable terminal reason', async () => {
  const outFile = tmpOutFile();
  // The last line of data/runs/run-79-implement-a1-1788265987435.jsonl, the
  // Implement stage of run 79, trimmed to the fields claude.ts reads.
  fs.writeFileSync(
    outFile,
    JSON.stringify({
      type: 'result',
      subtype: 'error_max_turns',
      is_error: true,
      stop_reason: 'tool_use',
      terminal_reason: 'max_turns',
      errors: ['Reached maximum number of turns (100)'],
      num_turns: 101,
      session_id: 'e53f7da2-d6b2-4834-9e6b-8ae0666819e9',
      total_cost_usd: 6.0241878,
    }) + '\n',
  );

  const handle = runClaude({ cwd: process.cwd(), outFile, attach: { pid: null, offset: 0 } });
  const result: ClaudeResult = await handle.promise;

  assert.equal(
    result.terminalReason,
    'max_turns',
    "the CLI's terminal_reason must survive onto the result, so callers can classify a turn ceiling without parsing prose",
  );
  // The session is what makes a continuation possible at all: resuming it costs
  // nothing already spent, which is why every one of these finished on the very
  // next attempt.
  assert.equal(result.sessionId, 'e53f7da2-d6b2-4834-9e6b-8ae0666819e9');
});

// Task #117. When the API refuses the turn itself (here: the installed CLI was
// too old for the model), Claude Code 2.1.241 writes a result line whose
// `subtype` is still "success" - but `is_error: true`, `terminal_reason:
// "api_error"` and `api_error_status: 400` say the agent never got a turn, and
// `result` is the error sentence, not anything the agent wrote. claude.ts
// decides `ok` on `subtype` alone, so the runner was handed ok: true with an
// error message as the "result text" and showed the stage as done.
// docs/task-chat-plan.md step 1: the stream. --include-partial-messages makes
// the CLI write token-by-token deltas, which processLine turns into
// `text_delta` events keyed by `turn` so a stage tab can pair them with the
// settled `text` event that follows. These five drive processLine directly,
// the same way the three tests above do: attach mode with a hand-written
// transcript, no real or fake CLI process needed.

test('a text_delta event carries the same turn as the settled text event that follows it', async () => {
  const outFile = tmpOutFile();
  const lines = [
    { type: 'stream_event', session_id: 's1', event: { type: 'message_start', message: { id: 'msg_1' } } },
    {
      type: 'stream_event',
      session_id: 's1',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Hel' } },
    },
    {
      type: 'stream_event',
      session_id: 's1',
      event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'lo' } },
    },
    {
      type: 'assistant',
      session_id: 's1',
      message: { id: 'msg_1', role: 'assistant', content: [{ type: 'text', text: 'Hello' }] },
    },
    { type: 'result', subtype: 'success', is_error: false, result: 'Hello', total_cost_usd: 0, session_id: 's1' },
  ];
  fs.writeFileSync(outFile, lines.map(l => JSON.stringify(l)).join('\n') + '\n');

  const events: ClaudeEvent[] = [];
  const handle = runClaude({
    cwd: process.cwd(),
    outFile,
    attach: { pid: null, offset: 0 },
    onEvent: e => events.push(e),
  });
  await handle.promise;

  const deltas = events.filter(e => e.type === 'text_delta');
  assert.equal(deltas.length, 2);
  assert.equal(deltas[0].turn, 'msg_1:0');
  assert.equal(deltas[0].text, 'Hel');
  assert.equal(deltas[1].turn, 'msg_1:0');
  assert.equal(deltas[1].text, 'lo');
  const text = events.find(e => e.type === 'text');
  assert.equal(text?.turn, 'msg_1:0');
  assert.equal(text?.text, 'Hello');
});

test('an assistant tool_use block carries tool_use_id', async () => {
  const outFile = tmpOutFile();
  const lines = [
    {
      type: 'assistant',
      session_id: 's1',
      message: {
        id: 'msg_2',
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }],
      },
    },
    { type: 'result', subtype: 'success', is_error: false, result: '', total_cost_usd: 0, session_id: 's1' },
  ];
  fs.writeFileSync(outFile, lines.map(l => JSON.stringify(l)).join('\n') + '\n');

  const events: ClaudeEvent[] = [];
  const handle = runClaude({
    cwd: process.cwd(),
    outFile,
    attach: { pid: null, offset: 0 },
    onEvent: e => events.push(e),
  });
  await handle.promise;

  const tool = events.find(e => e.type === 'tool');
  assert.equal(tool?.tool_use_id, 'toolu_1');
  assert.equal(tool?.name, 'Bash');
});

test('a tool_result block emits tool_result for both outcomes, and tool_error too when it failed', async () => {
  const outFile = tmpOutFile();
  const lines = [
    {
      type: 'user',
      session_id: 's1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: false, content: 'ok output' }],
      },
    },
    {
      type: 'user',
      session_id: 's1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_2', is_error: true, content: 'boom' }],
      },
    },
    { type: 'result', subtype: 'success', is_error: false, result: '', total_cost_usd: 0, session_id: 's1' },
  ];
  fs.writeFileSync(outFile, lines.map(l => JSON.stringify(l)).join('\n') + '\n');

  const events: ClaudeEvent[] = [];
  const handle = runClaude({
    cwd: process.cwd(),
    outFile,
    attach: { pid: null, offset: 0 },
    onEvent: e => events.push(e),
  });
  await handle.promise;

  const results = events.filter(e => e.type === 'tool_result');
  assert.equal(results.length, 2);
  assert.equal(results[0].ok, true);
  assert.equal(results[0].tool_use_id, 'toolu_1');
  assert.equal(results[0].text, 'ok output');
  assert.equal(results[1].ok, false);
  assert.equal(results[1].tool_use_id, 'toolu_2');
  assert.equal(results[1].text, 'boom');
  assert.equal(
    events.filter(e => e.type === 'tool_error').length,
    1,
    'an is_error tool_result still emits the existing tool_error event too',
  );
});

test('a long tool_result is truncated to 4000 characters with a trailing marker', async () => {
  const outFile = tmpOutFile();
  const longText = 'x'.repeat(4050);
  const lines = [
    {
      type: 'user',
      session_id: 's1',
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', is_error: false, content: longText }],
      },
    },
    { type: 'result', subtype: 'success', is_error: false, result: '', total_cost_usd: 0, session_id: 's1' },
  ];
  fs.writeFileSync(outFile, lines.map(l => JSON.stringify(l)).join('\n') + '\n');

  const events: ClaudeEvent[] = [];
  const handle = runClaude({
    cwd: process.cwd(),
    outFile,
    attach: { pid: null, offset: 0 },
    onEvent: e => events.push(e),
  });
  await handle.promise;

  const result = events.find(e => e.type === 'tool_result');
  assert.equal(result?.text, `${'x'.repeat(4000)} …[truncated]`);
});

test('a stream_event that is not message_start or a text delta is ignored entirely', async () => {
  const outFile = tmpOutFile();
  const lines = [
    { type: 'stream_event', session_id: 's1', event: { type: 'content_block_start', index: 0 } },
    { type: 'stream_event', session_id: 's1', event: { type: 'content_block_stop', index: 0 } },
    { type: 'stream_event', session_id: 's1', event: { type: 'message_stop' } },
    { type: 'result', subtype: 'success', is_error: false, result: '', total_cost_usd: 0, session_id: 's1' },
  ];
  fs.writeFileSync(outFile, lines.map(l => JSON.stringify(l)).join('\n') + '\n');

  const events: ClaudeEvent[] = [];
  const handle = runClaude({
    cwd: process.cwd(),
    outFile,
    attach: { pid: null, offset: 0 },
    onEvent: e => events.push(e),
  });
  await handle.promise;

  assert.ok(
    events.every(e => e.type === 'result'),
    `no event besides the result line should have been emitted: ${JSON.stringify(events)}`,
  );
});

test('runClaude does not report a turn the API refused as ok', async () => {
  const outFile = tmpOutFile();
  // The result line of data/runs/run-171-plan-a1-1788854430035.jsonl, the Plan
  // stage of run 171 on 2026-09-08, trimmed to the fields that matter.
  fs.writeFileSync(
    outFile,
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: true,
      stop_reason: 'stop_sequence',
      terminal_reason: 'api_error',
      api_error_status: 400,
      num_turns: 1,
      result:
        "API Error: 400 Claude Code 2.1.241 does not support this model; version 2.1.251 or newer is required. Run 'claude update', or update the Claude desktop app, then try again.",
      session_id: '3d3d97fc-f163-4d59-ba79-b03f3ca7bc65',
      total_cost_usd: 0,
    }) + '\n',
  );

  const handle = runClaude({ cwd: process.cwd(), outFile, attach: { pid: null, offset: 0 } });
  const result: ClaudeResult = await handle.promise;

  assert.equal(result.ok, false, 'an is_error result is not a success, whatever its subtype says');
  assert.equal(
    result.terminalReason,
    'api_error',
    "the CLI's terminal_reason must survive onto the result, so the runner can tell the platform pushing back from the agent failing",
  );
  assert.match(result.error ?? '', /does not support this model/, 'the error carries what the API said');
});

// The rest of this file drives fake-claude.mjs as a real child process (not
// attach mode) because interactive sessions need a genuine, writable stdin
// pipe to exercise send()/interrupt()/endInput() against.

describe('interactive streaming-input sessions', () => {
  const fakeClaude = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../test/fake-claude.mjs');

  beforeAll(() => {
    process.env.FRIDAY_FAKE_CLAUDE = fakeClaude;
  });
  afterAll(() => {
    delete process.env.FRIDAY_FAKE_CLAUDE;
  });

  function readEvents(outFile: string): any[] {
    return fs
      .readFileSync(outFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(l => JSON.parse(l));
  }

  it('a non-interactive call spawns the same argv as before this change', async () => {
    const outFile = tmpOutFile();
    const handle = runClaude({ cwd: process.cwd(), outFile, prompt: 'hello', maxTurns: 30, resume: 'sess-abc' });
    const result = await handle.promise;
    expect(result.ok).toBe(true);
    expect(readEvents(outFile)[0].argv).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--strict-mcp-config',
      '--max-turns',
      '30',
      '--resume',
      'sess-abc',
    ]);
  }, 10_000);

  // MCP servers reach a session only through Friday's own config for the run:
  // the file names exactly the servers the project turned on, the reading
  // tools are pre-approved, the writing ones refused, and the CLI loads no
  // other server. Without one, no server at all.
  it('a run with MCP servers gets the config file, the pre-approved and refused tools, and nothing else', async () => {
    const outFile = tmpOutFile();
    const handle = runClaude({
      cwd: process.cwd(),
      outFile,
      prompt: 'hello',
      maxTurns: 5,
      allowedTools: ['Read', 'Grep'],
      mcp: {
        configFile: 'C:/data/mcp/project-7.json',
        allowedTools: ['mcp__linear__get_issue', 'mcp__zendesk'],
        disallowedTools: ['mcp__linear__create_issue'],
      },
    });
    await handle.promise;
    expect(readEvents(outFile)[0].argv).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--allowedTools',
      'Read,Grep,mcp__linear__get_issue,mcp__zendesk',
      '--disallowedTools',
      'mcp__linear__create_issue',
      '--tools',
      'Read,Grep',
      '--mcp-config',
      'C:/data/mcp/project-7.json',
      '--strict-mcp-config',
      '--max-turns',
      '5',
    ]);
  }, 10_000);

  // Voice latency (docs/voice-fix-plan.md, Phase 6): the assistant's cold
  // fallback sends the same system prompt its warm processes are spawned
  // with, so the instructions are not duplicated as a caller's own choice -
  // claude.ts itself is neutral about who uses this and for what.
  it('adds --system-prompt when asked, and nothing when not', async () => {
    const outFile = tmpOutFile();
    const handle = runClaude({
      cwd: process.cwd(),
      outFile,
      prompt: 'hello',
      maxTurns: 5,
      systemPrompt: 'You are Friday, the voice assistant.',
    });
    await handle.promise;
    expect(readEvents(outFile)[0].argv).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--system-prompt',
      'You are Friday, the voice assistant.',
      '--strict-mcp-config',
      '--max-turns',
      '5',
    ]);
  }, 10_000);

  // The settings file carries the hook that holds a stage inside its own
  // worktree. --settings loads on top of whatever the repository and the
  // machine already provide, so it adds the guard without displacing them.
  it('extra settings reach the CLI alongside the rest of the session config', async () => {
    const outFile = tmpOutFile();
    const handle = runClaude({
      cwd: process.cwd(),
      outFile,
      prompt: 'hello',
      maxTurns: 5,
      settingsFile: 'C:/data/agent-settings/83-fe.json',
    });
    await handle.promise;
    expect(readEvents(outFile)[0].argv).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--strict-mcp-config',
      '--settings',
      'C:/data/agent-settings/83-fe.json',
      '--max-turns',
      '5',
    ]);
  }, 10_000);

  it('interactive mode adds the stream-json/replay flags and a turn headroom on top of max-turns, and passes --resume through', async () => {
    const outFile = tmpOutFile();
    const handle = runClaude({
      cwd: process.cwd(),
      outFile,
      prompt: 'hello',
      maxTurns: 30,
      resume: 'sess-abc',
      interactive: true,
    });
    await handle.promise;
    expect(readEvents(outFile)[0].argv).toEqual([
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--input-format',
      'stream-json',
      '--replay-user-messages',
      '--strict-mcp-config',
      '--max-turns',
      '40',
      '--resume',
      'sess-abc',
    ]);
    handle.endInput();
  }, 10_000);

  // Fix round 1: --include-partial-messages must not leak onto every
  // interactive caller. chat.ts (project chat) and planMode.ts (whiteboard)
  // both pass interactive: true too, but forward every onEvent straight to a
  // per-session JSONL/bus with no coalescer - the flag is gated on its own
  // `partialMessages` option, which only stage.ts's runClaude call sets.
  it('an interactive call with no partialMessages option does not pass --include-partial-messages (chat.ts, planMode.ts)', async () => {
    const outFile = tmpOutFile();
    const handle = runClaude({ cwd: process.cwd(), outFile, prompt: 'hello', interactive: true });
    await handle.promise;
    assert.ok(!readEvents(outFile)[0].argv.includes('--include-partial-messages'));
    handle.endInput();
  }, 10_000);

  it('an interactive call with partialMessages: true passes --include-partial-messages (the stage worker)', async () => {
    const outFile = tmpOutFile();
    const handle = runClaude({
      cwd: process.cwd(),
      outFile,
      prompt: 'hello',
      interactive: true,
      partialMessages: true,
    });
    await handle.promise;
    assert.ok(readEvents(outFile)[0].argv.includes('--include-partial-messages'));
    handle.endInput();
  }, 10_000);

  it('non-interactive handles expose send/interrupt/endInput as no-ops, so callers need no type narrowing', async () => {
    const outFile = tmpOutFile();
    const handle = runClaude({ cwd: process.cwd(), outFile, prompt: 'hello' });
    await handle.promise;
    expect(handle.send('x')).toBe(false);
    expect(handle.interrupt()).toBe(false);
    expect(() => handle.endInput()).not.toThrow();
  }, 10_000);

  it('accepts a second message mid-turn on the same process and the reply reflects it', async () => {
    const outFile = tmpOutFile();
    const handle = runClaude({ cwd: process.cwd(), outFile, prompt: 'slow first', interactive: true });
    await new Promise(r => setTimeout(r, 250)); // let the turn actually start
    expect(handle.send('extra')).toBe(true);
    const result = await handle.promise;
    expect(result.ok).toBe(true);
    expect(result.resultText).toBe('echo: slow first + extra');
    handle.endInput();
  }, 10_000);

  it('surfaces a replayed user message as a user_replay event (a delivery receipt)', async () => {
    const outFile = tmpOutFile();
    const events: ClaudeEvent[] = [];
    const handle = runClaude({
      cwd: process.cwd(),
      outFile,
      prompt: 'hello there',
      interactive: true,
      onEvent: e => events.push(e),
    });
    await handle.promise;
    const replay = events.find(e => e.type === 'user_replay');
    expect(replay?.text).toBe('hello there');
    handle.endInput();
  }, 10_000);

  it("swallows exactly one result per interrupt and resolves on the following message's result", async () => {
    const outFile = tmpOutFile();
    const events: ClaudeEvent[] = [];
    const handle = runClaude({
      cwd: process.cwd(),
      outFile,
      prompt: 'slow first',
      interactive: true,
      onEvent: e => events.push(e),
    });
    await new Promise(r => setTimeout(r, 250));

    expect(handle.interrupt()).toBe(true);
    await new Promise(r => setTimeout(r, 1000)); // let the interrupted result drain and get swallowed
    expect(events.filter(e => e.type === 'interrupted').length).toBe(1);
    expect(events.filter(e => e.type === 'result').length).toBe(0);

    expect(handle.send('followup')).toBe(true);
    const result = await handle.promise;
    expect(result.ok).toBe(true);
    expect(result.resultText).toBe('echo: followup');
    expect(events.filter(e => e.type === 'result').length).toBe(1);
    handle.endInput();
  }, 10_000);

  it('interrupt() refuses when no turn is in flight', async () => {
    const outFile = tmpOutFile();
    const handle = runClaude({ cwd: process.cwd(), outFile, prompt: 'quick', interactive: true });
    await handle.promise; // the turn finished naturally; nothing has been sent since
    expect(handle.interrupt()).toBe(false);
    handle.endInput();
  }, 10_000);

  it('promotes a swallowed result to final after the settle timer when nothing follows it', async () => {
    const outFile = tmpOutFile();
    const events: ClaudeEvent[] = [];
    const handle = runClaude({
      cwd: process.cwd(),
      outFile,
      prompt: 'slow first',
      interactive: true,
      interruptSettleMs: 300,
      onEvent: e => events.push(e),
    });
    // Send the interrupt soon after the turn starts rather than at the 250ms mark
    // other tests in this file use: the assertion below depends on which result
    // the fake process was still mid-turn to write - the interrupted one, subtype
    // error_during_execution - rather than the turn's own natural success result
    // finishing first. The write ordering into the child's stdin (prompt, then
    // this interrupt) is guaranteed by runClaude regardless of timing, so this
    // does not need to wait for the turn to visibly be under way; the smaller the
    // delay, the more of the ~450ms "slow" turn (3 steps, 150ms apart) is left
    // for the interrupt to land inside of, which is what keeps this deterministic
    // under a machine busy running the rest of the suite.
    await new Promise(r => setTimeout(r, 30));
    expect(handle.interrupt()).toBe(true);

    const result = await handle.promise;
    expect(result.ok).toBe(false);
    expect(events.filter(e => e.type === 'interrupted').length).toBe(1);
    expect(events.filter(e => e.type === 'result').length).toBe(1);
    handle.endInput();
  }, 10_000);

  it('lets an in-flight turn finish and the process exit 0 after endInput() closes stdin mid-turn', async () => {
    const outFile = tmpOutFile();
    const handle = runClaude({ cwd: process.cwd(), outFile, prompt: 'slow first', interactive: true });
    await new Promise(r => setTimeout(r, 250));

    handle.endInput();
    const result = await handle.promise;
    expect(result.ok).toBe(true);
    expect(result.resultText).toBe('echo: slow first');

    await new Promise(r => setTimeout(r, 1000));
    expect(pidAlive(handle.pid)).toBe(false);
  }, 10_000);

  // A message a human sends while a stage is steerable buys the stage more
  // time to act on it (see runner.ts's extendStageDeadline), capped so an
  // unattended runaway still dies eventually. These two prove the mechanism
  // at the layer that owns the deadline, independent of who calls it.

  it('extendTimeout pushes the deadline out so an in-flight turn that would have timed out completes', async () => {
    const outFile = tmpOutFile();
    // The 'slow' turn takes ~450ms (3 steps, 150ms apart); a bare 200ms
    // timeout would kill it without the extension below.
    const handle = runClaude({ cwd: process.cwd(), outFile, prompt: 'slow first', interactive: true, timeoutMs: 200 });
    handle.extendTimeout(2000, 10_000);
    const result = await handle.promise;
    expect(result.ok).toBe(true);
    expect(result.timedOut).toBeFalsy();
    handle.endInput();
  }, 10_000);

  it('extendTimeout never pushes the deadline past startedAt + capMs', async () => {
    const outFile = tmpOutFile();
    const handle = runClaude({ cwd: process.cwd(), outFile, prompt: 'slow first', interactive: true, timeoutMs: 20 });
    // Asks for a huge extension, but the cap holds the real deadline to 30ms
    // from start - still far short of the ~450ms the slow turn needs, with
    // plenty of margin for scheduling jitter under a busy test run.
    handle.extendTimeout(1000, 30);
    const result = await handle.promise;
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    handle.endInput();
  }, 10_000);

  // Runs 194, 213 and 215 were each killed at the 30 minute wall clock while
  // the agent was still working, then finished in a resumed attempt.
  it('a session still producing output at its deadline is extended instead of killed', async () => {
    const outFile = tmpOutFile();
    const handle = runClaude({
      cwd: process.cwd(),
      outFile,
      prompt: 'slow first',
      interactive: true,
      timeoutMs: 200,
      timeoutCapMs: 5000,
      activeWithinMs: 1000,
      extendStepMs: 300,
    });
    const result = await handle.promise;
    expect(result.ok).toBe(true);
    expect(result.timedOut).toBeFalsy();
    handle.endInput();
  }, 10_000);

  it('the progress extension never outlasts timeoutCapMs', async () => {
    const outFile = tmpOutFile();
    const handle = runClaude({
      cwd: process.cwd(),
      outFile,
      prompt: 'slow first',
      interactive: true,
      timeoutMs: 20,
      timeoutCapMs: 60,
      activeWithinMs: 1000,
      extendStepMs: 300,
    });
    const result = await handle.promise;
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    handle.endInput();
  }, 10_000);

  // Regression for a real race, not just this test's flake: a result line can
  // land after the deadline fired (or cancel() was called) but before the
  // kill signal actually reaches the process - e.g. because the parent's own
  // event loop was starved by a busy test run and its timer fired late while
  // the child (a separate OS process) kept running unimpeded. Simulate that
  // starvation directly by blocking the main thread past the cap so the
  // child's real success can race ahead of the (delayed) timer firing.
  it('a stray late result cannot override an already-fired timeout', async () => {
    const outFile = tmpOutFile();
    const handle = runClaude({ cwd: process.cwd(), outFile, prompt: 'slow first', interactive: true, timeoutMs: 20 });
    handle.extendTimeout(1000, 30);
    const busyUntil = Date.now() + 500;
    while (Date.now() < busyUntil) {
      /* intentionally busy: starve the event loop past the 30ms cap */
    }
    const result = await handle.promise;
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    handle.endInput();
  }, 10_000);
});
