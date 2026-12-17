import path from 'node:path';
import { one, update, parseJson } from '../../db.js';
import { RUNS_DIR } from '../../env.js';
import { asRecord, errorMessage, parseMarker, str, truncate } from '../../util.js';
import { runClaude, type ClaudeResult } from '../claude.js';
import { runAs } from '../builtinAgents.js';
import * as appUnderTest from '../appUnderTest.js';
import type { RunningApp } from '../appUnderTest.js';
import { acquireAppSlot, AppSlotAbortedError, type AppSlotHolder } from '../runner/appSlot.js';
import { normalizeVerification, type VerificationLogin, type VerificationSettings } from '../verification.js';
import { ANSWER_MARKER, discoveryPrompt, retryPrompt } from './prompt.js';

// Works out a project's verification recipe with a read-only agent, proves it
// by starting the product once, and saves only a recipe that started
// (docs/verification-discovery-plan.md, Discovery). Imports nothing from
// routes/, and only the leaf appSlot.ts from the runner, so the runner can
// import this service back without a cycle.

export const MAX_ROUNDS = 3;
const DISCOVERY_MAX_TURNS = 40;
const DISCOVERY_TIMEOUT_MS = 10 * 60 * 1000;
const DISCOVERY_TOOLS = ['Read', 'Glob', 'Grep'];

export interface DiscoveryOpts {
  // Names the test-started instance (see appUnderTest.StartOptions.label).
  label?: string;
  baseBranch?: string;
  // 'held': the caller already holds the project's app slot (a stage that took
  // it before asking), so the instance that started is handed back in `app` and
  // the caller owns it and the slot. 'acquire': this service takes the slot for
  // the test start and stops the instance again before returning.
  slot: 'held' | 'acquire';
  // Who to show as holding the slot when it has to be waited for.
  holder?: AppSlotHolder;
  // A person's hint ("Tell Friday what changed"), given to the agent.
  hint?: string;
  // What the previous recipe printed when it failed; `rediscover` fills it.
  failure?: string;
  // Aborts the agent and any wait for the slot; the result is 'canceled'.
  signal?: AbortSignal;
  // Run notes: each round, and what the product printed while it started.
  onNote?: (text: string) => void;
  // A failed start's output, for the caller to attach as evidence the way a
  // product start failure is today.
  onEvidence?: (title: string, text: string) => void;
}

export type RecipeResult =
  | {
      status: 'ready';
      settings: VerificationSettings;
      source: 'saved' | 'discovered';
      // Only set for a freshly discovered recipe under slot 'held', and only
      // for the caller that started discovery: a call that joined another's
      // in-flight discovery gets settings and no instance.
      app: RunningApp | null;
    }
  | { status: 'stuck'; reason: string; output: string }
  | { status: 'canceled' };

const inflight = new Map<number, Promise<RecipeResult>>();

function saved(projectId: number): VerificationSettings | null {
  const row = one<{ verification: string | null }>('SELECT verification FROM projects WHERE id = ?', projectId);
  const raw = parseJson<unknown>(row?.verification ?? null, null);
  try {
    return normalizeVerification(raw);
  } catch {
    return null;
  }
}

function save(projectId: number, settings: VerificationSettings): void {
  update('projects', projectId, { verification: JSON.stringify(settings) });
}

async function installedAvds(): Promise<string[]> {
  try {
    return await (await import('../androidDevice.js')).listAvds();
  } catch {
    return [];
  }
}

function runAgent(
  projectId: number,
  worktree: string,
  prompt: string,
  resume: string | null,
  signal?: AbortSignal,
): Promise<ClaudeResult> {
  const choice = runAs('verification_discovery');
  const handle = runClaude({
    cwd: worktree,
    outFile: path.join(RUNS_DIR, `verification-discovery-${projectId}-${Date.now()}.jsonl`),
    prompt,
    resume,
    model: choice.model,
    effort: choice.effort || undefined,
    permissionMode: 'default',
    allowedTools: DISCOVERY_TOOLS,
    maxTurns: DISCOVERY_MAX_TURNS,
    timeoutMs: DISCOVERY_TIMEOUT_MS,
  });
  signal?.addEventListener('abort', handle.cancel, { once: true });
  return handle.promise.finally(() => signal?.removeEventListener('abort', handle.cancel));
}

// The recipe the agent answered, validated; a string is what to tell it was
// wrong with the answer.
function readAnswer(text: string | undefined, avds: string[]): VerificationSettings | string {
  const raw = asRecord(parseMarker(text, ANSWER_MARKER));
  if (!Object.keys(raw).length) return `there was no ${ANSWER_MARKER} line with a JSON object in your reply`;
  let settings: VerificationSettings | null;
  try {
    settings = normalizeVerification(raw);
  } catch (err) {
    return errorMessage(err);
  }
  if (!settings) return 'the answer had no kind; it must be one of web, android, desktop or other';
  if (settings.kind === 'android' && !avds.includes(settings.avd))
    return `the emulator "${settings.avd}" is not installed here${avds.length ? `; the installed ones are ${avds.join(', ')}` : ''}`;
  return settings;
}

