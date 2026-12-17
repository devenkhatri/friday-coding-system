import fs from 'node:fs';
import path from 'node:path';
import type { AssistantJobRow } from '../../db/rows.js';
import { DATA_DIR, PORT, ROOT } from '../../env.js';
import { HttpError } from '../../util.js';
import { runAs } from '../builtinAgents.js';
import { runClaude } from '../claude.js';
import { jobsDir } from './events.js';
import type { DriverResult, JobDriver, JobHandle } from './jobs.js';
import { operatorSystemPrompt } from './operatorPrompt.js';

// The Claude Code driver: a session whose only tools are the friday MCP server,
// a stdio shim that posts each call back to this server with the job token.

const DEV_SHIM = path.join(ROOT, 'packages', 'server', 'bin', 'friday-computer-mcp.mjs');

export function shimPath(): string {
  if (process.env.FRIDAY_DESKTOP === '1') {
    const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
    if (resources) {
      return path.join(resources, 'server', 'friday-computer-mcp.mjs');
    }
  }
  return DEV_SHIM;
}

export const SHIM_PATH: string = shimPath();

export function mcpConfigFor(job: AssistantJobRow): string {
  const file = path.join(jobsDir(), `mcp-${job.id}.json`);
  const config = {
    mcpServers: {
      friday: {
        command: process.execPath,
        args: [SHIM_PATH],
        env: { FRIDAY_API_URL: `http://127.0.0.1:${PORT}`, FRIDAY_JOB_TOKEN: job.token ?? '' },
      },
    },
  };
  fs.writeFileSync(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  return file;
}

type OnEvent = (event: Record<string, unknown>) => void;

function run(job: AssistantJobRow, prompt: string, onEvent: OnEvent, resume?: string): JobHandle {
  const agent = job.attempt >= 2 ? runAs('assistant_operate_deep') : runAs('assistant_operate');
  const handle = runClaude({
    cwd: DATA_DIR,
    prompt,
    outFile: path.join(jobsDir(), `job-${job.id}-${Date.now()}.jsonl`),
    model: job.model || agent.model,
    effort: agent.effort,
    permissionMode: 'default',
    allowedTools: [],
    mcp: { configFile: mcpConfigFor(job), allowedTools: ['mcp__friday'] },
    maxTurns: 60,
    timeoutMs: 10 * 60_000,
    systemPrompt: operatorSystemPrompt(),
    ...(resume ? { resume } : {}),
    onEvent: e => onEvent(e),
  });
  return {
    pid: handle.pid,
    promise: handle.promise.then((r): DriverResult => ({
      ok: r.ok,
      resultText: r.resultText,
      sessionId: r.sessionId ?? null,
      costUsd: r.costUsd ?? 0,
      error: r.error ?? (r.timedOut ? 'timed out' : null),
    })),
    cancel: handle.cancel,
  };
}

export const claudeDriver: JobDriver = {
  start: (job, prompt, onEvent) => run(job, prompt, onEvent),
  resume(job, message, onEvent) {
    if (!job.claude_session_id) throw new HttpError(409, 'this job has no session to resume');
    return run(job, message, onEvent, job.claude_session_id);
  },
};
