import type { TurnUser, ExecutedAction, Context, KnownAction, QueryAction } from './assistant.js';
import * as jobs from './computer/jobs.js';
import { listExecutions } from './computer/audit.js';
import { canOperate } from './computer/host.js';
import { HttpError, truncate } from '../util.js';

// The talk brain's side of the operator: handing it a goal, answering its
// confirmations, stopping it, and telling the brain what it is doing. The
// action shapes live in assistant.ts beside every other action.

export type JobAction = Extract<KnownAction, { type: 'operate' | 'confirm_action' | 'deny_action' | 'stop_job' }>;

const who = (user: Pick<TurnUser, 'id' | 'name'>) => ({ id: user.id, name: user.name });

// The job a spoken yes or no is about: the user's running-or-waiting one, and only when it waits.
function waitingJob(userId: number) {
  const job = jobs.activeJob(userId);
  if (!job || job.status !== 'waiting') throw new HttpError(404, 'no job is waiting');
  return job;
}

function pendingConfirmation(jobId: number) {
  const detail = jobs.jobDetail(jobId);
  return detail?.confirmations.filter(c => c.verdict === 'pending').at(-1) ?? null;
}

function ownJob(userId: number, id: unknown) {
  const row = jobs.getJob(Number(id));
  if (!row) throw new HttpError(404, 'job not found');
  if (row.user_id !== userId) throw new HttpError(403, 'not your job');
  return row;
}

export function executeJobAction(
  user: TurnUser,
  action: JobAction,
  ctx: Context,
  sessionId: number | null,
): ExecutedAction {
  switch (action.type) {
    case 'operate': {
      const goal = typeof action.goal === 'string' ? action.goal.trim() : '';
      if (!goal) throw new HttpError(400, 'what is the goal?');
      const job = jobs.startJob(who(user), goal, { sessionId, projectId: ctx.project_id ?? null });
      return { type: action.type, ok: true, label: `Working on it: ${truncate(goal, 60)}`, job_id: job.id };
    }
    case 'confirm_action':
    case 'deny_action': {
      const job = waitingJob(user.id);
      const id = Number(action.confirmation_id);
      const conf = jobs.jobDetail(job.id)?.confirmations.find(c => c.id === id);
      const allow = action.type === 'confirm_action';
      if (allow) jobs.confirm(job.id, id, user);
      else jobs.deny(job.id, id, user);
      return {
        type: action.type,
        ok: true,
        label: `${allow ? 'Allowed' : 'Denied'}: ${truncate(conf?.summary ?? `confirmation ${id}`, 80)}`,
        job_id: job.id,
      };
    }
    case 'stop_job': {
      const job =
        action.job_id === undefined || action.job_id === null
          ? jobs.activeJob(user.id)
          : ownJob(user.id, action.job_id);
      if (!job) throw new HttpError(404, 'no job is running');
      jobs.stopJob(job.id);
      return { type: action.type, ok: true, label: 'Stopped the job.', job_id: job.id };
    }
  }
}

export function jobsSnapshot(user: Pick<TurnUser, 'id' | 'name'> & { role?: string }): string {
  if (!canOperate())
    return 'Jobs: this machine cannot be operated from here (no operator host); do not offer to operate.';
  if (user.role === 'member')
    return 'Jobs: this machine can only be operated by an owner or admin, and this person is neither; do not offer to operate.';
  const active = jobs.activeJob(user.id);
  if (active?.status === 'waiting') {
    const c = pendingConfirmation(active.id);
    return `Jobs: job #${active.id} is waiting for ${user.name}'s answer. Confirmation #${c?.id ?? '?'}: ${c?.summary ?? '(unknown)'}. A plain yes means confirm_action, a no means deny_action.`;
  }
  if (active) {
    const last = listExecutions(active.id).at(-1);
    const step = last ? `${last.tool}${last.output ? `: ${truncate(last.output, 120)}` : ''}` : 'starting';
    return `Jobs: job #${active.id} is running: "${truncate(active.goal, 200)}". Last step: ${step}.`;
  }
  const [prev] = jobs.listJobs(user.id, 1);
  return prev
    ? `Jobs: last job #${prev.id} ${prev.status}: ${prev.summary || '(no summary yet)'}`
    : 'Jobs: none running.';
}

const jobLine = (j: { id: number; status: string; goal: string; summary: string }) =>
  `#${j.id} [${j.status}] ${j.goal} - ${j.summary || '(no summary yet)'}`;

export function jobsQuery(user: Pick<TurnUser, 'id'>, a: QueryAction): string {
  if (a.what === 'jobs') {
    const list = jobs.listJobs(user.id, 10);
    return list.length ? list.map(jobLine).join('\n') : 'No jobs yet.';
  }
  const row = ownJob(user.id, a.job_id);
  const detail = jobs.jobDetail(row.id)!;
  const lines = [jobLine(detail.job)];
  for (const e of detail.executions)
    lines.push(`${e.created_at} ${e.tool} ${e.decision}${e.ok === false ? ' failed' : ''}: ${truncate(e.output, 160)}`);
  const pending = detail.confirmations.filter(c => c.verdict === 'pending').at(-1);
  if (pending) lines.push(`Waiting for an answer - confirmation #${pending.id}: ${pending.summary}`);
  return lines.join('\n');
}
