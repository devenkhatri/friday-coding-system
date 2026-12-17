import type { JobStatus } from '@friday/shared';
import { one } from '../../db.js';
import type { AssistantJobRow } from '../../db/rows.js';
import { errorMessage, truncate } from '../../util.js';
import * as audit from './audit.js';
import { emitJobEvent } from './events.js';
import { currentHost } from './host.js';
import { getJob, requestConfirmation, takeConfirmation } from './jobs.js';
import { decide, summarize, type Decision } from './policy.js';
import { effectiveRisk, getByAnyName, listings, type JobContext } from './registry.js';
import { halted } from './stop.js';

// One operator tool call, end to end: look the tool up, validate, let the policy
// decide, audit, run. The MCP shim posts here with the job token.

export type McpContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
export interface CallOutcome {
  content: McpContent[];
  isError: boolean;
}

export function toolListing(): {
  tools: { name: string; description: string; inputSchema: Record<string, unknown> }[];
} {
  return {
    tools: listings().map(t => ({
      name: t.mcp_name,
      description: `[${t.risk}] ${t.description}`,
      inputSchema: t.inputSchema,
    })),
  };
}

const answer = (t: string, isError: boolean): CallOutcome => ({ content: [{ type: 'text', text: t }], isError });

export async function callTool(
  job: AssistantJobRow,
  name: string,
  args: Record<string, unknown>,
): Promise<CallOutcome> {
  const tool = getByAnyName(name);
  if (!tool) return answer(`unknown tool ${name}`, true);
  const parsed = tool.input.safeParse(args);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue.path.length ? `${issue.path.join('.')}: ` : '';
    return answer(`invalid input for ${tool.name}: ${where}${issue.message}`, true);
  }
  const input = parsed.data;
  const ctx: JobContext & { status: JobStatus } = {
    jobId: job.id,
    userId: job.user_id,
    projectId: job.project_id,
    host: currentHost(),
    status: (getJob(job.id) ?? job).status as JobStatus,
  };
  const confirmationId = takeConfirmation(job.id, tool.name, input);
  const confirmed = confirmationId !== null && !halted();
  const risk = effectiveRisk(tool, input);
  const refuse = (reason: string): CallOutcome => {
    const id = audit.begin(job.id, tool, input, { kind: 'refused', reason });
    audit.end(id, { ok: false, output: reason, durationMs: 0 });
    emitJobEvent(job, {
      type: 'tool_call',
      execution_id: id,
      tool: tool.name,
      risk,
      decision: 'refused',
      detail: reason,
    });
    return answer(`refused: ${reason}`, true);
  };
  const decision: Decision = confirmed ? { kind: 'allow' } : await decide(tool, input, ctx);

  if (decision.kind === 'refused') return refuse(decision.reason);

  if (decision.kind === 'confirm') {
    const c = requestConfirmation(job.id, tool.name, input, decision.summary);
    const executionId = audit.begin(job.id, tool, input, decision, c.id);
    emitJobEvent(job, {
      type: 'tool_call',
      execution_id: executionId,
      tool: tool.name,
      risk,
      decision: 'confirm',
      detail: decision.summary,
      confirmation_id: c.id,
    });
    const who = one<{ name: string }>('SELECT name FROM users WHERE id = ?', job.user_id)?.name ?? 'the person';
    return answer(
      `needs_confirmation: ${decision.summary}. Friday is asking ${who} now. Say in one sentence what you were about to do and why, then end your turn with no FRIDAY_JOB_RESULT line.`,
      false,
    );
  }

  // The decision may have awaited (a tree read for the target): a stop or a job that ended in
  // that gap must not still run the tool. Nothing after this point awaits before `run`.
  const stoppedReason = halted();
  const liveStatus = getJob(job.id)?.status;
  if (stoppedReason) return refuse(`stopped: ${stoppedReason}`);
  if (liveStatus !== 'running') return refuse(`job is ${liveStatus ?? 'gone'}`);

  // A confirmed call runs against the row that was opened when it asked, so the
  // step updates in place instead of leaving a dangling 'confirm' row behind.
  const parked = confirmed ? audit.findPendingConfirm(job.id, confirmationId) : null;
  if (parked !== null) audit.markAllowed(parked);
  const id = parked ?? audit.begin(job.id, tool, input, decision);
  emitJobEvent(job, {
    type: 'tool_call',
    execution_id: id,
    tool: tool.name,
    risk,
    decision: 'allow',
    detail: summarize(tool, input, null),
  });
  const t0 = Date.now();
  try {
    const result = await tool.run(input, ctx);
    const imagePath = result.image ? audit.saveImage(job.id, id, result.image) : null;
    audit.end(id, { ok: true, output: result.text, imagePath, durationMs: Date.now() - t0 });
    emitJobEvent(job, {
      type: 'tool_result',
      execution_id: id,
      tool: tool.name,
      ok: true,
      text: truncate(result.text, 300),
      image_path: imagePath,
    });
    const content: McpContent[] = [{ type: 'text', text: result.text }];
    if (result.image) content.push({ type: 'image', data: result.image.data, mimeType: result.image.mediaType });
    return { content, isError: false };
  } catch (err) {
    const message = errorMessage(err);
    audit.end(id, { ok: false, output: message, durationMs: Date.now() - t0 });
    emitJobEvent(job, {
      type: 'tool_result',
      execution_id: id,
      tool: tool.name,
      ok: false,
      text: truncate(message, 300),
    });
    return answer(`${tool.name} failed: ${message}`, true);
  }
}
