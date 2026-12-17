import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { resetClaudeBin, killTree } from '../claude.js';
import { refreshDoctor } from '../doctor.js';
import * as ghcli from '../ghcli.js';
import { errorMessage, HttpError, nowIso } from '../../util.js';
import { commandFor, stepInfo } from './steps.js';
import type { SetupJob, SetupJobPrompt, SetupJobStatus, SetupStepId } from '@friday/shared';

// Runs one setup step (an install, or a CLI sign-in) as a child process, one at
// a time, entirely in memory - see docs/health-setup-plan.md, "The setup
// service". A job that was running when the server restarted is simply gone;
// the doctor reports whatever state the machine is actually in.

interface JobInternal {
  id: string;
  step: SetupStepId;
  status: SetupJobStatus;
  lines: string[];
  prompt: SetupJobPrompt | null;
  started_at: string;
  ended_at: string | null;
  exit_code: number | null;
  child: ReturnType<typeof spawn> | null;
  partial: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
}

const jobs = new Map<string, JobInternal>();
let activeJobId: string | null = null;

const MAX_LINES = 200;
const JOB_TTL_MS = 60 * 60 * 1000;
const MAX_JOBS = 20;
const FLUSH_QUIET_MS = 300;

const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;

function stripAnsi(s: string): string {
  return s.replace(ANSI_RE, '');
}

function toPublicJob(job: JobInternal): SetupJob {
  return {
    id: job.id,
    step: job.step,
    status: job.status,
    lines: [...job.lines],
    prompt: job.prompt ? { ...job.prompt } : null,
    started_at: job.started_at,
    ended_at: job.ended_at,
    exit_code: job.exit_code,
  };
}

function addLine(job: JobInternal, line: string): void {
  // gh opens with a blank line; a panel that starts with one reads as broken.
  if (!job.lines.length && !line.trim()) return;
  job.lines.push(line);
  if (job.lines.length > MAX_LINES) job.lines.shift();
  parsePrompt(job, line);
}

// gh's device flow: "! First copy your one-time code: A404-D78E" then
// "Open this URL to continue in your web browser: https://github.com/login/device".
// Claude's: "If the browser didn't open, visit: https://..." then, with no
// trailing newline, "Paste code here if prompted > " while it waits on stdin.
function parsePrompt(job: JobInternal, line: string): void {
  if (job.step === 'sign-in-github') {
    const codeMatch = /one-time code:\s*([A-Z0-9-]+)/i.exec(line);
    const urlMatch = /url|browser/i.test(line) ? /https:\/\/\S+/.exec(line) : null;
    if (!codeMatch && !urlMatch) return;
    const prev = job.prompt ?? { url: '', code: '', wants_input: false };
    job.prompt = {
      url: urlMatch ? urlMatch[0] : prev.url,
      code: codeMatch ? codeMatch[1] : prev.code,
      wants_input: false,
    };
  } else if (job.step === 'sign-in-claude') {
    const urlMatch = /visit:\s*(https?:\/\/\S+)/i.exec(line);
    const wantsInput = /paste code here/i.test(line);
    if (!urlMatch && !wantsInput) return;
    const prev = job.prompt ?? { url: '', code: '', wants_input: false };
    job.prompt = {
      url: urlMatch ? urlMatch[1] : prev.url,
      code: prev.code,
      wants_input: prev.wants_input || wantsInput,
    };
  }
}

function flushPartial(job: JobInternal): void {
  if (job.flushTimer) {
    clearTimeout(job.flushTimer);
    job.flushTimer = null;
  }
  if (job.partial) {
    addLine(job, job.partial);
    job.partial = '';
  }
}

