import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { truncate, errorMessage } from '../util.js';
import { MessageIdTracker, truncateToolResultText, type StreamDeltaEvent } from './claudeStreamEvents.js';

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

// Drives the Claude Code CLI headlessly (claude -p, stream-json).
// Auth rides on the machine's `claude login` (subscription).
//
// Sessions are spawned DETACHED with output going to an NDJSON file, not a pipe.
// The child therefore survives a Friday server restart: on boot the runner
// reattaches with `attach` (same file, stored pid) and the watcher picks up
// where the byte offset left off. Cancellation always kills the process tree.

export interface ClaudeEvent {
  type: string;
  [key: string]: unknown;
}

// One content block inside an assistant or user message: text, a tool call,
// or a tool result.
interface ClaudeContentBlock {
  type: string;
  text?: string;
  name?: string;
  input?: unknown;
  content?: unknown;
  is_error?: boolean;
  // tool_use: the CLI's id for this call. tool_result: the matching id, so a
  // client can pair the call with what came back.
  id?: string;
  tool_use_id?: string;
}

// The shape of one line of the CLI's NDJSON stream. Every field beyond `type`
// only appears on some line types (system/assistant/user/result), so all are
// optional here and read defensively in processLine.
interface ClaudeRawLine {
  type: string;
  subtype?: string;
  session_id?: string;
  model?: string;
  message?: { id?: string; content?: ClaudeContentBlock[] | string };
  // stream_event (--include-partial-messages): the raw Anthropic event this
  // line wraps.
  event?: StreamDeltaEvent;
  // result-line fields
  result?: string;
  is_error?: boolean;
  terminal_reason?: string;
  errors?: unknown[];
  total_cost_usd?: number;
  cost_usd?: number;
  num_turns?: number;
}

function parseRawLine(line: string): ClaudeRawLine | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.type !== 'string') return null;
  return parsed as unknown as ClaudeRawLine;
}

export interface ClaudeResult {
  ok: boolean;
  resultText?: string;
  sessionId?: string | null;
  costUsd?: number;
  // The CLI's own count of agent turns this session used, off the result line's
  // `num_turns`; what a feature's turn budget sums (services/autopilotBreaker.ts).
  turns?: number;
  error?: string | null;
  timedOut?: boolean;
  // The CLI's own machine-readable reason for a non-success stop (e.g.
  // 'max_turns'), straight off the result line's `terminal_reason` field.
  // Callers that need to classify *why* a stage stopped - a resource ceiling
  // the workflow set vs. a genuine agent mistake - must read this, not parse
  // `error`, which is prose meant for people.
  terminalReason?: string | null;
}

