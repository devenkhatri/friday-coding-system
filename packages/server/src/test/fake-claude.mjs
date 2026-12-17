// A stand-in for the Claude Code CLI, covering both wire shapes claude.ts
// drives it with. Used by warmClaude.test.ts and claude.test.ts through
// FRIDAY_FAKE_CLAUDE. The init line reports the argv it was launched with so
// tests can assert on spawn args without mocking child_process. When
// FRIDAY_FAKE_CLAUDE_ARGV_FILE is set, the same argv plus the env vars a
// plain-brain spawn cares about are also written to that file: warmClaude's
// pool talks to this process over pipes, not a file, so a warm-pool test has
// nowhere else to read the spawn's own argv/env back from.
//
//   - non-interactive (`-p`, no --input-format): the prompt arrives as raw
//     text on stdin, which is then closed; the reply comes after stdin ends.
//   - interactive (`--input-format stream-json`): user messages arrive as
//     newline-delimited JSON and stdin stays open across turns.
//
// A message's text doubles as a test hook:
//   "fail"  -> an error_during_execution result
//   "crash" -> exits mid-turn (code 3)
//   "slow"  -> spreads the turn over three steps (assistant tool_use events,
//              150ms apart) instead of resolving in one 20ms tick, so a test
//              can send() or interrupt() partway through
//   "<<REPLY>>x" -> the reply is exactly x (everything after the hook, to the
//              end of the message the caller sent), so a test can drive the
//              prose the assistant's streaming path has to cut its marker
//              line out of. Add "<<END_REPLY>>" right after x to cut the
//              reply there instead, when the caller's own message keeps
//              going afterwards (a runner stage's compiled prompt appends its
//              own boilerplate - including literal example marker lines -
//              after the stage's own instructions).
//   "<<API_ERROR>>" -> the turn ends the way the installed CLI ends one the
//              API refused (see apiErrorTurn below), then the process exits
//   "<<TOOL_RESULT_OK>>" / "<<TOOL_RESULT_ERROR>>" -> before the reply, the
//              turn also writes a tool_use assistant message and its matching
//              user tool_result line (ok or is_error), the way a turn that
//              actually called a tool would (docs/task-chat-plan.md step 1)
//   "<<EXIT_AFTER_REPLY>>" -> the process exits right after this turn's
//              result, the same as it does once stdin closes - for a test
//              that drives a real interactive session through one turn and
//              never itself gets a handle to call endInput()/cancel() on
//              (e.g. one exercising runStage(), not runClaude() directly), so
//              the process does not outlive the test and hold its cwd open
// With --include-partial-messages the reply is also written word by word as
// stream_event/content_block_delta lines (preceded by a message_start naming
// the message id those deltas belong to) before the settled assistant
// message that carries the same id, the way the real CLI streams it.
// A message that arrives while a turn is already running is absorbed into
// it (real CLI: picked up at the next tool boundary) and folded into the
// eventual result text instead of starting a second turn.
//
// Cost is cumulative, like the real CLI. Closing stdin mid-turn does not cut
// the turn short: the process exits only once the in-flight turn (if any)
// has written its result, mirroring the real CLI's "finishes its turn, then
// exits 0" behaviour.
import readline from 'node:readline';
import fs from 'node:fs';

const argv = process.argv.slice(2);
const argvFile = process.env.FRIDAY_FAKE_CLAUDE_ARGV_FILE;
if (argvFile) {
  fs.writeFileSync(
    argvFile,
    JSON.stringify({ argv, env: { MAX_THINKING_TOKENS: process.env.MAX_THINKING_TOKENS ?? null } }),
  );
}
const interactive = argv.includes('--input-format');
const replayUserMessages = argv.includes('--replay-user-messages');
const partialMessages = argv.includes('--include-partial-messages');
const sessionId = 'fake-session-1';
// A message may say what the reply should be, so a test can drive the exact
// prose the streaming path has to cut a marker line out of:
//   "...<<REPLY>>Two are in review.\nFRIDAY_ASSIST {...}"
const REPLY_HOOK = '<<REPLY>>';
const REPLY_END_HOOK = '<<END_REPLY>>';
// Task #117. A message may instead ask for the turn the API itself refused.
const API_ERROR_HOOK = '<<API_ERROR>>';
const API_ERROR_TEXT =
  "API Error: 400 Claude Code 2.1.241 does not support this model; version 2.1.251 or newer is required. Run 'claude update', or update the Claude desktop app, then try again.";