function handleChunk(job: JobInternal, chunk: string): void {
  job.partial += stripAnsi(chunk);
  const parts = job.partial.split(/\r?\n/);
  job.partial = parts.pop() ?? '';
  for (const line of parts) addLine(job, line);

  // A prompt with no trailing newline (Claude's "Paste code here if prompted > ")
  // is still a complete line the moment it ends with the prompt's own trailing
  // space; anything else with no newline yet gets a short grace period in case
  // more of the same line is still arriving, then is flushed as-is.
  if (job.partial.endsWith('> ')) {
    addLine(job, job.partial);
    job.partial = '';
  }
  if (job.flushTimer) clearTimeout(job.flushTimer);
  job.flushTimer = job.partial ? setTimeout(() => flushPartial(job), FLUSH_QUIET_MS) : null;
}

function pruneJobs(): void {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (job.status !== 'running' && job.ended_at && now - Date.parse(job.ended_at) > JOB_TTL_MS) jobs.delete(id);
  }
  if (jobs.size <= MAX_JOBS) return;
  const finished = [...jobs.values()]
    .filter(j => j.status !== 'running')
    .sort((a, b) => Date.parse(a.ended_at ?? a.started_at) - Date.parse(b.ended_at ?? b.started_at));
  while (jobs.size > MAX_JOBS && finished.length) jobs.delete(finished.shift()!.id);
}

function completeJob(job: JobInternal, code: number | null): void {
  if (job.status !== 'running') return;
  flushPartial(job);
  job.status = code === 0 ? 'done' : 'failed';
  job.exit_code = code;
  job.ended_at = nowIso();
  if (activeJobId === job.id) activeJobId = null;
  resetClaudeBin();
  refreshDoctor();
  if (job.step === 'sign-in-github') void ghcli.refreshAccounts().catch(() => {});
}

export function startStep(step: SetupStepId): SetupJob {
  pruneJobs();
  if (activeJobId) {
    const running = jobs.get(activeJobId);
    if (running?.status === 'running') throw new HttpError(409, 'another step is still running');
  }
  const command = commandFor(step);
  if (!command) {
    const info = stepInfo(step);
    throw new HttpError(400, info.reason || `${step} is not available on this machine`);
  }

  const job: JobInternal = {
    id: crypto.randomUUID(),
    step,
    status: 'running',
    lines: [],
    prompt: null,
    started_at: nowIso(),
    ended_at: null,
    exit_code: null,
    child: null,
    partial: '',
    flushTimer: null,
  };
  jobs.set(job.id, job);
  activeJobId = job.id;

  const child = spawn(command.cmd, command.args, {
    cwd: command.cwd,
    shell: command.shell,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  job.child = child;
  child.stdout?.on('data', (chunk: Buffer) => handleChunk(job, chunk.toString('utf8')));
  child.stderr?.on('data', (chunk: Buffer) => handleChunk(job, chunk.toString('utf8')));
  child.stdin?.on('error', () => {});
  child.on('error', err => {
    addLine(job, errorMessage(err));
    completeJob(job, 1);
  });
  child.on('exit', code => {
    completeJob(job, code);
  });

  return toPublicJob(job);
}

export function getJob(id: string): SetupJob | null {
  const job = jobs.get(id);
  return job ? toPublicJob(job) : null;
}

export function activeJob(): SetupJob | null {
  if (!activeJobId) return null;
  const job = jobs.get(activeJobId);
  return job && job.status === 'running' ? toPublicJob(job) : null;
}

export function listJobs(): SetupJob[] {
  return [...jobs.values()].map(toPublicJob);
}

export function sendInput(id: string, text: string): void {
  const job = jobs.get(id);
  if (!job || job.status !== 'running' || !job.child?.stdin) {
    throw new HttpError(400, 'this step is not waiting for input');
  }
  job.child.stdin.write(`${text}\n`);
}

export function cancelJob(id: string): SetupJob {
  const job = jobs.get(id);
  if (!job) throw new HttpError(404, 'job not found');
  if (job.status === 'running') {
    if (process.platform === 'win32') killTree(job.child?.pid ?? null);
    else job.child?.kill('SIGTERM');
  }
  return toPublicJob(job);
}

/** Test-only: drops every in-memory job so each test starts from a clean slate. */
export function _resetForTests(): void {
  jobs.clear();
  activeJobId = null;
}