export interface ClaudeOptions {
  cwd: string;
  outFile: string;
  prompt?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  // Sent as `--system-prompt`: instructions that would otherwise have to ride
  // on every prompt, paid for once in the CLI's own cached prefix instead
  // (docs/voice-fix-plan.md, Phase 6 - the assistant's cold fallback uses this
  // for the same instructions its warm processes get at spawn).
  systemPrompt?: string;
  allowedTools?: string[];
  maxTurns?: number;
  resume?: string | null;
  timeoutMs?: number;
  // When set, a session that is still producing output as `timeoutMs` runs out
  // is given more time (EXTEND_STEP_MS at a time) instead of being killed, up
  // to this many ms after it started. A session that went quiet for
  // ACTIVE_WITHIN_MS is genuinely stalled and still dies on the deadline.
  timeoutCapMs?: number;
  // Tuning for the above; tests shrink them.
  activeWithinMs?: number;
  extendStepMs?: number;
  onEvent?: (e: ClaudeEvent) => void;
  // Reattach to a session started before a server restart: no spawn, watch the
  // existing file (from `offset`) and the existing pid.
  attach?: { pid: number | null; offset?: number };
  // Called as the watcher advances through the file; persist it to make
  // reattachment resume without replaying already-processed events.
  onOffset?: (offset: number) => void;
  // Keep stdin open and let the CLI hold the session across turns instead of
  // exiting after one, so a caller can steer or interrupt it mid-run.
  interactive?: boolean;
  // Extra environment for the session's process, on top of this server's own:
  // where the product under test is listening, the tools a stage is handed.
  env?: Record<string, string>;
  // MCP servers this session may use: a config file with exactly those
  // servers (the CLI loads no other), the tools pre-approved on them, and
  // the ones refused outright. Absent means no MCP server at all.
  mcp?: { configFile: string; allowedTools: string[]; disallowedTools?: string[] };
  // Extra settings for this session, loaded on top of the ones the repository
  // and the machine already provide: where Friday installs the hooks that hold
  // a stage inside its own worktree.
  settingsFile?: string;
  // Extra directories the CLI may read and write beyond `cwd`, one `--add-dir`
  // per entry - a project-scope stage's cwd is the task workspace, not any one
  // repository's worktree, so the worktrees themselves have to be named
  // explicitly or the CLI would refuse to touch them (docs/product-tasks-plan.md,
  // Phase 2c).
  addDirs?: string[];
  // How long to wait after swallowing an interrupted result before giving up
  // on a follow-up turn and promoting it to final. Exposed for tests; the
  // real default is 20s.
  interruptSettleMs?: number;
  // Adds --include-partial-messages: the CLI writes the reply word by word as
  // stream_event/content_block_delta lines, which processLine turns into
  // text_delta events. Separate from `interactive` on purpose - chat.ts and
  // planMode.ts also run interactive sessions, but forward every onEvent
  // straight to a per-session JSONL/bus with no coalescer, so a token-by-token
  // stream would write (and broadcast) one line per token there, forever. Only
  // a stage worker (stage.ts), which does coalesce, sets this.
  partialMessages?: boolean;
}

export interface ClaudeHandle {
  pid: number | null;
  outFile: string;
  promise: Promise<ClaudeResult>;
  cancel: () => void;
  // Interactive-only; a non-interactive or attached handle's stdin is never
  // open, so these always return false / do nothing and callers need no
  // type narrowing.
  send: (text: string) => boolean;
  interrupt: () => boolean;
  endInput: () => void;
  // Pushes the deadline out by `addMs`, never past `startedAt + capMs`. A
  // no-op once the process has already timed out, been canceled, or was
  // spawned with no timeout at all.
  extendTimeout: (addMs: number, capMs: number) => void;
}

// A runaway-turn guard rather than a budget: every message steered into a
// running session costs turns the caller never accounted for at spawn time.
const INTERACTIVE_TURN_HEADROOM = 10;

let cachedBin: string | null = null;

// Forgets the resolved path, for after an install or removal changes what is on
// this machine: the next resolve looks again instead of trusting a stale answer.
export function resetClaudeBin(): void {
  cachedBin = null;
}

export function resolveClaudeBin(): string {
  if (cachedBin) return cachedBin;
  if (process.env.FRIDAY_CLAUDE_BIN) return (cachedBin = process.env.FRIDAY_CLAUDE_BIN);
  if (process.platform === 'win32') {
    const res = spawnSync('where.exe', ['claude'], { encoding: 'utf8' });
    if (res.status === 0) {
      const lines = res.stdout
        .split(/\r?\n/)
        .map(l => l.trim())
        .filter(Boolean);
      const exe = lines.find(l => l.toLowerCase().endsWith('.exe'));
      if (exe) return (cachedBin = exe);
      if (lines[0]) return (cachedBin = lines[0]);
    }
  }
  // The native installer (`irm https://claude.ai/install.ps1 | iex`, or the
  // curl/bash equivalent) puts the binary here. The server's own PATH may not
  // carry that folder right after an install, so check the fixed location
  // before giving up and trusting the bare name to resolve on PATH.
  const installerPath = path.join(
    os.homedir(),
    '.local',
    'bin',
    process.platform === 'win32' ? 'claude.exe' : 'claude',
  );
  if (fs.existsSync(installerPath)) return (cachedBin = installerPath);
  return (cachedBin = 'claude');
}

export interface ClaudeAuthStatus {
  installed: boolean;
  loggedIn: boolean;
  email: string;
  method: string;
}

