import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { resolveClaudeBin } from './claude.js';
import { truncate, errorMessage } from '../util.js';
import { log } from '../log.js';
import { DATA_DIR } from '../env.js';

// Warm Claude sessions: one long-lived `claude -p --input-format stream-json`
// process per key, fed one user message at a time over stdin. The CLI's
// start-up and session replay (~5 s) is paid once; every later turn costs only
// model time (~1.5 s). Used by the assistant so a spoken request is answered
// while it still feels like a conversation, on the machine's own login, with no
// API key. Anything that goes wrong here returns null and the caller falls back
// to a cold call, so a broken warm session can never break a turn.

export interface WarmTurnResult {
  text: string;
  cost: number;
  sessionId: string | null;
}

interface Pending {
  resolve: (r: WarmTurnResult) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  onDelta?: (text: string) => void;
  // Set on the one message this pool sends without being asked (see
  // sendWarmup below): it must never count toward `turns`, or isFresh(key)
  // would see a used-up conversation the instant a process was spawned, and
  // the assistant's real first turn would get the terser follow-up prompt
  // instead of the full first-prompt instructions it needs.
  isWarmup?: boolean;
}

interface WarmSession {
  key: string;
  child: ChildProcess;
  sessionId: string | null;
  turns: number;
  // How many times the warm-up below has completed on this process - 0 or 1
  // in practice, since a process is spawned once and warmed once, but a
  // count rather than a flag costs nothing and reads the same either way.
  warmups: number;
  lastUsed: number;
  lastCost: number; // the CLI reports cost cumulatively; we hand out deltas
  buffer: string;
  pending: Pending | null;
  queue: (() => void)[];
  dead: boolean;
  model: string;
  // The CLI's --effort flag; '' means none was passed, the CLI's own default.
  effort: string;
  allowedTools: string[];
  // What this process was told to be, beyond model and tools (see
  // PlainBrainOptions below): remembered so warmTurn's "replace when the
  // configuration differs" check also catches a caller asking for a
  // different system prompt on the same key.
  systemPrompt?: string;
}

// Options that make a warm process a plain brain: no instructions of its own
// beyond a system prompt a caller supplies, and no tools it was not
// explicitly handed (docs/voice-fix-plan.md, Findings B - the assistant's
// warm processes were loading the machine's other MCP servers and thinking
// for seconds before ever answering, because nothing here restricted either).
export interface PlainBrainOptions {
  // Sent as `--system-prompt`, so the instructions that used to ride on every
  // first prompt are paid for once, in the CLI's own cached prefix, instead
  // of on every fresh process.
  systemPrompt?: string;
  // Isolates this process from every MCP server the machine happens to have
  // configured (Linear and anything else) and turns extended thinking off,
  // which together were most of a warm process's time to first token: an
  // empty `--mcp-config` plus `--strict-mcp-config` mean no server at all,
  // and `MAX_THINKING_TOKENS=0` on the child's env skips the model's own
  // seconds of thinking before it writes a word.
  noMcp?: boolean;
  // The CLI's --effort flag. Omitted means 'low', the assistant's long-standing
  // default; '' means no flag at all, the CLI's own default. A session already
  // running on a different effort is replaced, the same as one on a different
  // model (services/builtinAgents.ts is where the assistant's comes from).
  effort?: string;
}

// Whether a key's process can answer a real turn without also paying for the
// CLI's own lazy start-up (docs/voice-fix-plan.md, Findings B: a spawn's first
// turn measured 13s on the live app; later warm turns ~3.6s). 'cold' is no
// live process at all; 'warming' is a process that exists but has not yet
// finished the one-off warm-up turn below; 'ready' is a warm-up that returned
// while the process is still alive. Read by assistant.ts's brainStatus so the
// panel can show the difference instead of a spoken request just seeming slow.
export type WarmState = 'cold' | 'warming' | 'ready';

export function warmState(key: string): WarmState {
  const s = sessions.get(key);
  if (!s || s.dead) return 'cold';
  return s.warmups > 0 ? 'ready' : 'warming';
}