// docs/task-chat-plan.md step 1: a scripted turn can ask for a tool_use/tool_result
// pair before its reply, ok or an error, the way a turn that called a tool would.
const TOOL_RESULT_OK_HOOK = '<<TOOL_RESULT_OK>>';
const TOOL_RESULT_ERROR_HOOK = '<<TOOL_RESULT_ERROR>>';
const EXIT_AFTER_REPLY_HOOK = '<<EXIT_AFTER_REPLY>>';

let total = 0;
let msgCounter = 0;
let turn = null; // { text: string[], step: number, timer: NodeJS.Timeout | null }
let closing = false;

function write(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

write({ type: 'system', subtype: 'init', session_id: sessionId, argv });

// What the CLI writes with --include-partial-messages: the answer arrives as
// raw Anthropic content_block_delta events wrapped in stream_event lines
// (preceded by message_start naming the message id), before the settled
// assistant message - carrying the same id - that claude.ts's `text` event
// reads its own `turn` off, and before the result line that carries the
// whole of it too.
function streamText(text) {
  const messageId = `fake-msg-${++msgCounter}`;
  if (partialMessages) {
    write({
      type: 'stream_event',
      session_id: sessionId,
      event: { type: 'message_start', message: { id: messageId } },
    });
    write({ type: 'stream_event', session_id: sessionId, event: { type: 'content_block_start', index: 0 } });
    for (const piece of text.match(/\s*\S+/g) ?? [])
      write({
        type: 'stream_event',
        session_id: sessionId,
        event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: piece } },
      });
    write({ type: 'stream_event', session_id: sessionId, event: { type: 'content_block_stop', index: 0 } });
  }
  write({
    type: 'assistant',
    message: { id: messageId, role: 'assistant', content: [{ type: 'text', text }] },
    session_id: sessionId,
  });
}

// A tool_use assistant message and its matching user tool_result line, the
// way a turn that actually called a tool would - see TOOL_RESULT_*_HOOK.
function writeToolResult(ok) {
  const toolUseId = `fake-tool-${++msgCounter}`;
  write({
    type: 'assistant',
    message: {
      id: `fake-msg-${++msgCounter}`,
      role: 'assistant',
      content: [{ type: 'tool_use', id: toolUseId, name: 'Bash', input: { command: 'echo hi' } }],
    },
    session_id: sessionId,
  });
  write({
    type: 'user',
    message: {
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: toolUseId, is_error: !ok, content: ok ? 'tool output' : 'tool failed' },
      ],
    },
    session_id: sessionId,
  });
}

// What Claude Code 2.1.241 wrote for run 171's Plan stage on 2026-09-08
// (data/runs/run-171-plan-a1-1788854430035.jsonl) when the API refused the
// model: a synthetic assistant message carrying the error as its only text,
// then a result line whose `subtype` is still "success" while `is_error`,
// `terminal_reason` and `api_error_status` all say the turn produced nothing.
// Fields not read by claude.ts are trimmed. The process exits afterwards so
// no test ever leaves a child behind.
function apiErrorTurn() {
  write({
    type: 'assistant',
    message: {
      role: 'assistant',
      model: '<synthetic>',
      stop_reason: 'stop_sequence',
      content: [{ type: 'text', text: API_ERROR_TEXT }],
    },
    session_id: sessionId,
  });
  write({
    type: 'result',
    subtype: 'success',
    is_error: true,
    stop_reason: 'stop_sequence',
    terminal_reason: 'api_error',
    api_error_status: 400,
    num_turns: 1,
    result: API_ERROR_TEXT,
    total_cost_usd: 0,
    session_id: sessionId,
  });
  process.exit(0);
}

