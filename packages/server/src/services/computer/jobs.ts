import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AssistantJob, JobStatus, ToolConfirmation } from '@friday/shared';
import { insert, many, one, update } from '../../db.js';
import type { AssistantJobRow, ToolConfirmationRow } from '../../db/rows.js';
import { HttpError, errorMessage, nowIso, truncate } from '../../util.js';
import { killTree } from '../claude.js';
import * as assistantMemory from '../assistantMemory.js';
import { emitJobEvent, jobsDir } from './events.js';
import { redactedInput } from './jobsConfirm.js';
import { creditSkills, noteMemories, noteSkills, userOf } from './jobsLearn.js';
import { MARKER, MAX_SUMMARY, parseJobResult } from './jobsResult.js';
import { getJob, jobPublic, toConfirmation } from './jobsView.js';
import { operatorPrompt } from './operatorPrompt.js';
import { clear as clearHalt, halted, setHaltHook, stopHosts } from './stop.js';

// The operator job's lifecycle. The agent process sits behind a JobDriver so the
// lifecycle (status, confirmations, stop, recovery) has no CLI in it; the real
// Claude Code driver plugs in through setDriver.

export interface DriverResult {
  ok: boolean;
  resultText?: string;
  sessionId?: string | null;
  costUsd?: number;
  error?: string | null;
}

export interface JobHandle {
  pid: number | null;
  promise: Promise<DriverResult>;
  cancel: () => void;
}

type OnEvent = (event: Record<string, unknown>) => void;

export interface JobDriver {
  start(job: AssistantJobRow, prompt: string, onEvent: OnEvent): JobHandle;
  resume(job: AssistantJobRow, message: string, onEvent: OnEvent): JobHandle;
}

const noDriver: JobDriver = {
  start() {
    throw new HttpError(503, 'no operator is available on this machine');
  },
  resume() {
    throw new HttpError(503, 'no operator is available on this machine');
  },
};

let driver: JobDriver = noDriver;

export function setDriver(next: JobDriver | null): void {
  driver = next ?? noDriver;
}

export { getJob, jobDetail, jobPublic, listJobs } from './jobsView.js';
export { consumeConfirmation, takeConfirmation } from './jobsConfirm.js';
export { MARKER, parseJobResult };

const TERMINAL: readonly string[] = ['done', 'failed', 'needs_person', 'stopped'];
const MAX_GOAL = 4000;

const handles = new Map<number, JobHandle>();
// Jobs whose current process has not yet ended its turn. A person's answer that
// arrives while one is still finishing waits in `pendingResume` and goes out the
// moment the segment ends, when the session id is certain to be stored.
const live = new Set<number>();
const pendingResume = new Map<number, string>();

function forget(jobId: number): void {
  live.delete(jobId);
  pendingResume.delete(jobId);
}

export function _handles(): Map<number, JobHandle> {
  return handles;
}

export interface StartJobOpts {
  sessionId?: number | null;
  projectId?: number | null;
  model?: string;
}

function mustJob(id: number): AssistantJobRow {
  const row = getJob(id);
  if (!row) throw new HttpError(404, 'job not found');
  return row;
}

export function activeJob(userId: number): AssistantJobRow | null {
  return one<AssistantJobRow>(
    "SELECT * FROM assistant_jobs WHERE user_id = ? AND status IN ('running','waiting') ORDER BY id DESC LIMIT 1",
    userId,
  );
}

// The MCP config holds the job token; it goes when the job ends.
function removeMcpConfig(jobId: number): void {
  try {
    fs.rmSync(path.join(jobsDir(), `mcp-${jobId}.json`), { force: true });
  } catch {
    // a leftover file is harmless once the token no longer authenticates
  }
}

function setStatus(row: AssistantJobRow, status: JobStatus, extra: Partial<AssistantJobRow> = {}): void {
  if (TERMINAL.includes(status)) removeMcpConfig(row.id);
  update('assistant_jobs', row.id, { status, updated_at: nowIso(), ...extra });
  emitJobEvent(row, { type: 'status', status });
}

// Keeps the handle, stores its pid, and wires its settling. A handle that is no
// longer the job's current one (a process from before a resume) is ignored. When
// the current handle settles while the job waits for a person, that is the normal
// end of a segment: the session id and cost are kept and the pid cleared, and the
// job stays waiting unless the process crashed or reported a result.
function track(row: AssistantJobRow, handle: JobHandle): void {
  handles.set(row.id, handle);
  live.add(row.id);
  update('assistant_jobs', row.id, { pid: handle.pid });
  const settle = (result: DriverResult) => {
    if (handles.get(row.id) !== handle) return;
    live.delete(row.id);
    const cur = getJob(row.id);
    if (!cur) return;
    if (cur.status === 'running' && cur.attempt === 1 && !halted() && driver !== noDriver) {
      const parsed = parseJobResult(result.resultText);
      if (parsed?.status === 'failed') {
        retry(cur, parsed.summary, result.costUsd ?? 0);
        return;
      }
    }
    if (cur.status !== 'waiting' || !result.ok || parseJobResult(result.resultText)) {
      finishJob(row.id, result);
      return;
    }
    const patch: Partial<AssistantJobRow> = {
      pid: null,
      cost_usd: cur.cost_usd + (result.costUsd ?? 0),
      updated_at: nowIso(),
    };
    if (result.sessionId) patch.claude_session_id = result.sessionId;
    update('assistant_jobs', row.id, patch);
    emitJobEvent(cur, { type: 'segment', reason: 'awaiting confirmation' });
    const message = pendingResume.get(row.id);
    if (message !== undefined) {
      pendingResume.delete(row.id);
      try {
        resumeNow(row.id, message);
      } catch {
        // launch has already failed the job and told its owner
      }
    }
  };
  handle.promise.then(settle).catch(err => settle({ ok: false, error: errorMessage(err) }));
}

