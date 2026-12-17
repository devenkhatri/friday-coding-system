import { many, parseJson } from '../../db.js';
import { log } from '../../log.js';
import { type WorkflowDef } from '../../workflow-schema.js';
import { getStages, type RunRow } from './state.js';
import { emitRunEvent } from './events.js';
import { execute, markRunFailed } from './lifecycle.js';
import { recoverPendingDecisions } from './autopilot.js';
import { recoverPendingMerges } from '../autoMerge.js';
import { recoverPendingProposals } from '../proposalCounter.js';
import { errorMessage } from '../../util.js';

// On boot: reattach every run that was mid-flight when the server went down.
// Agent processes are detached and write to files, so they survive restarts;
// runs keep going until a human explicitly stops them.
export function recoverActiveRuns(): void {
  // Repository runs first, leads last: a lead re-entered at a repository block
  // launches any child it does not see in activeRuns, so every child must be
  // reattached (and registered there) before its lead is looked at, or a child
  // could be driven twice after one restart.
  const active = many<RunRow>(
    `SELECT * FROM runs WHERE status = 'running' ORDER BY CASE scope WHEN 'project' THEN 1 ELSE 0 END, id`,
  );
  for (const r of active) {
    const stages = getStages(r);
    const i = Math.min(r.stage_index ?? 0, Math.max(0, stages.length - 1));
    // A repository run of a lead-driven task (docs/product-tasks-plan.md, Phase
    // 2d) whose stage_index already points at a project-scope stage reached the
    // end of its block before the restart: it has nothing of its own left to
    // do, and the lead's own recovery (its execute() call, below, re-entering
    // startRepoBlock) is what carries the task forward from here.
    const wf = parseJson<WorkflowDef | null>(r.workflow_def, null);
    if (r.scope === 'repo' && wf?.stages[i]?.scope === 'project') continue;
    const st = stages[i];
    if (st && st.status === 'running' && st.out_file) {
      log.info(`Reattaching run ${r.id} (task #${r.task_id}) at stage "${st.id}"${st.pid ? `, pid ${st.pid}` : ''}.`);
      execute(r.id, i, null, { pid: st.pid ?? null, outFile: st.out_file ?? '', offset: st.out_offset ?? 0 }).catch(
        (err: unknown) => markRunFailed(r.id, errorMessage(err)),
      );
    } else {
      // The restart hit before the stage process was spawned (or state predates
      // persistent sessions): restart the current stage fresh.
      emitRunEvent(r, {
        type: 'note',
        text: 'Server restarted before the stage process was recorded; restarting the stage.',
      });
      execute(r.id, i, null).catch((err: unknown) => markRunFailed(r.id, errorMessage(err)));
    }
  }
  if (active.length) log.info(`Resumed ${active.length} active run(s) after restart.`);
  // A waiting run on an Autopilot task whose counter-agent call the restart cut
  // short is asked again - its question is still open and its decisions row
  // still pending (runner/autopilot.ts).
  recoverPendingDecisions();
  // Likewise a merge decision (services/autoMerge.ts) the restart cut short.
  recoverPendingMerges();
  // And a proposal decision (services/proposalCounter.ts) the restart cut short.
  recoverPendingProposals();
}