// Overridable by env for tests only (like FRIDAY_FAKE_CLAUDE): 30 minutes of
// real, wall-clock idle time is not something a test should wait out, and the
// reaper is a singleton timer for the life of the process, so a test that
// wants to see it fire imports its own copy of this module with these set
// small first (see warmClaude.test.ts's "the idle reaper" tests).
const IDLE_MS = Number(process.env.FRIDAY_WARM_IDLE_MS) || 30 * 60 * 1000;
const REAPER_TICK_MS = Number(process.env.FRIDAY_WARM_REAPER_TICK_MS) || 60_000;
const TURN_TIMEOUT_MS = 60 * 1000;
const MAX_SESSIONS = 12;
// How long to wait before bringing a keep-warm process back after something
// takes it down - a crash, a timed-out turn, or a deliberate endWarm. Short
// enough that the next spoken word rarely finds it still missing; long enough
// that a process which keeps failing does not spin in a tight respawn loop.
const RESPAWN_MS = 1000;

const sessions = new Map<string, WarmSession>();
let reaper: NodeJS.Timeout | null = null;

// Keys whose process must always be ready - the desktop app while the wake
// word is armed (step 6.1). Exempt from the idle reaper below, and everything
// needed to bring it back the same way if it ever goes away.
const keepWarmKeys = new Map<string, { model: string; allowedTools: string[] } & PlainBrainOptions>();

// Mark a key as always-on: prewarm it now, and keep it that way - exempt from
// the idle reaper, and respawned on its own if the process ever exits, so the
// next spoken word after standing idle does not pay for a cold start.
export function keepWarm(
  key: string,
  model = 'sonnet',
  allowedTools: string[] = [],
  extras: PlainBrainOptions = {},
): void {
  keepWarmKeys.set(key, { model, allowedTools, ...extras });
  prewarm(key, model, allowedTools, extras);
}

// The thing that wanted this key always-on (the wake word) no longer does:
// back to being reaped like any other session after IDLE_MS with nothing said.
// The process already running, if there is one, is left alone.
export function releaseWarm(key: string): void {
  keepWarmKeys.delete(key);
}

function respawnIfKeptWarm(key: string): void {
  const cfg = keepWarmKeys.get(key);
  if (!cfg) return;
  const { model, allowedTools, ...extras } = cfg;
  setTimeout(() => prewarm(key, model, allowedTools, extras), RESPAWN_MS).unref();
}

function ensureReaper(): void {
  if (reaper) return;
  reaper = setInterval(() => {
    const now = Date.now();
    for (const s of sessions.values())
      if (!s.pending && !keepWarmKeys.has(s.key) && now - s.lastUsed > IDLE_MS) discard(s, 'idle');
  }, REAPER_TICK_MS);
  reaper.unref();
}

function discard(s: WarmSession, why: string): void {
  if (s.dead) return;
  s.dead = true;
  sessions.delete(s.key);
  if (s.pending) {
    clearTimeout(s.pending.timer);
    s.pending.reject(new Error(`warm session ended (${why})`));
    s.pending = null;
  }
  try {
    s.child.stdin?.end();
  } catch {
    /* already closed */
  }
  try {
    s.child.kill();
  } catch {
    /* already gone */
  }
  // 'replaced' is warmTurn swapping model or tools: it spawns the replacement
  // itself, in the same call, so respawning here would only race it. 'ended'
  // is a deliberate endWarm; that respawns separately, see endWarm below, so a
  // conversation ending with "that's all" is not immediately undone by a
  // reaper-style timer racing the caller's own decision. Everything else - a
  // crash, a timed-out turn, the CLI exiting on its own - was not anyone's
  // choice, so a keep-warm key gets its process back.
  if (why !== 'replaced' && why !== 'ended') respawnIfKeptWarm(s.key);
}

// A config file naming no MCP servers at all, so `--mcp-config <this>
// --strict-mcp-config` isolates a plain-brain process from every server the
// machine happens to have configured (Linear and anything else), the same
// way a project's own config isolates a workflow stage. Written once; every
// later plain-brain spawn just points at it.
function noMcpConfigFile(): string {
  const dir = path.join(DATA_DIR, 'mcp');
  const file = path.join(dir, 'none.json');
  try {
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify({ mcpServers: {} }));
  } catch (err) {
    log.warn(`[warm claude] could not write the empty MCP config: ${errorMessage(err)}`);
  }
  return file;
}