// A first attempt that reported failure gets one more try on the deep model,
// from a fresh session, with the first attempt's summary in hand.
function retry(row: AssistantJobRow, summary: string, costUsd: number): void {
  update('assistant_jobs', row.id, {
    attempt: 2,
    model: '',
    claude_session_id: null,
    cost_usd: row.cost_usd + costUsd,
    updated_at: nowIso(),
  });
  const next = mustJob(row.id);
  emitJobEvent(next, { type: 'retry', attempt: 2, prior: summary });
  launch(next, onEvent => driver.start(next, operatorPrompt(next, userOf(next), { priorAttempt: summary }), onEvent));
}

function launch(row: AssistantJobRow, begin: (onEvent: OnEvent) => JobHandle): void {
  try {
    track(
      row,
      begin(ev => {
        emitJobEvent(row, ev);
        // The session id is known from the first event, long before the process ends.
        if (ev.type === 'init' && typeof ev.session_id === 'string' && ev.session_id) {
          if (getJob(row.id)?.claude_session_id !== ev.session_id)
            update('assistant_jobs', row.id, { claude_session_id: ev.session_id });
        }
      }),
    );
  } catch (err) {
    const summary = truncate(errorMessage(err), MAX_SUMMARY);
    handles.delete(row.id);
    forget(row.id);
    emitJobEvent(row, { type: 'summary', summary });
    setStatus(row, 'failed', { summary, pid: null, finished_at: nowIso() });
    throw err;
  }
}

export function startJob(user: { id: number; name: string }, goal: string, opts: StartJobOpts = {}): AssistantJob {
  const role = one<{ role: string }>('SELECT role FROM users WHERE id = ?', user.id)?.role;
  if (role !== 'owner' && role !== 'admin') {
    throw new HttpError(403, 'only an owner or admin can operate this machine');
  }
  // A person starting a job is the deliberate act that lifts an earlier stop.
  if (halted()) clearHalt();
  if (activeJob(user.id)) throw new HttpError(409, 'a job is already running');
  const text = truncate(goal.trim(), MAX_GOAL);
  if (!text) throw new HttpError(400, 'goal is required');
  const now = nowIso();
  const id = insert('assistant_jobs', {
    user_id: user.id,
    session_id: opts.sessionId ?? null,
    project_id: opts.projectId ?? null,
    goal: text,
    status: 'running',
    token: crypto.randomBytes(24).toString('hex'),
    model: opts.model ?? '',
    attempt: 1,
    created_at: now,
    updated_at: now,
  });
  const row = mustJob(id);
  noteMemories(row, user);
  noteSkills(row, user);
  emitJobEvent(row, { type: 'status', status: 'running', goal: text });
  launch(row, onEvent => driver.start(row, operatorPrompt(row, user), onEvent));
  return jobPublic(mustJob(id));
}

// The running or waiting job a tool call's token belongs to; the token dies with the job.
export function jobByToken(token: string | undefined | null): AssistantJobRow | null {
  if (!token) return null;
  return one<AssistantJobRow>(
    "SELECT * FROM assistant_jobs WHERE token = ? AND status IN ('running','waiting')",
    token,
  );
}

export function finishJob(jobId: number, result: DriverResult): AssistantJob {
  const row = mustJob(jobId);
  if (TERMINAL.includes(row.status)) return jobPublic(row);
  const parsed = parseJobResult(result.resultText);
  const status: JobStatus = parsed ? parsed.status : 'failed';
  const summary = parsed ? parsed.summary : truncate(result.error ?? result.resultText ?? 'no result', MAX_SUMMARY);
  const patch: Partial<AssistantJobRow> = {
    result: parsed ? JSON.stringify(parsed) : '{}',
    summary,
    cost_usd: row.cost_usd + (result.costUsd ?? 0),
    finished_at: nowIso(),
    pid: null,
  };
  if (result.sessionId) patch.claude_session_id = result.sessionId;
  handles.delete(jobId);
  forget(jobId);
  emitJobEvent(row, { type: 'summary', summary });
  setStatus(row, status, patch);
  creditSkills(mustJob(jobId), status);
  if (parsed && status !== 'failed') {
    void assistantMemory.form(userOf(row), {
      source: 'job',
      sourceId: row.id,
      transcript: [row.goal, parsed.summary, ...parsed.learned].join('\n'),
    });
  }
  return jobPublic(mustJob(jobId));
}

