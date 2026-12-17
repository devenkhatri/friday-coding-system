import { one, many, parseJson } from '../db.js';
import type { ProjectRow, RunRow, TaskRow, WorkflowRow } from '../db/rows.js';
import type { WorkflowDef } from '../workflow-schema.js';
import { bus } from '../sse.js';
import * as runner from './runner.js';
import { ensureVideoWorkspace, resolveStartRepos } from './startTask.js';
import { videoRepoFor } from './videoRepo.js';
import { targetOf } from './workflowTarget.js';
import { dynamicWorkflow } from './dynamicWorkflow.js';
import { log } from '../log.js';
import { releaseBlockedRuns } from './runner/proposalPark.js';
import { autoStartHold } from './autopilotBreaker.js';

// The pull system: when a project has auto-run enabled, Ready is the machine's
// queue. Whenever a concurrency slot is free, the scheduler starts the topmost
// Ready task using its defaults. Parked (waiting) runs cost nothing, so only
// 'running' runs consume slots. Triggers: a task entering Ready, a run freeing
// a slot (done/failed/canceled/parked), auto-run being switched on, and a slow
// sweep as a safety net.

export function kick(projectId: number): void {
  try {
    const p = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId);
    if (!p?.auto_run) return;
    const cap = Math.max(1, Number(p.max_concurrent ?? 2));
    // A lead parked at a repository block, or mid a project-scope stage's
    // retarget round, still reads 'running' on its own row even though no
    // agent is doing anything for it right now - a plain COUNT would spend a
    // concurrency slot on it forever, wrongly starving the queue. Loading the
    // rows and filtering with the same isParkedLead the board and the
    // dashboard use is the only way to tell the difference; there is nothing
    // this narrow to express as a WHERE clause.
    const runningRows = many<Pick<RunRow, 'scope' | 'stage_index' | 'workflow_def' | 'stages'>>(
      `SELECT scope, stage_index, workflow_def, stages FROM runs WHERE project_id = ? AND status = 'running'`,
      projectId,
    );
    const running = runningRows.filter(r => !runner.isParkedLead(r)).length;
    let slots = cap - running;
    if (slots <= 0) return;
    // docs/product-tasks-plan.md, Phase 5a: a task with children is an
    // umbrella - never run itself, its status only ever derived from them
    // (db/migrations.ts's 0044 triggers) - so the machine's own queue must
    // skip it even on the rare drag that leaves it sitting in Ready by hand.
    const ready = many<TaskRow>(
      `SELECT * FROM tasks
         WHERE project_id = ? AND status = 'ready' AND hold_run = 0
           AND NOT EXISTS (SELECT 1 FROM tasks c WHERE c.parent_id = tasks.id)
         ORDER BY position`,
      projectId,
    );
    for (const t of ready) {
      if (slots <= 0) break;
      if (runner.getActiveRun(t.id)) continue;
      // Task #79: a ticket that came out of the same whiteboard breakdown as one
      // still in flight (or Ready) waits its turn instead of cutting a branch off
      // a main that does not have its blocker's changes yet - that is what turns
      // two overlapping tickets into a merge conflict. Manual start is unaffected;
      // this only gates the machine's own queue.
      if (
        one(
          `SELECT 1 FROM task_deps d JOIN tasks b ON b.id = d.depends_on_id
               WHERE d.task_id = ? AND b.status != 'done'`,
          t.id,
        )
      )
        continue;
      // docs/autopilot-plan.md, Chunk D: a child of a feature that has used its
      // turn or hour cap is not started by the machine while Autopilot drives it,
      // or the spending would go on; a person can still start it by hand. The
      // board says why (routes/tasks.ts, budgetHeldByTask).
      if (autoStartHold(t.id)) continue;
      // null means Dynamic - no predefined stage sequence (dynamicWorkflow.ts) -
      // rather than "no workflow to run"; the queue starts it exactly like any
      // other Ready task instead of skipping it.
      const wfId = t.workflow_id;
      const wfRow = wfId ? one<WorkflowRow>('SELECT * FROM workflows WHERE id = ?', wfId) : null;
      const wf = wfRow ? parseJson<WorkflowDef | null>(wfRow.definition, null) : dynamicWorkflow();
      // The same precedence startTask.ts applies, so auto-run and a manual
      // press never disagree about which repos a task starts on - see
      // services/startTask.ts's resolveStartRepos. A refusal (a multi-repo
      // project with nothing resolved and no project-scope stage to decide
      // later) leaves the task queued rather than throwing, exactly like a
      // task that resolves no repo at all does below.
      // A video task needs the project's video workspace, which takes a while
      // to scaffold the first time: it is prepared in the background and the
      // queue looks again once it is there, rather than holding this sweep.
      if (targetOf(wf) === 'video' && !videoRepoFor(t.project_id)) {
        ensureVideoWorkspace(t.project_id).then(
          () => kick(projectId),
          (err: unknown) => log.error('could not prepare the video workspace for the queue', err),
        );
        continue;
      }
      let repoIds: number[];
      try {
        repoIds = resolveStartRepos(t, wf, {});
      } catch {
        continue; // stays queued; starting it manually surfaces the reason
      }
      try {
        runner.startTaskForRepos(t.id, wfId, repoIds, null);
        slots--;
      } catch {
        /* leave it in the queue; the sweep retries */
      }
    }
  } catch (err) {
    log.error('scheduler kick failed', err);
  }
}

const onSlots = (payload: { project_id: number }) => {
  kick(payload.project_id);
  releaseBlockedRuns(payload.project_id);
};
let timer: NodeJS.Timeout | null = null;

export function startSweep(): void {
  bus.on('slots', onSlots);
  timer = setInterval(() => {
    try {
      for (const p of many<Pick<ProjectRow, 'id'>>('SELECT id FROM projects WHERE auto_run = 1')) kick(p.id);
      // A run parked on a proposed task carries on once that task is done,
      // whether or not the project auto-runs.
      releaseBlockedRuns();
    } catch {
      /* sweep must never crash the server */
    }
  }, 25_000).unref();
}

export function stopSweep(): void {
  bus.off('slots', onSlots);
  if (timer) clearInterval(timer);
  timer = null;
}