function spawnSession(
  key: string,
  model: string,
  allowedTools: string[] = [],
  extras: PlainBrainOptions = {},
): WarmSession {
  const args = [
    '-p',
    '--input-format',
    'stream-json',
    '--output-format',
    'stream-json',
    '--verbose',
    // The answer as it is written, token by token, so a caller can start
    // speaking the first sentence instead of waiting for the whole reply
    // (step 4.2). Callers that pass no onDelta simply ignore the extra lines.
    '--include-partial-messages',
    '--model',
    model,
    '--permission-mode',
    'default',
  ];
  // An empty effort leaves the CLI to its own default, the same as runClaude.
  const effort = extras.effort ?? 'low';
  if (effort) args.push('--effort', effort);
  // allowedTools lets a caller widen a session past no tools at all - step
  // 6.4 tried handing the assistant's screenshot pass Read this way, so it
  // could read the file the client saved the same way the cold path does,
  // but reading the CLI's own transcript of a live turn showed the model
  // reaching for Read on an ordinary spoken question that had nothing to do
  // with a screenshot (docs/voice-fix-plan.md, the readiness wave): a tool
  // that is merely available gets used, whether or not the turn needs it.
  // The assistant now never warms a session with a tool - a screenshot goes
  // through the cold `runClaude` fallback instead, with `allowedTools:
  // ['Read']` there - and this stays general for whatever caller next has an
  // actual reason to hand a warm session one. A tool never needs a human's
  // approval here either way - Claude Code does not gate read-only tools
  // behind a permission prompt in any mode, unlike Bash or Edit - so
  // `--permission-mode default` above is unchanged regardless; allowedTools
  // only widens the registry (--tools) and pre-approves it (--allowedTools).
  // A session given nothing gets `--tools ''`.
  if (allowedTools.length) {
    args.push('--allowedTools', allowedTools.join(','));
    args.push('--tools', allowedTools.join(','));
  } else {
    args.push('--tools', '');
  }
  if (extras.systemPrompt) args.push('--system-prompt', extras.systemPrompt);
  if (extras.noMcp) args.push('--mcp-config', noMcpConfigFile(), '--strict-mcp-config');
  const env: Record<string, string | undefined> = { ...process.env, FORCE_COLOR: '0' };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  // A plain brain never needs to think before it answers (docs/voice-fix-plan.md,
  // Findings B: 5s of extended thinking, measured, before the first word). This
  // rides with `noMcp` rather than its own option because both describe the same
  // thing - a warm process with nothing of its own beyond a system prompt.
  if (extras.noMcp) env.MAX_THINKING_TOKENS = '0';
  // Tests point this at a script that speaks the same protocol.
  const fake = process.env.FRIDAY_FAKE_CLAUDE;
  const child = fake
    ? spawn(process.execPath, [fake, ...args], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    : spawn(resolveClaudeBin(), args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const s: WarmSession = {
    key,
    child,
    sessionId: null,
    turns: 0,
    warmups: 0,
    lastUsed: Date.now(),
    lastCost: 0,
    buffer: '',
    pending: null,
    queue: [],
    dead: false,
    model,
    effort,
    allowedTools: [...allowedTools],
    systemPrompt: extras.systemPrompt,
  };
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => onData(s, chunk));
  child.stderr?.on('data', (d: Buffer) => {
    const t = String(d).trim();
    if (t) log.warn(`[warm claude ${key}] ${truncate(t, 300)}`);
  });
  child.on('error', err => {
    log.warn(`[warm claude ${key}] ${err.message}`);
    discard(s, err.message);
  });
  child.on('exit', code => discard(s, `exit ${code}`));
  child.stdin?.on('error', () => {});
  sessions.set(key, s);
  ensureReaper();
  return s;
}

// One line of the CLI's stream-json output. Only the fields this pool reads are
// named; the CLI sends plenty more on the same line.
interface StreamEvent {
  session_id?: string;
  type?: string;
  subtype?: string;
  total_cost_usd?: number;
  is_error?: boolean;
  result?: string;
  errors?: unknown[];
}

// A line the CLI wrote, or null when it is not JSON or not an object: either way
// there is nothing on it for us, exactly as an unreadable line has always been.
function parseEvent(line: string): StreamEvent | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  return parsed && typeof parsed === 'object' ? parsed : null;
}

