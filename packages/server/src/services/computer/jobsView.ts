import type { AssistantJob, AssistantJobDetail, JobResult, JobStatus, ToolConfirmation } from '@friday/shared';
import { many, one, parseJson } from '../../db.js';
import type { AssistantJobRow, ToolConfirmationRow } from '../../db/rows.js';
import { listExecutions } from './audit.js';

// Reading an operator job: the row, its public shape and its full detail.

export function getJob(id: number): AssistantJobRow | null {
  return one<AssistantJobRow>('SELECT * FROM assistant_jobs WHERE id = ?', id);
}

export function jobPublic(row: AssistantJobRow): AssistantJob {
  return {
    id: row.id,
    user_id: row.user_id,
    session_id: row.session_id,
    project_id: row.project_id,
    goal: row.goal,
    status: row.status as JobStatus,
    model: row.model,
    attempt: row.attempt,
    summary: row.summary,
    cost_usd: row.cost_usd,
    created_at: row.created_at,
    updated_at: row.updated_at,
    finished_at: row.finished_at,
  };
}

export function toConfirmation(row: ToolConfirmationRow): ToolConfirmation {
  return {
    id: row.id,
    job_id: row.job_id,
    tool: row.tool,
    input: parseJson<Record<string, unknown>>(row.input, {}),
    summary: row.summary,
    verdict: row.verdict as ToolConfirmation['verdict'],
    decided_by: row.decided_by,
    created_at: row.created_at,
    decided_at: row.decided_at,
  };
}

export function jobDetail(id: number): AssistantJobDetail | null {
  const row = getJob(id);
  if (!row) return null;
  const confirmations = many<ToolConfirmationRow>(
    'SELECT * FROM tool_confirmations WHERE job_id = ? ORDER BY id',
    id,
  ).map(toConfirmation);
  return {
    job: jobPublic(row),
    executions: listExecutions(id),
    confirmations,
    // The stored result is the already-validated marker body; '{}' means none.
    result: row.result === '{}' ? null : parseJson<JobResult | null>(row.result, null),
  };
}

export function listJobs(userId: number, limit = 20): AssistantJob[] {
  return many<AssistantJobRow>(
    'SELECT * FROM assistant_jobs WHERE user_id = ? ORDER BY id DESC LIMIT ?',
    userId,
    limit,
  ).map(jobPublic);
}