async function discover(projectId: number, worktree: string, opts: DiscoveryOpts): Promise<RecipeResult> {
  const avds = await installedAvds();
  const firstPrompt = discoveryPrompt({ avds, hint: opts.hint, failure: opts.failure });
  let sessionId: string | null = null;
  let prompt = firstPrompt;
  let problem = '';
  let output = '';
  let release: (() => void) | null = null;

  try {
    for (let round = 1; round <= MAX_ROUNDS; round++) {
      opts.onNote?.(
        round === 1 ? 'Working out how to start this product' : 'That did not start; trying again with the output',
      );
      const res = await runAgent(projectId, worktree, prompt, sessionId, opts.signal);
      if (opts.signal?.aborted) return { status: 'canceled' };
      sessionId = res.sessionId ?? sessionId;
      output = '';

      const answer = res.ok
        ? readAnswer(res.resultText, avds)
        : `the discovery agent failed: ${truncate(res.error ?? 'unknown failure', 300)}`;

      if (typeof answer === 'string') {
        problem = answer;
      } else {
        const why = str(asRecord(parseMarker(res.resultText, ANSWER_MARKER)).why).trim();
        if (why) opts.onNote?.(`Discovery: ${truncate(why, 300)}`);
        // Nothing to start is a whole answer: saved as it is.
        if (answer.kind === 'other') {
          save(projectId, answer);
          return { status: 'ready', settings: answer, source: 'discovered', app: null };
        }
        if (opts.slot === 'acquire' && !release) {
          const holder = opts.holder ?? { runId: 0, runNumber: 0, stageTitle: 'Working out how to start the product' };
          release = await acquireAppSlot(projectId, holder, opts.signal);
        }
        try {
          const app = await appUnderTest.start(answer, {
            worktree,
            label: opts.label ?? `discovery-${projectId}`,
            onNote: opts.onNote,
            baseBranch: opts.baseBranch,
          });
          save(projectId, answer);
          if (opts.slot === 'held') return { status: 'ready', settings: answer, source: 'discovered', app };
          await app.stop();
          return { status: 'ready', settings: answer, source: 'discovered', app: null };
        } catch (err) {
          output = err instanceof appUnderTest.AppStartError ? err.output : '';
          if (output.trim()) opts.onEvidence?.('Product start output', output);
          problem = `it did not start: ${truncate(errorMessage(err), 400)}`;
        }
      }

      prompt = sessionId ? retryPrompt(problem, output) : `${firstPrompt}\n\n${retryPrompt(problem, output)}`;
    }
    return { status: 'stuck', reason: problem, output: output.trim() || problem };
  } catch (err) {
    if (err instanceof AppSlotAbortedError) return { status: 'canceled' };
    throw err;
  } finally {
    release?.();
  }
}

// One discovery per project at a time; a second caller waits for the first and
// gets its outcome (without the started instance, which only the first can own).
function discoverShared(projectId: number, worktree: string, opts: DiscoveryOpts): Promise<RecipeResult> {
  const running = inflight.get(projectId);
  if (running) {
    return running.then(r => (r.status === 'ready' ? { ...r, source: 'discovered', app: null } : r));
  }
  const p = discover(projectId, worktree, opts).finally(() => inflight.delete(projectId));
  inflight.set(projectId, p);
  return p;
}

// The one entry point: the saved recipe when there is one (no instance is
// started for it - the caller starts it as it always has), else discovery.
export async function ensureRecipe(projectId: number, worktree: string, opts: DiscoveryOpts): Promise<RecipeResult> {
  const existing = saved(projectId);
  if (existing) return { status: 'ready', settings: existing, source: 'saved', app: null };
  return discoverShared(projectId, worktree, opts);
}

// The saved recipe stopped starting: forget it and discover again with what it
// printed (and a person's hint, if any) as input.
export function rediscover(projectId: number, worktree: string, opts: DiscoveryOpts): Promise<RecipeResult> {
  if (!inflight.has(projectId)) update('projects', projectId, { verification: null });
  return discoverShared(projectId, worktree, opts);
}

// A login found or typed during a stage joins the saved recipe. No recipe, or a
// login that does not validate, changes nothing.
export function saveLogin(projectId: number, login: VerificationLogin): void {
  const current = saved(projectId);
  if (!current) return;
  try {
    const next = normalizeVerification({ ...current, login });
    if (next) save(projectId, next);
  } catch {
    /* an unusable login is not saved */
  }
}