function onData(s: WarmSession, chunk: string): void {
  s.buffer += chunk;
  let i: number;
  while ((i = s.buffer.indexOf('\n')) >= 0) {
    const line = s.buffer.slice(0, i).trim();
    s.buffer = s.buffer.slice(i + 1);
    if (!line) continue;
    const e = parseEvent(line);
    if (!e) continue;
    if (e.session_id) s.sessionId = e.session_id;
    if (s.pending?.onDelta) {
      const delta = textDelta(e);
      if (delta) {
        try {
          s.pending.onDelta(delta);
        } catch (err) {
          // A listener that throws must not cost the turn its result.
          const why = err instanceof Error ? err.message : String(err);
          log.warn(`[warm claude ${s.key}] delta listener failed: ${truncate(why, 200)}`);
        }
        continue;
      }
    }
    if (e.type !== 'result' || !s.pending) continue;
    const p = s.pending;
    s.pending = null;
    clearTimeout(p.timer);
    const total = Number(e.total_cost_usd ?? 0) || 0;
    const cost = Math.max(0, total - s.lastCost);
    s.lastCost = total;
    // The warm-up is not a turn of the conversation - see isWarmup above -
    // so it never advances `turns`; sendWarmup's own resolve/reject below
    // moves `warmups` instead.
    if (!p.isWarmup) s.turns++;
    s.lastUsed = Date.now();
    if (e.is_error || e.subtype !== 'success') {
      p.reject(
        new Error(
          `claude turn ${e.subtype ?? 'failed'}: ${truncate(String(e.result ?? (Array.isArray(e.errors) ? e.errors.join('; ') : '')), 200)}`,
        ),
      );
    } else {
      p.resolve({ text: String(e.result ?? ''), cost, sessionId: s.sessionId });
    }
    s.queue.shift()?.();
  }
}

// One piece of the answer as the model writes it. With
// --include-partial-messages the CLI wraps the raw Anthropic event in a
// stream_event line; both that shape and a bare content_block_delta are read,
// because a missed delta costs the caller its streaming silently rather than
// loudly. Anything that is not model prose (thinking, tool input) is ignored.
interface PartialMessage {
  type?: unknown;
  event?: unknown;
  delta?: { type?: unknown; text?: unknown };
}

function textDelta(line: unknown): string {
  const outer = line as PartialMessage | null;
  const ev = (outer?.type === 'stream_event' ? outer.event : outer) as PartialMessage | null;
  if (!ev || ev.type !== 'content_block_delta') return '';
  const d = ev.delta;
  if (!d || (d.type !== undefined && d.type !== 'text_delta')) return '';
  return typeof d.text === 'string' ? d.text : '';
}

// Whether the next turn on this key starts a brand-new CLI session (and so
// needs the full first prompt rather than a follow-up).
export function isFresh(key: string): boolean {
  const s = sessions.get(key);
  return !s || s.dead || s.turns === 0;
}

// The one message this pool ever sends without being asked to. The CLI's own
// start-up (resolving the model, replaying an empty session) is lazy - it
// happens on the first real turn, not on process spawn - so without this a
// spawned process looks warm while still owing its caller a cold start. A
// short, fixed prompt keeps the cost of paying for that start-up now, instead
// of during the person's first spoken word.
const WARMUP_TEXT = 'Warm-up: reply with the single word ok.';