function finishTurn() {
  const text = turn.text;
  turn = null;
  // Checked before every other hook: a runner stage's prompt carries words like
  // "failed" in its own protocol block, which must not trip the "fail" hook.
  if (text.some(t => t.includes(API_ERROR_HOOK))) {
    apiErrorTurn();
    return;
  }
  const toolResultOk = text.some(t => t.includes(TOOL_RESULT_ERROR_HOOK))
    ? false
    : text.some(t => t.includes(TOOL_RESULT_OK_HOOK))
      ? true
      : null;
  const hooked = text.find(t => t.includes(REPLY_HOOK));
  if (hooked) {
    let result = hooked.slice(hooked.indexOf(REPLY_HOOK) + REPLY_HOOK.length);
    const endAt = result.indexOf(REPLY_END_HOOK);
    if (endAt !== -1) result = result.slice(0, endAt);
    if (toolResultOk !== null) writeToolResult(toolResultOk);
    streamText(result);
    write({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result,
      total_cost_usd: total,
      session_id: sessionId,
    });
    if (closing || text.some(t => t.includes(EXIT_AFTER_REPLY_HOOK))) process.exit(0);
    return;
  }
  if (text.some(t => t.includes('fail'))) {
    write({
      type: 'result',
      subtype: 'error_during_execution',
      is_error: true,
      result: 'boom',
      total_cost_usd: total,
      session_id: sessionId,
    });
  } else {
    const result = `echo: ${text.join(' + ')}`;
    streamText(result);
    write({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result,
      total_cost_usd: total,
      session_id: sessionId,
    });
  }
  if (closing) process.exit(0);
}

function stepTurn() {
  if (!turn) return;
  if (turn.step >= 3) {
    finishTurn();
    return;
  }
  turn.step++;
  write({
    type: 'assistant',
    message: {
      role: 'assistant',
      content: [{ type: 'tool_use', name: 'Bash', input: { command: `step ${turn.step}` } }],
    },
  });
  turn.timer = setTimeout(stepTurn, 150);
}

function startTurn(text) {
  total += 0.01;
  turn = { text: [text], step: 0, timer: null };
  if (text.includes('slow')) stepTurn();
  else turn.timer = setTimeout(finishTurn, 20);
}

function handleInterrupt(requestId) {
  write({ type: 'control_response', response: { subtype: 'success', request_id: requestId } });
  if (!turn) return;
  if (turn.timer) clearTimeout(turn.timer);
  turn = null;
  write({
    type: 'result',
    subtype: 'error_during_execution',
    is_error: true,
    result: 'interrupted',
    total_cost_usd: total,
    session_id: sessionId,
  });
  if (closing) process.exit(0);
}

if (interactive) {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', line => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }

    if (msg.type === 'control_request' && msg.request?.subtype === 'interrupt') {
      handleInterrupt(msg.request_id);
      return;
    }
    if (msg.type !== 'user') return;

    const text = String(msg?.message?.content ?? '');
    if (replayUserMessages) write({ type: 'user', message: { role: 'user', content: text } });
    if (text.includes('crash')) process.exit(3);

    if (turn) turn.text.push(text);
    else startTurn(text);
  });
  rl.on('close', () => {
    closing = true;
    if (!turn) process.exit(0);
  });
} else {
  // -p mode: the whole prompt is raw text on stdin, sent once, then closed.
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', d => {
    buf += d;
  });
  process.stdin.on('end', () => {
    closing = true;
    if (buf.includes('crash')) process.exit(3);
    else startTurn(buf);
  });
}