export function requestConfirmation(
  jobId: number,
  tool: string,
  input: Record<string, unknown>,
  summary: string,
): ToolConfirmation {
  const row = mustJob(jobId);
  if (row.status !== 'running') throw new HttpError(409, 'job is not running');
  const id = insert('tool_confirmations', {
    job_id: jobId,
    tool,
    input: redactedInput(input),
    summary,
    verdict: 'pending',
    created_at: nowIso(),
  });
  emitJobEvent(row, { type: 'confirmation', confirmation_id: id, tool, summary });
  setStatus(row, 'waiting');
  return toConfirmation(one<ToolConfirmationRow>('SELECT * FROM tool_confirmations WHERE id = ?', id)!);
}

function decide(
  jobId: number,
  confirmationId: number,
  user: { id: number },
  verdict: 'allowed' | 'denied',
): AssistantJob {
  const row = mustJob(jobId);
  if (row.user_id !== user.id) throw new HttpError(403, 'not your job');
  const conf = one<ToolConfirmationRow>(
    'SELECT * FROM tool_confirmations WHERE id = ? AND job_id = ?',
    confirmationId,
    jobId,
  );
  if (!conf) throw new HttpError(404, 'confirmation not found');
  if (conf.verdict !== 'pending') throw new HttpError(409, 'already decided');
  if (row.status !== 'waiting') throw new HttpError(409, 'job is not waiting');
  update('tool_confirmations', conf.id, { verdict, decided_by: user.id, decided_at: nowIso() });
  const message =
    verdict === 'allowed'
      ? `Confirmed: go ahead with ${conf.summary}.`
      : `Denied: do not ${conf.summary}. Choose another way, or finish and say what is left.`;
  return resumeWith(jobId, message);
}

function resumeNow(jobId: number, message: string): void {
  setStatus(mustJob(jobId), 'running');
  const fresh = mustJob(jobId);
  noteMemories(fresh);
  noteSkills(fresh);
  launch(fresh, onEvent => driver.resume(fresh, message, onEvent));
}

// Resume now, or - when the process is still finishing the turn that parked it -
// hold the message until that segment ends. The job stays waiting meanwhile.
function resumeWith(jobId: number, message: string): AssistantJob {
  if (live.has(jobId)) {
    const earlier = pendingResume.get(jobId);
    pendingResume.set(jobId, earlier ? `${earlier}\n${message}` : message);
  } else {
    resumeNow(jobId, message);
  }
  return jobPublic(mustJob(jobId));
}

export function confirm(jobId: number, confirmationId: number, user: { id: number }): AssistantJob {
  return decide(jobId, confirmationId, user, 'allowed');
}

export function deny(jobId: number, confirmationId: number, user: { id: number }): AssistantJob {
  return decide(jobId, confirmationId, user, 'denied');
}

// A typed hint to a parked job: it resumes with what the person said. Pending
// confirmations stay as they are.
export function say(jobId: number, user: { id: number; name: string }, text: string): AssistantJob {
  const row = mustJob(jobId);
  if (row.user_id !== user.id) throw new HttpError(403, 'not your job');
  if (row.status !== 'waiting') throw new HttpError(409, 'job is not waiting');
  return resumeWith(jobId, `${user.name} says: ${text}`);
}

export function stopJob(jobId: number): AssistantJob {
  const row = mustJob(jobId);
  if (TERMINAL.includes(row.status)) return jobPublic(row);
  const handle = handles.get(jobId);
  handles.delete(jobId);
  forget(jobId);
  try {
    handle?.cancel();
  } catch {
    // a cancel that throws must not keep the job from being marked stopped
  }
  if (row.pid) {
    try {
      killTree(row.pid);
    } catch {
      // the process may already be gone
    }
  }
  stopHosts();
  setStatus(row, 'stopped', { finished_at: nowIso() });
  creditSkills(mustJob(jobId), 'stopped');
  return jobPublic(mustJob(jobId));
}

export function recoverJobs(): number {
  const rows = many<AssistantJobRow>("SELECT * FROM assistant_jobs WHERE status IN ('running','waiting')");
  for (const row of rows) {
    const summary = 'Friday restarted while this was running';
    emitJobEvent(row, { type: 'summary', summary });
    setStatus(row, 'failed', { summary, pid: null, finished_at: nowIso() });
  }
  return rows.length;
}

// halt() has already marked the jobs stopped and killed their pids; this cancels
// their handles and tells the owners' open tabs.
setHaltHook(jobIds => {
  for (const id of jobIds) {
    const handle = handles.get(id);
    handles.delete(id);
    forget(id);
    removeMcpConfig(id);
    try {
      handle?.cancel();
    } catch {
      // see stopJob
    }
    const row = getJob(id);
    if (row) emitJobEvent(row, { type: 'status', status: 'stopped', reason: halted() });
  }
});
