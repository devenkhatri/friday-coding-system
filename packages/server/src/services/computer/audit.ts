import fs from 'node:fs';
import path from 'node:path';
import type { ToolDecision, ToolExecution, ToolRisk } from '@friday/shared';
import { insert, many, one, parseJson, update } from '../../db.js';
import type { ToolExecutionRow } from '../../db/rows.js';
import { DATA_DIR } from '../../env.js';
import { nowIso, redactSecrets, truncate } from '../../util.js';
import type { Decision } from './policy.js';
import { effectiveRisk, type AnyTool, type ToolImage } from './registry.js';

// Every tool call becomes one row, written before the call runs and closed after.

const MAX_INPUT_STRING = 2000;

// Shallow cap on long string values so the stored input stays valid JSON.
function capStrings(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    out[k] = typeof v === 'string' && v.length > MAX_INPUT_STRING ? v.slice(0, MAX_INPUT_STRING) + '…[truncated]' : v;
  }
  return out;
}

export function begin(
  jobId: number,
  tool: AnyTool,
  input: Record<string, unknown>,
  decision: Decision,
  confirmationId: number | null = null,
): number {
  return insert('tool_executions', {
    job_id: jobId,
    tool: tool.name,
    risk: effectiveRisk(tool, input),
    decision: decision.kind,
    reason: decision.kind === 'refused' ? decision.reason : decision.kind === 'confirm' ? decision.summary : '',
    input: redactSecrets(JSON.stringify(capStrings(input))),
    output: '',
    ok: null,
    confirmation_id: confirmationId,
    created_at: nowIso(),
  });
}

// The row written when a call parked on a confirmation, still open: the confirmed
// run closes this one rather than starting a second row for the same step.
export function findPendingConfirm(jobId: number, confirmationId: number): number | null {
  const row = one<{ id: number }>(
    "SELECT id FROM tool_executions WHERE job_id = ? AND confirmation_id = ? AND decision = 'confirm' AND finished_at IS NULL ORDER BY id DESC",
    jobId,
    confirmationId,
  );
  return row?.id ?? null;
}

// The person said yes: the parked row becomes an allowed one that is about to run.
export function markAllowed(id: number): void {
  update('tool_executions', id, { decision: 'allow' });
}

export function end(
  id: number,
  outcome: { ok: boolean; output: string; imagePath?: string | null; durationMs: number },
): void {
  update('tool_executions', id, {
    output: truncate(redactSecrets(outcome.output), 4000),
    ok: outcome.ok ? 1 : 0,
    image_path: outcome.imagePath ?? null,
    duration_ms: outcome.durationMs,
    finished_at: nowIso(),
  });
}

export function saveImage(jobId: number, executionId: number, image: ToolImage): string {
  const dir = path.join(DATA_DIR, 'assistant', 'jobs', String(jobId));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `exec-${executionId}.${image.mediaType === 'image/png' ? 'png' : 'jpg'}`);
  fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
  return file;
}

export function toExecution(row: ToolExecutionRow): ToolExecution {
  return {
    id: row.id,
    job_id: row.job_id,
    tool: row.tool,
    risk: row.risk as ToolRisk,
    decision: row.decision as ToolDecision,
    reason: row.reason,
    input: parseJson<Record<string, unknown>>(row.input, {}),
    output: row.output,
    image_path: row.image_path,
    ok: row.ok === null ? null : row.ok === 1,
    duration_ms: row.duration_ms,
    confirmation_id: row.confirmation_id,
    created_at: row.created_at,
    finished_at: row.finished_at,
  };
}

export function listExecutions(jobId: number): ToolExecution[] {
  return many<ToolExecutionRow>('SELECT * FROM tool_executions WHERE job_id = ? ORDER BY id', jobId).map(toExecution);
}