// Send the warm-up and, once it returns (or fails), record it: `warmups` for
// warmState, and a log line so the server log shows when the app actually
// became ready, not just when the process was spawned. Queued the same way a
// real turn would be, so a caller that sends a real message the instant a
// session is spawned lands behind this instead of racing it on the same
// stdin (the pool already serializes one write at a time per process).
function sendWarmup(s: WarmSession): void {
  const startedAt = Date.now();
  const run = () => {
    if (s.dead) return;
    const timer = setTimeout(() => discard(s, 'warm-up timed out'), TURN_TIMEOUT_MS);
    s.pending = {
      resolve: () => {
        s.warmups++;
        log.info(`[assistant] brain ready`, {
          key: s.key,
          warmup_ms: Date.now() - startedAt,
          system_prompt_chars: s.systemPrompt?.length ?? 0,
        });
      },
      reject: err => {
        log.warn(`[warm claude ${s.key}] warm-up failed: ${truncate(errorMessage(err), 200)}`);
      },
      timer,
      isWarmup: true,
    };
    try {
      s.child.stdin!.write(JSON.stringify({ type: 'user', message: { role: 'user', content: WARMUP_TEXT } }) + '\n');
    } catch (err) {
      clearTimeout(timer);
      s.pending = null;
      discard(s, errorMessage(err));
    }
  };
  if (s.pending) s.queue.push(run);
  else run();
}

// Start the process now so the first real turn does not pay for start-up, and
// warm it up (see sendWarmup) so that start-up itself is paid before the
// first real turn arrives, not during it.
export function prewarm(
  key: string,
  model = 'sonnet',
  allowedTools: string[] = [],
  extras: PlainBrainOptions = {},
): void {
  if (sessions.has(key)) return;
  if (sessions.size >= MAX_SESSIONS) return;
  try {
    const s = spawnSession(key, model, allowedTools, extras);
    sendWarmup(s);
  } catch (err) {
    log.warn(`[warm claude] prewarm failed: ${errorMessage(err)}`);
  }
}

export interface WarmTurnOptions extends PlainBrainOptions {
  model?: string;
  timeoutMs?: number;
  // Called with the answer as it is written, before the turn is finished.
  onDelta?: (text: string) => void;
  // Tools this turn's session may call, pre-approved and the only ones in its
  // registry (step 6.4). Omitted or empty keeps a warm session unable to call
  // any tool at all, as before this step.
  allowedTools?: string[];
}

// Same tools, in any order: a session need not be torn down and respawned
// just because a caller listed Read before Bash where another listed it after.
function sameTools(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((t, i) => t === sb[i]);
}

export function warmTurn(key: string, text: string, opts: WarmTurnOptions = {}): Promise<WarmTurnResult> {
  const model = opts.model ?? 'sonnet';
  const effort = opts.effort ?? 'low';
  const allowedTools = opts.allowedTools ?? [];
  let s = sessions.get(key);
  if (
    s &&
    (s.dead ||
      s.model !== model ||
      s.effort !== effort ||
      !sameTools(s.allowedTools, allowedTools) ||
      (s.systemPrompt ?? '') !== (opts.systemPrompt ?? ''))
  ) {
    discard(s, 'replaced');
    s = undefined;
  }
  if (!s) {
    if (sessions.size >= MAX_SESSIONS) return Promise.reject(new Error('too many warm sessions'));
    s = spawnSession(key, model, allowedTools, { systemPrompt: opts.systemPrompt, noMcp: opts.noMcp, effort });
  }
  const session = s;
  return new Promise<WarmTurnResult>((resolve, reject) => {
    const run = () => {
      if (session.dead) {
        reject(new Error('warm session is gone'));
        return;
      }
      const timer = setTimeout(() => {
        discard(session, 'turn timed out');
      }, opts.timeoutMs ?? TURN_TIMEOUT_MS);
      session.pending = { resolve, reject, timer, onDelta: opts.onDelta };
      session.lastUsed = Date.now();
      try {
        session.child.stdin!.write(JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n');
      } catch (err) {
        clearTimeout(timer);
        session.pending = null;
        discard(session, errorMessage(err));
        reject(err instanceof Error ? err : new Error(errorMessage(err)));
      }
    };
    // One turn at a time per process; later turns wait their turn.
    if (session.pending) session.queue.push(run);
    else run();
  });
}

export function endWarm(key: string): void {
  const s = sessions.get(key);
  if (s) discard(s, 'ended');
  // A conversation ending ("that's all") still ends the process - the person
  // hears it stop - but if the wake word wants an ear kept on regardless, give
  // it one back shortly after, so standby is never left without a warm
  // process just because the last conversation said goodbye.
  respawnIfKeptWarm(key);
}

export function warmStats(): { sessions: number; keys: string[] } {
  return { sessions: sessions.size, keys: [...sessions.keys()] };
}
