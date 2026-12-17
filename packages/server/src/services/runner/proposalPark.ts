import { many, one, parseJson } from '../../db.js';
import type { QuestionRow, TaskProposalRow } from '../../db/rows.js';
import type { PlanQuestion } from '../planQuestions.js';
import type { WorkflowDef } from '../../workflow-schema.js';
import { log } from '../../log.js';
import { errorMessage, truncate } from '../../util.js';
import type { RunRow } from './state.js';
import { createQuestion } from './questions.js';
import { answerQuestion } from './answers.js';
import { openGate } from './lifecycle.js';

// docs/autopilot-plan.md, Chunk E: a proposal that names `blocks_me` is work the
// stage that proposed it cannot go past without. The stage itself is done, so
// the run parks on a question of kind 'proposal' right where its gate would
// have opened, and carries on the moment every proposal that blocks it has
// settled: rejected, or accepted (or merged into an existing task) and that
// task done. A person may also just answer the question to go on without it.

const isDone = (taskId: number | null): boolean =>
  taskId != null && one<{ status: string }>('SELECT status FROM tasks WHERE id = ?', taskId)?.status === 'done';

// The blocking proposals of one stage of one run that have not settled yet.
export function blockersFor(runId: number, stageId: string): TaskProposalRow[] {
  return many<TaskProposalRow>(
    `SELECT * FROM task_proposals WHERE source_run_id = ? AND source_stage_id = ? AND blocks_me = 1
       AND source = 'stage' ORDER BY id`,
    runId,
    stageId,
  ).filter(p => {
    if (p.status === 'pending') return true;
    if (p.status === 'accepted') return !isDone(p.created_task_id);
    if (p.status === 'merged') return !isDone(p.merged_into_task_id);
    return false;
  });
}

// Called by the run loop once a stage is done, before its gate: true when the
// run is now parked on a proposal that blocks it.
export function parkForProposal(
  run: RunRow,
  wf: WorkflowDef,
  i: number,
  fullText: string,
  planQs: PlanQuestion[],
): boolean {
  const stage = wf.stages[i];
  const blockers = blockersFor(run.id, stage.id);
  if (!blockers.length) return false;
  createQuestion(
    run,
    stage,
    i,
    'proposal',
    `"${stage.title}" proposed ${blockers.length === 1 ? 'a task' : 'tasks'} this run cannot continue without: ${blockers
      .map(b => `"${truncate(b.title, 80)}"`)
      .join(', ')}. The run continues when ${blockers.length === 1 ? 'it is' : 'they are'} done.`,
    ['Continue without waiting'],
    `Waiting on a proposed task from stage "${stage.title}"`,
    fullText || null,
    planQs,
  );
  return true;
}

// The answer to a 'proposal' question, from a person or from the release below:
// pick the run up where its gate would have been - the stage's gate first when
// it has one, otherwise straight on to the next stage.
export function resumeAfterProposal(
  q: QuestionRow,
  run: RunRow,
  resumeAt: (fromStage: number, ctxText: string | null) => void,
): void {
  const wf = parseJson<WorkflowDef | null>(run.workflow_def, null);
  const stage = wf?.stages[q.stage_index];
  if (wf && stage && stage.gate !== 'auto') {
    const planQs = parseJson<PlanQuestion[]>(q.plan_questions, []);
    if (openGate(run.id, wf, q.stage_index, q.full_text ?? '', planQs)) return;
  }
  resumeAt(q.stage_index + 1, null);
}

// Carries on every run parked on a proposal whose blockers have all settled.
// Runs on every proposal decision and on the scheduler's sweep, which is what
// notices that the task a proposal became has been merged and is done.
export function releaseBlockedRuns(projectId?: number): void {
  const open = many<QuestionRow>(
    `SELECT q.* FROM questions q JOIN runs r ON r.id = q.run_id
     WHERE q.kind = 'proposal' AND q.answer IS NULL AND r.status = 'waiting'
       ${projectId == null ? '' : 'AND r.project_id = ?'} ORDER BY q.id`,
    ...(projectId == null ? [] : [projectId]),
  );
  for (const q of open) {
    if (blockersFor(q.run_id, q.stage_id).length) continue;
    try {
      answerQuestion(q.id, 'The proposed work is settled; continuing.', null);
    } catch (err) {
      log.warn(`Could not resume run ${q.run_id} after its proposal settled: ${errorMessage(err)}`);
    }
  }
}
