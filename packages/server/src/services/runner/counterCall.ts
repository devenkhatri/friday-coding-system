import path from 'node:path';
import { update } from '../../db.js';
import { chargeTurns } from '../usage.js';
import type { BuiltinAgentKey } from '@friday/shared';
import { runClaude } from '../claude.js';
import * as mcpService from '../mcp.js';
import * as worktreeGuard from '../worktreeGuard.js';
import { runAs } from '../builtinAgents.js';
import { RUNS_DIR } from '../../env.js';
import { READONLY_TOOLS } from '../../workflow-schema.js';
import { errorMessage } from '../../util.js';
import { getRun, type RunRow } from './state.js';
import { emitRunEvent } from './events.js';
import { activeRuns } from './live.js';

// The one read-only session every counter agent runs in - counter_gate for a run's
// checkpoints (autopilot.ts) and counter_merge for a finished task's merge
// (services/autoMerge.ts). Both speak in the same voice and answer with the same
// marker, and neither may write anything: the tools are read-only, the project's
// connected tools are opened read-only, and the worktree guard keeps Bash inside
// the worktree. What differs is the prompt, the verdicts and what is done with them.

export const MARKER = 'FRIDAY_DECISION';
export const COUNTER_MAX_TURNS = 40;
export const COUNTER_TIMEOUT_MS = 15 * 60 * 1000;

export interface CounterCallResult {
  ok: boolean;
  text: string;
  costUsd: number;
  error: string | null;
}

export interface CounterCall {
  run: RunRow;
  agent: BuiltinAgentKey;
  prompt: string;
  // The directory the agent reads; defaults to the run's own (a project-scope
  // run reads its workspace).
  cwd?: string;
  // Names the stage (and the output file) the session's events are filed under.
  stageId: string;
  tag: string;
}

// Runs the session, registers it as the run's cancellable process so stopping the
// run reaches it, adds its cost to the run, and never throws: a session that
// cannot even start comes back as not ok, which every caller reads as a park.
export async function callCounter(c: CounterCall): Promise<CounterCallResult> {
  const { run } = c;
  try {
    const choice = runAs(c.agent);
    const cwd = c.cwd ?? (run.scope === 'project' ? (run.workspace ?? run.worktree) : run.worktree);
    const handle = runClaude({
      cwd,
      prompt: c.prompt,
      outFile: path.join(RUNS_DIR, `run-${run.id}-${c.stageId}-${c.tag}-${Date.now()}.jsonl`),
      model: choice.model,
      effort: choice.effort || undefined,
      permissionMode: 'default',
      allowedTools: READONLY_TOOLS,
      mcp: mcpService.forRun(run.project_id, { readOnly: true })?.mcp,
      settingsFile: worktreeGuard.settingsFor(cwd),
      maxTurns: COUNTER_MAX_TURNS,
      timeoutMs: COUNTER_TIMEOUT_MS,
      onEvent: e => emitRunEvent(run, { stage: c.stageId, role: 'counter', ...e }),
    });
    // Registered like a judge's process, so cancelling the run reaches it.
    const entry = activeRuns.get(run.id);
    if (entry) entry.cancel = handle.cancel;
    const res = await handle.promise;
    if (entry) entry.cancel = null;
    const costUsd = res.costUsd ?? 0;
    if (costUsd) update('runs', run.id, { cost_usd: (getRun(run.id)?.cost_usd ?? 0) + costUsd });
    chargeTurns(run.id, res.turns);
    return {
      ok: res.ok,
      text: res.resultText ?? '',
      costUsd,
      error: res.ok ? null : (res.error ?? 'its session failed'),
    };
  } catch (err) {
    return { ok: false, text: '', costUsd: 0, error: errorMessage(err) };
  }
}
