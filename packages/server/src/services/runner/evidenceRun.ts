import { insert, update } from '../../db.js';
import type { TaskRow } from '../../db/rows.js';
import { DEFAULT_TOOLS, type WorkflowDef } from '../../workflow-schema.js';
import { emitState } from '../../sse.js';
import { errorMessage, nowIso } from '../../util.js';
import { activity, getRun, initStages, type RunRow } from './state.js';
import { emitRunEvent } from './events.js';
import { activeRuns } from './live.js';
import { execute, markRunFailed } from './lifecycle.js';

// ---------- recording evidence for work that is already finished ----------
//
// The agent half of "Generate evidence" (services/generateEvidence.ts): a task
// whose branch never had a flow committed has nothing for the agent-free
// re-verify to re-run, so one is written now. That is a single `app: true`
// stage in the task's existing worktree - the runner starts the product and
// hands it the same flow tutorial Feature's "Verify" stage gets
// (runner/prompts.ts's appVerifyBlock), so this seed only has to say what is
// different about being late to the work rather than part of it.
//
// Shaped exactly like followups.ts's revise run, for the same reason: it is a
// one-stage workflow synthesized in memory onto a run row, so questions,
// interventions, recovery and finalize all keep working unchanged. The one new
// thing is `resume_status` on the row, which is what makes a 'done' task read
// as done again once this ends (finalize.ts's concludeTask, lifecycle.ts's
// markRunFailed and abortRun).

const STAGE_PROMPT = [
  'This task is finished: its work is already committed on this branch and has been reviewed. You are here',
  'only to record proof that it works - nothing about the product is yours to change.',
  '',
  "Write one flow for this task's user-visible behaviour, run it until it passes, and attach the evidence.",
  'Add nothing but the flow file. If the flow shows the product itself is broken, do not fix the product:',
  'end the stage by saying exactly which step failed and what you saw, so a person can decide what to do.',
].join('\n');

function evidenceWorkflow(): WorkflowDef {
  return {
    name: 'Record evidence',
    description: 'One recorded flow for a task whose work is already finished.',
    stages: [
      {
        id: 'evidence',
        title: 'Record evidence',
        model: 'sonnet',
        rung: 'build',
        permissionMode: 'acceptEdits',
        allowedTools: DEFAULT_TOOLS,
        gate: 'auto',
        retry: 1,
        maxTurns: 60,
        timeoutMin: 20,
        app: true,
        // Nothing here teaches the loop anything a verify stage has not already
        // taught it, the same call Feature's own verify stage makes.
        memory: { categories: [] },
        prompt: STAGE_PROMPT,
      },
    ],
    // The flow is committed and pushed like a follow-up: it belongs on the
    // branch, and an open pull request just gains the file. `sync` is off -
    // recording evidence must not quietly merge the base branch into a branch
    // whose work is already settled.
    finalize: { commit: true, pr: 'auto', sync: false },
    reflection: false,
  };
}

// Starts the recording run on the task's existing branch and worktree, and
// returns its id. `last` is the run that produced them, already revived by
// runner.ensureTaskWorktree; `resumeStatus` is the status the task must be put
// back into when this ends, or null to let the ordinary rules apply.
export function startEvidenceRun(
  task: Pick<TaskRow, 'id' | 'project_id' | 'title'>,
  last: RunRow,
  userId: number | null,
  resumeStatus: string | null,
): number {
  const wf = evidenceWorkflow();
  const input = `Record one flow showing "${task.title}" working.`;
  const runId = insert('runs', {
    task_id: task.id,
    project_id: task.project_id,
    repo_id: last.repo_id,
    workflow_id: null,
    workflow_name: wf.name,
    workflow_def: JSON.stringify(wf),
    status: 'running',
    stage_index: 0,
    stages: JSON.stringify(initStages(wf)),
    branch: last.branch,
    worktree: last.worktree,
    base_branch: last.base_branch,
    pr_url: null,
    cost_usd: 0,
    error: null,
    started_by: userId,
    started_at: nowIso(),
    finished_at: null,
    input,
    resume_status: resumeStatus,
  });
  update('tasks', task.id, { status: 'running', updated_at: nowIso() });
  activeRuns.set(runId, { cancel: null, canceled: false });
  const run = getRun(runId)!;
  activity(task.id, userId, 'run_started', { run_id: runId, workflow: wf.name, evidence: true });
  emitRunEvent(run, { type: 'run_started', workflow: wf.name, branch: run.branch, input });
  emitState({ project_id: task.project_id, task_id: task.id });
  execute(runId, 0, null).catch((err: unknown) => markRunFailed(runId, errorMessage(err)));
  return runId;
}
