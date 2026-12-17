import { many, parseJson, update } from '../../db.js';
import type { ToolConfirmationRow } from '../../db/rows.js';
import { redactSecrets } from '../../util.js';

// Matching a tool call to a confirmation the person already allowed.

function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    return `{${Object.keys(o)
      .sort()
      .map(k => `${JSON.stringify(k)}:${stableJson(o[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v) ?? 'null';
}

// Confirmations store their input redacted, so the comparison redacts the same way.
export function redactedInput(input: Record<string, unknown>): string {
  return redactSecrets(JSON.stringify(input));
}

export function consumeConfirmation(jobId: number, tool: string, input: Record<string, unknown>): boolean {
  return takeConfirmation(jobId, tool, input) !== null;
}

// Like consumeConfirmation, but says which confirmation was used, so the call can
// close the audit row that was written when the confirmation was asked for.
export function takeConfirmation(jobId: number, tool: string, input: Record<string, unknown>): number | null {
  const want = stableJson(parseJson<unknown>(redactedInput(input), {}));
  const rows = many<ToolConfirmationRow>(
    "SELECT * FROM tool_confirmations WHERE job_id = ? AND tool = ? AND verdict = 'allowed' ORDER BY id",
    jobId,
    tool,
  );
  const hit = rows.find(r => stableJson(parseJson<unknown>(r.input, {})) === want);
  if (!hit) return null;
  update('tool_confirmations', hit.id, { verdict: 'used' });
  return hit.id;
}