// Reads `claude auth status`'s JSON output. Never throws: a missing or broken
// binary is just as much a real machine state as a signed-out one, and every
// caller (the doctor, the setup page) needs a value it can render, not an
// exception to catch.
export function claudeAuthStatus(): ClaudeAuthStatus {
  const signedOut: ClaudeAuthStatus = { installed: false, loggedIn: false, email: '', method: '' };
  let res;
  try {
    res = spawnSync(resolveClaudeBin(), ['auth', 'status'], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  } catch {
    return signedOut;
  }
  if (!res || res.error) return signedOut;

  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout ?? '');
  } catch {
    parsed = null;
  }
  if (!isRecord(parsed)) return { installed: true, loggedIn: false, email: '', method: '' };

  return {
    installed: true,
    loggedIn: parsed.loggedIn === true,
    email: typeof parsed.email === 'string' ? parsed.email : '',
    method: typeof parsed.authMethod === 'string' ? parsed.authMethod : '',
  };
}

export function pidAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return isRecord(err) && err.code === 'EPERM';
  }
}

export function killTree(pid: number | null | undefined): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* already gone */
    }
  }
}

function summarizeInput(name: string, input: unknown): string {
  if (!isRecord(input)) return '';
  if (name === 'Bash') return truncate(typeof input.command === 'string' ? input.command : '', 160);
  if (typeof input.file_path === 'string') return input.file_path;
  if (typeof input.pattern === 'string') return input.pattern;
  try {
    return truncate(JSON.stringify(input), 160);
  } catch {
    return '';
  }
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return (content as unknown[])
      .filter((b): b is ClaudeContentBlock => isRecord(b) && b.type === 'text')
      .map(b => b.text ?? '')
      .join('\n');
  }
  return '';
}

export function runClaude(opts: ClaudeOptions): ClaudeHandle {
  const emit = (e: ClaudeEvent) => {
    try {
      opts.onEvent?.(e);
    } catch {
      /* streaming must never kill a run */
    }
  };

  // ---------- process (spawn or attach) ----------

  let pid: number | null = null;
  let child: ReturnType<typeof spawn> | null = null;
  let childExited = false;
  let childExitCode: number | null = null;
  let spawnError: string | null = null;

  // ---------- interactive stdin state ----------
  // A turn is "in flight" from the moment a user message is written until its
  // result event lands; interrupt() below is only meaningful while it is.
  let stdinEnded = false;
  let turnActive = false;
  let swallowsPending = 0;
  let controlReqSeq = 0;
  let promotionTimer: ReturnType<typeof setTimeout> | null = null;

  if (opts.attach) {
    pid = opts.attach.pid ?? null;
  } else {
    // Tests point this at a script that speaks the same protocol (see fake-claude.mjs).
    const fake = process.env.FRIDAY_FAKE_CLAUDE;
    const bin = fake ? process.execPath : resolveClaudeBin();
    const args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (opts.interactive) args.push('--input-format', 'stream-json', '--replay-user-messages');
    // The answer as it is written, token by token, so a stage tab can render
    // it as the agent types instead of waiting for the whole block (the same
    // reason warmClaude.ts's plain-brain sessions always pass this). Gated on
    // its own option, not `interactive`: chat.ts and planMode.ts also run
    // interactive sessions but have no coalescer, so this would otherwise
    // write (and broadcast) one line per token on every chat/whiteboard turn.
    if (opts.partialMessages) args.push('--include-partial-messages');
    if (opts.model) args.push('--model', opts.model);
    if (opts.effort) args.push('--effort', opts.effort);
    if (opts.permissionMode) args.push('--permission-mode', opts.permissionMode);
    if (opts.systemPrompt) args.push('--system-prompt', opts.systemPrompt);
    const preapproved = [...(opts.allowedTools ?? []), ...(opts.mcp?.allowedTools ?? [])];
    if (preapproved.length) args.push('--allowedTools', preapproved.join(','));
    if (opts.mcp?.disallowedTools?.length) args.push('--disallowedTools', opts.mcp.disallowedTools.join(','));
    if (opts.allowedTools?.length) {
      // --allowedTools only pre-approves; it does not shrink the registry, so the
      // model can still reach Task, Bash, and everything else outside the list. A
      // detached, single-shot run has nobody on stdin to grant those, so a model
      // that wanders into them (delegating to a subagent, then idling on
      // ScheduleWakeup waiting for it) just burns the deadline instead of writing
      // a result. Interactive sessions keep a human who can grant that access
      // live, so only narrow the actual registry when nobody is there to. The
      // built-in registry is what --tools narrows; MCP tools ride alongside it.
      if (!opts.interactive) args.push('--tools', opts.allowedTools.join(','));
    }
    // An explicitly empty list means no built-in tools at all: a brain that only
    // talks must never sit waiting on a tool-permission prompt nobody can answer.
    else if (opts.allowedTools && opts.allowedTools.length === 0) args.push('--tools', '');
    // MCP servers come only from Friday's own config for the run: the ones the
    // project turned on, or none. The machine's other servers (mail, files) are
    // never loaded by accident.
    if (opts.mcp) args.push('--mcp-config', opts.mcp.configFile);
    args.push('--strict-mcp-config');
    if (opts.settingsFile) args.push('--settings', opts.settingsFile);
    for (const dir of opts.addDirs ?? []) args.push('--add-dir', dir);
    if (opts.maxTurns) {
      const maxTurns = opts.interactive ? opts.maxTurns + INTERACTIVE_TURN_HEADROOM : opts.maxTurns;
      args.push('--max-turns', String(maxTurns));
    }
    if (opts.resume) args.push('--resume', opts.resume);

    const env: Record<string, string | undefined> = { ...process.env, FORCE_COLOR: '0', ...(opts.env ?? {}) };
    delete env.CLAUDECODE;
    delete env.CLAUDE_CODE_ENTRYPOINT;

    try {
      const fd = fs.openSync(opts.outFile, 'a');
      child = spawn(bin, fake ? [fake, ...args] : args, {
        cwd: opts.cwd,
        env,
        windowsHide: true,
        detached: true,
        stdio: ['pipe', fd, fd],
      });
      fs.closeSync(fd);
      pid = child.pid ?? null;
      child.on('error', err => {
        spawnError = err.message;
        childExited = true;
      });
      child.on('exit', code => {
        childExited = true;
        childExitCode = code;
      });
      child.stdin?.on('error', () => {});
      if (opts.interactive) {
        child.stdin?.write(
          JSON.stringify({ type: 'user', message: { role: 'user', content: opts.prompt ?? '' } }) + '\n',
        );
        turnActive = true;
      } else {
        child.stdin?.write(opts.prompt ?? '');
        child.stdin?.end();
        stdinEnded = true;
      }
      child.unref(); // the session must not keep the server alive, nor die with it
    } catch (err) {
      spawnError = `failed to start claude: ${errorMessage(err)}`;
      childExited = true;
    }
  }

  // ---------- file watcher ----------

  let offset = opts.attach?.offset ?? 0;
  let carry = '';
  // Tracks the message id a content_block_delta's `turn` key is built from -
  // see claudeStreamEvents.ts. One per handle, since a message id is only
  // unique within this stream.
  const messageIdTracker = new MessageIdTracker();
  let sessionId: string | null = null;
  let resultText = '';
  let resultSubtype = '';
  let terminalReason = '';
  let resultErrors: string[] = [];
  let costUsd = 0;
  let turns = 0;
  let sawSuccess = false;
  let sawResult = false;
  let rawTail = '';
  let timedOut = false;
  let killed = false;
  let resolveFn: ((r: ClaudeResult) => void) | null = null;

  const alive = (): boolean => {
    if (opts.attach) return pidAlive(pid);
    return !childExited;
  };

  const kill = () => {
    if (killed) return;
    killed = true;
    killTree(pid);
  };

  const ACTIVE_WITHIN_MS = opts.activeWithinMs ?? 3 * 60_000;
  const EXTEND_STEP_MS = opts.extendStepMs ?? 5 * 60_000;
  const startedAt = Date.now();
  let lastActivityAt = startedAt;
  let deadline = opts.timeoutMs ? startedAt + opts.timeoutMs : null;
  let timer: NodeJS.Timeout | null = null;
  function armTimer(): void {
    if (timer) clearTimeout(timer);
    timer =
      deadline == null
        ? null
        : setTimeout(
            () => {
              // Runs 194, 213 and 215 were all killed at exactly 30 minutes
              // while still working, then finished in a resumed attempt a few
              // minutes later: a fixed wall clock punishes a long feature, not
              // a stuck agent. Output within the last ACTIVE_WITHIN_MS is the
              // difference, bounded by the cap so a runaway still dies.
              const cap = opts.timeoutCapMs != null ? startedAt + opts.timeoutCapMs : null;
              if (cap != null && !killed && Date.now() - lastActivityAt < ACTIVE_WITHIN_MS && Date.now() < cap) {
                deadline = Math.min(Date.now() + EXTEND_STEP_MS, cap);
                emit({ type: 'note', text: 'Stage is still making progress; extending its time budget.' });
                armTimer();
                return;
              }
              timedOut = true;
              kill();
            },
            Math.max(0, deadline - Date.now()),
          );
  }
  armTimer();

  // A message a human sends while a stage is steerable buys the stage more
  // time to act on it, capped so an unattended runaway still dies eventually.
  const extendTimeout = (addMs: number, capMs: number): void => {
    if (deadline == null || killed || timedOut) return;
    deadline = Math.min(deadline + addMs, startedAt + capMs);
    armTimer();
  };

  function processLine(line: string): void {
    line = line.trim();
    if (!line) return;
    const e = parseRawLine(line);
    lastActivityAt = Date.now();
    if (!e) {
      rawTail = (rawTail + '\n' + line).slice(-2000);
      emit({ type: 'raw', text: truncate(line, 300) });
      return;
    }
    if (e.session_id) sessionId = e.session_id;
    // Real activity after a swallowed interrupt means a new turn is under way;
    // the 20s promotion timer only exists for the case where nothing follows.
    if (e.type === 'system' || e.type === 'assistant') clearPromotionTimer();
    if (e.type === 'system' && e.subtype === 'init') {
      emit({ type: 'init', model: e.model ?? opts.model ?? '', session_id: e.session_id });
    } else if (e.type === 'assistant') {
      const blocks = e.message?.content;
      const arr = Array.isArray(blocks) ? blocks : [];
      const messageId = e.message?.id ?? '';
      arr.forEach((b, blockIndex) => {
        // `turn` pairs this settled block with the text_delta events that
        // streamed it in, keyed the same way (see the stream_event branch
        // below): both read off the same message id and block index.
        if (b.type === 'text' && b.text)
          emit({ type: 'text', text: truncate(b.text, 4000), turn: `${messageId}:${blockIndex}` });
        else if (b.type === 'tool_use')
          emit({ type: 'tool', name: b.name, detail: summarizeInput(b.name ?? '', b.input), tool_use_id: b.id });
      });
    } else if (e.type === 'user') {
      const blocks = e.message?.content;
      const arr = Array.isArray(blocks) ? blocks : [];
      const isToolResult = arr.some(b => b.type === 'tool_result');
      for (const b of arr) {
        if (b.type === 'tool_result') {
          const text = truncateToolResultText(extractText(b.content));
          emit({ type: 'tool_result', tool_use_id: b.tool_use_id, ok: !b.is_error, text });
          // Kept alongside `tool_result` for now: the Runs tab still reads
          // this one until step 7 folds it into the new shape.
          if (b.is_error) emit({ type: 'tool_error', text: truncate(extractText(b.content), 400) });
        }
      }
      // A replayed user message (--replay-user-messages) is a delivery receipt:
      // the CLI echoes it back the moment it consumes it off stdin.
      if (!isToolResult) {
        const text = extractText(blocks);
        if (text) emit({ type: 'user_replay', text });
      }
    } else if (e.type === 'stream_event') {
      // Every stream_event shape besides message_start and a text
      // content_block_delta is ignored entirely - not emitted, not `raw`;
      // see MessageIdTracker.
      const delta = messageIdTracker.onStreamEvent(e.event);
      if (delta) emit({ type: 'text_delta', turn: delta.turn, text: delta.text });
    } else if (e.type === 'result') {
      turnActive = false;
      sawResult = true;
      // `subtype` alone is not enough. When the API refuses the turn itself -
      // an old CLI against a newer model, a 400, an overload - the CLI still
      // writes `subtype: "success"` and puts the error sentence in `result`,
      // with `is_error: true` and `terminal_reason: "api_error"` as the only
      // signal that the agent never got a turn. Trusting `subtype` there made
      // callers treat an error message as the agent's own output: a stage
      // reported done, with the API's complaint offered up as its deliverable.
      // warmClaude.ts's reader has always read both fields; this one now does too.
      sawSuccess = e.subtype === 'success' && e.is_error !== true;
      resultText = e.result ?? resultText;
      resultSubtype = e.subtype ?? resultSubtype;
      terminalReason = e.terminal_reason ?? terminalReason;
      if (Array.isArray(e.errors)) resultErrors = e.errors.map(String);
      costUsd = Number(e.total_cost_usd ?? e.cost_usd ?? 0) || 0;
      turns = Number(e.num_turns ?? turns) || 0;

      // With stdin open the process emits one `result` per turn, not one per
      // process, so only the first result not swallowed by an interrupt is
      // the caller's answer. A plain send() needs no swallow: it is absorbed
      // into the turn already running and its result is the one that resolves.
      if (opts.interactive && swallowsPending > 0) {
        swallowsPending--;
        emit({ type: 'interrupted', ok: sawSuccess, costUsd });
        armPromotionTimer();
      } else {
        clearPromotionTimer();
        emit({ type: 'result', ok: sawSuccess, costUsd });
        // A result line can still land after the deadline fired (or cancel()
        // was called) and kill() was issued: the process can flush its last
        // turn's output before the kill signal actually reaches it. Once
        // timedOut/killed is set, the poller below is the only thing allowed
        // to resolve the promise, so a straggling "success" can never
        // overwrite an already-decided timeout or cancellation.
        if (opts.interactive && !timedOut && !killed) resolveFn?.(currentResult());
      }
    }
  }

  function currentResult(): ClaudeResult {
    return {
      ok: sawSuccess,
      resultText,
      sessionId,
      costUsd,
      turns,
      error: sawSuccess ? null : describeResultFailure(),
      terminalReason: sawSuccess ? null : terminalReason || null,
    };
  }

  function clearPromotionTimer(): void {
    if (promotionTimer) {
      clearTimeout(promotionTimer);
      promotionTimer = null;
    }
  }

  // Closes the race where an interrupt lands exactly as a turn ends naturally:
  // the swallowed result would otherwise never be superseded and the caller
  // would hang until its own timeout instead of the CLI's.
  function armPromotionTimer(): void {
    clearPromotionTimer();
    promotionTimer = setTimeout(() => {
      promotionTimer = null;
      // Same guard as the direct result path above: don't let a promotion
      // resolve override a deadline/cancel that already fired.
      if (timedOut || killed) return;
      emit({ type: 'result', ok: sawSuccess, costUsd });
      resolveFn?.(currentResult());
    }, opts.interruptSettleMs ?? 20_000);
  }

  // The CLI only writes a `result` string on ordinary success/failure. Non-success
  // terminations (hitting --max-turns, being killed mid-turn, etc) instead leave
  // `resultText` empty and the real reason in `subtype`/`terminal_reason`/`errors` -
  // without this, every one of those collapses into the same uninformative
  // "agent reported an error", which is indistinguishable from a genuine agent
  // mistake in incidents and postmortems.
  function describeResultFailure(): string {
    if (resultText) return resultText;
    const parts: string[] = [];
    if (resultSubtype && resultSubtype !== 'success') parts.push(resultSubtype.replace(/_/g, ' '));
    if (terminalReason) parts.push(`terminal reason: ${terminalReason}`);
    if (resultErrors.length) parts.push(resultErrors.join('; '));
    return parts.length ? parts.join(' - ') : 'agent reported an error';
  }

  function drain(): void {
    let size = 0;
    try {
      size = fs.statSync(opts.outFile).size;
    } catch {
      return;
    }
    if (size <= offset) return;
    let text = '';
    try {
      const fd = fs.openSync(opts.outFile, 'r');
      const buf = Buffer.alloc(size - offset);
      fs.readSync(fd, buf, 0, buf.length, offset);
      fs.closeSync(fd);
      text = buf.toString('utf8');
    } catch {
      return;
    }
    offset = size;
    const parts = (carry + text).split('\n');
    carry = parts.pop() ?? '';
    for (const line of parts) processLine(line);
    try {
      opts.onOffset?.(offset - Buffer.byteLength(carry, 'utf8'));
    } catch {
      /* persistence is best-effort */
    }
  }

  const promise = new Promise<ClaudeResult>(resolve => {
    resolveFn = resolve;
    let graceReads = 0;
    const tick = setInterval(() => {
      drain();
      if (alive()) return;
      // process is gone; give buffered file writes a moment to land
      graceReads++;
      if (graceReads < 3) return;
      clearInterval(tick);
      if (timer) clearTimeout(timer);
      clearPromotionTimer();
      drain();
      if (carry.trim()) {
        processLine(carry);
        carry = '';
      }

      if (spawnError) {
        resolve({ ok: false, error: `${spawnError}. Is Claude Code installed and on PATH?` });
      } else if (timedOut) {
        resolve({ ok: false, sessionId, costUsd, turns, timedOut: true, error: 'stage timed out' });
      } else if (killed) {
        resolve({ ok: false, sessionId, costUsd, turns, error: 'canceled' });
      } else if (sawResult) {
        resolve({
          ok: sawSuccess,
          resultText,
          sessionId,
          costUsd,
          turns,
          error: sawSuccess ? null : describeResultFailure(),
          terminalReason: sawSuccess ? null : terminalReason || null,
        });
      } else {
        const code = child ? childExitCode : null;
        const hint =
          rawTail.includes('login') || rawTail.includes('auth')
            ? ' (is this machine logged in? run: claude login)'
            : '';
        resolve({
          ok: false,
          sessionId,
          costUsd,
          turns,
          error: `agent process ended without a result${code !== null ? ` (exit ${code})` : ''}${hint}: ${truncate(rawTail, 400)}`,
        });
      }
    }, 800);
  });

  // ---------- interactive stdin controls ----------
  // A non-interactive spawn ends stdin right away and an attached handle has
  // no child at all, so these fall through to "false" naturally in both cases.

  function send(text: string): boolean {
    if (!child || childExited || stdinEnded || !child.stdin) return false;
    try {
      child.stdin.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
    } catch {
      return false;
    }
    turnActive = true;
    return true;
  }

  function interrupt(): boolean {
    if (!child || childExited || stdinEnded || !child.stdin) return false;
    // No turn in flight: the last event seen was a result and nothing has
    // been sent since, so there is nothing left to cancel.
    if (!turnActive) return false;
    const requestId = `friday-interrupt-${++controlReqSeq}`;
    try {
      child.stdin.write(
        JSON.stringify({ type: 'control_request', request_id: requestId, request: { subtype: 'interrupt' } }) + '\n',
      );
    } catch {
      return false;
    }
    swallowsPending++;
    return true;
  }

  function endInput(): void {
    if (!child || stdinEnded) return;
    stdinEnded = true;
    try {
      child.stdin?.end();
    } catch {
      /* already closed */
    }
  }

  return { pid, outFile: opts.outFile, promise, cancel: kill, send, interrupt, endInput, extendTimeout };
}

export function claudeVersion(): string | null {
  const res = spawnSync(resolveClaudeBin(), ['--version'], { encoding: 'utf8', windowsHide: true });
  if (res.status === 0) return res.stdout.trim().split(/\r?\n/)[0];
  return null;
}
