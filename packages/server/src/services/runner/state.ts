import { one, many, insert, update, parseJson } from '../../db.js';
import type { RunRow } from '../../db/rows.js';
import { emitState, runScope, taskScope } from '../../sse.js';
import { nowIso } from '../../util.js';
import type { WorkflowDef } from '../../workflow-schema.js';

// The run's own persisted shape: the stage array stored on the row, how it is
// read and written, and the small queries every other part of the runner needs.

export interface StageState {
  id: string;
  title: string;
  // stopped: a person pressed Stop on this stage (docs/task-chat-plan.md); its
  // process is gone, its session_id is kept, and the run waits for them to
  // resume, revise or skip it. skipped: a person passed the run over it.
  status: 'pending' | 'running' | 'waiting' | 'done' | 'failed' | 'canceled' | 'stopped' | 'skipped';
  summary: string;
  session_id: string | null;
  attempts: number;
  model: string;
  // survival across server restarts: the detached agent process and its output file
  pid?: number | null;
  out_file?: string | null;
  out_offset?: number;
  attempt_started_at?: string | null;
  // checked stages only: every check round this stage went through, in order,
  // across attempts and human resumes - the history a reviewer reads
  rounds?: RoundState[];
  // When the stage first went running, and when it reached done or failed - kept
  // across a retry attempt or a human resume, and cleared by resetStagesFrom.
  started_at?: string | null;
  finished_at?: string | null;
  // project-scope stages only (docs/product-tasks-plan.md, Phase 2c): the task
  // doc a finished stage's report file (`.friday/out/<stage id>.md`) was
  // imported into, so a later stage's prompt (and a person reading the ticket)
  // can find it. Absent on a stage that never ran or wrote no report; null on
  // one that ran project-scope but left no report file to import.
  report_doc_id?: number | null;
  // a repository-scope block's first stage only (docs/product-tasks-plan.md,
  // Phase 4a): the repositories this block has not yet fanned out to because a
  // `consumes` edge still ties them to a sibling that has not reached the
  // block's end. Absent once nothing is left waiting. lead.ts's
  // startRepoBlock/childSettled are the only readers and writers.
  pending_repos?: number[];
  // a project-scope stage only (docs/product-tasks-plan.md, Phase 4b): the
  // repositories a failed check round sent back to redo their part instead of
  // re-briefing this stage's own agent, while this stage itself sits `pending`
  // again waiting for them. Absent once nothing is being waited on.
  // retarget.ts's retargetBlock/settleRetarget are the only readers and
  // writers.
  retarget_repos?: number[];
  // what to seed the next attempt's check-round budget with, so a retarget
  // round counts against the same `rounds` ceiling an ordinary rejection
  // would have spent rather than starting over the way a human's resume
  // deliberately does (stage.ts's runStage reads this once, then clears it).
  retarget_carry?: RetargetCarry;
  // a project-scope stage only (docs/product-tasks-plan.md, Phase 5c): the
  // subtasks its own "done" result proposed instead of repositories to fan
  // out to (subtasks always wins when a result names both). Recorded here,
  // not acted on where it is parsed, so the decision survives this stage's
  // own human gate (if any) and a restart in between it and the gate being
  // answered - lifecycle.ts's execute() is the only reader, once the stage
  // right after this one is about to run (or would have been, had there been
  // one). Absent when the stage named none; leadSpawn.ts's subtasksFromMarker
  // is the only writer.
  subtasks?: SubtaskProposal[];
  // The follow-up ticket this stage's own "done" result proposed (task #140):
  // an Investigate report's recommendation, in the words it wrote for it, so
  // the review card can offer it as a task to create instead of leaving a
  // person to retype it. Written on every finished stage - null when the
  // result named none - so a rerun that no longer recommends anything clears
  // what the last one left. proposedFollowUp.ts is the only writer.
  proposed_task?: ProposedFollowUp | null;
  // check.baseline stages only (docs/workflow-simplification-plan.md, Phase
  // 3): the command's own result, taken once against the base branch state
  // of the worktree before this stage's worker took its first attempt.
  // Undefined until baseline.ts's takeBaseline records it; kept here rather
  // than only in memory so a server restart mid-stage never re-runs the
  // command against work already in progress, and every later check round
  // (checks.ts's runCommandCheck) compares against this instead of "green".
  baseline_output?: { code: number | null; output: string; timedOut: boolean };
  // app stages only (docs/verification-discovery-plan.md, Correction): what a
  // person wrote under "Tell Friday what changed" when the product would not
  // start. answers.ts writes it, alongside clearing the project's saved
  // recipe; stageApp.ts's startStageApp hands it to discovery and clears it
  // once a recipe started.
  discovery_hint?: string;
}

// One subtask a project-scope stage proposed (docs/product-tasks-plan.md,
// Phase 5c): depends_on is 0-based indices into this very list, already
// resolved backward-only (a self edge, a forward edge, or one naming a row
// dropped for having no title is simply never carried) so the graph it
// describes is a DAG by construction and needs no cycle check of its own -
// leadSpawn.ts's subtasksFromMarker is the only place that builds one.
export interface SubtaskProposal {
  title: string;
  description: string;
  depends_on: number[];
}

// One follow-up ticket a finished stage recommended (task #140). Unlike a
// SubtaskProposal, nothing is filed from this: it is a proposal a person reads
// on the review card and presses Create on, so it carries only the two fields
// the New Task dialog is seeded from. Mirrored in @friday/shared's api.ts.
export interface ProposedFollowUp {
  title: string;
  description: string;
}

export interface Finding {
  file: string;
  line: number | null;
  issue: string;
  expected: string;
  // which repository (spelled as the judge's own instructions named it) a
  // project-scope stage's judge said this finding is about
  // (docs/product-tasks-plan.md, Phase 4b). Null for a finding that named
  // none, or named one this task does not recognize as a live child run -
  // checks.ts parses whatever text the judge wrote here without validating
  // it, so retargeting is the only thing that treats an unmatched name as
  // "no repository" rather than editing the finding itself.
  repo: string | null;
}

// What a project-scope stage's next fresh attempt seeds its own check-round
// bookkeeping from, carried over a retarget round (see retarget_carry above).
export interface RetargetCarry {
  rejections: number;
  lastCheckKey: string | null;
  escalated: boolean;
}

export interface RoundState {
  round: number;
  kind: 'command' | 'judge';
  // 'skipped' is command-only: the command never applied to this repository
  // (no such script, no package.json at all), so the round is on record but
  // spent nothing - see checks.ts's runCommandCheck.
  verdict: 'pass' | 'fail' | 'error' | 'skipped';
  summary: string;
  findings?: Finding[];
  cost_usd?: number;
  started_at: string;
  finished_at: string;
}

export type { RunRow };

export const getRun = (id: number): RunRow | null => one<RunRow>('SELECT * FROM runs WHERE id = ?', id);
export const getStages = (r: RunRow): StageState[] => parseJson<StageState[]>(r.stages, []);

// runs.id is a single AUTOINCREMENT sequence shared by every task, so it must never be
// shown to a human as "the run number" - use each task's own 1-indexed run sequence instead.
export const runNumber = (r: RunRow): number =>
  one<{ n: number }>('SELECT COUNT(*) AS n FROM runs WHERE task_id = ? AND id <= ?', r.task_id, r.id)!.n;

export const initStages = (wf: WorkflowDef): StageState[] =>
  wf.stages.map(s => ({
    id: s.id,
    title: s.title,
    status: 'pending',
    summary: '',
    session_id: null,
    attempts: 0,
    model: s.model,
    started_at: null,
    finished_at: null,
  }));

export function saveStages(runId: number, stages: StageState[]): void {
  update('runs', runId, { stages: JSON.stringify(stages) });
  emitState(runScope(runId));
}

// For high-frequency bookkeeping (byte offsets) that should not wake every client.
export function saveStagesQuiet(runId: number, stages: StageState[]): void {
  update('runs', runId, { stages: JSON.stringify(stages) });
}

export function activity(taskId: number, userId: number | null, type: string, data: object = {}): void {
  insert('task_activity', { task_id: taskId, user_id: userId, type, data: JSON.stringify(data), created_at: nowIso() });
  emitState(taskScope(taskId));
}

export function getActiveRun(taskId: number): RunRow | null {
  return one<RunRow>(
    `SELECT * FROM runs WHERE task_id = ? AND status IN ('running','waiting') ORDER BY id DESC LIMIT 1`,
    taskId,
  );
}

// Whether a lead run has repository runs working beside it right now - the same
// set lead.ts's startRepoBlock enumerates when it launches or resumes a block.
// A lead marks every stage of a repository block 'running' on itself while its
// children actually do the work, so a stage control aimed at one of those
// stages would kill nothing and park a lead whose children carry on regardless
// (docs/task-chat-plan.md); this is what lets those controls say so instead.
export function hasActiveChildRuns(run: Pick<RunRow, 'id' | 'task_id' | 'scope'>): boolean {
  if (run.scope !== 'project') return false;
  return !!one<Pick<RunRow, 'id'>>(
    `SELECT id FROM runs WHERE task_id = ? AND scope = 'repo' AND status IN ('running','waiting') LIMIT 1`,
    run.task_id,
  );
}

// A lead run (`scope === 'project'`) parked at a repository block, or mid a
// project-scope stage's retarget round: no agent is actually running for it
// right now, even though its own row's `status` still reads 'running' until
// the block or the retarget settles - lead.ts's startRepoBlock and
// retarget.ts's retargetBlock/settleRetarget are what put it there and take
// it out. routes/tasks.ts's board payload, services/scheduler.ts's kick(),
// and services/dashboard.ts's running tally all read this instead of
// treating a parked lead as a run actually in flight.
export function isParkedLead(run: Pick<RunRow, 'scope' | 'stage_index' | 'workflow_def' | 'stages'>): boolean {
  if (run.scope !== 'project') return false;
  const wf = parseJson<WorkflowDef | null>(run.workflow_def, null);
  const stageDef = wf?.stages?.[run.stage_index];
  // Parked at a repository block: the current stage, in the workflow
  // definition, is repository-scope - the lead's own loop delegates it to
  // startRepoBlock instead of running it, and parks there while its children
  // work the block.
  if (stageDef && (stageDef.scope ?? 'repo') !== 'project') return true;
  // Parked mid-retarget: the stage is project-scope (the lead's own to run),
  // but its own state still names the repositories a failed check round sent
  // back to redo their part, so nothing may run this stage again until they
  // catch up.
  const stageState = parseJson<StageState[]>(run.stages, [])[run.stage_index];
  return (stageState?.retarget_repos?.length ?? 0) > 0;
}

// Copies a project-scope stage's own finished state onto every child of the
// task (docs/product-tasks-plan.md): a child's copy of the stages array is
// initialized once, at creation, and never touched again for a project-scope
// stage - which is the lead's to run, not the child's - so without this a
// stage the lead already completed on the task's behalf (a verify stage
// between two repository blocks, say) would sit "pending" forever in a
// child's own board strip. A no-op for a repository-scope index: a child
// owns that state itself, and keeps whatever it wrote there. Called wherever
// the lead's own project-scope stage state changes - lifecycle.ts's
// execute() once a project stage's runStage() call returns 'done',
// retarget.ts's retargetBlock() when it sends the stage back to 'pending',
// and lead.ts's concludeLead() as a last, idempotent safeguard before the
// task's own conclusion.
export function mirrorLeadStage(lead: RunRow, i: number): void {
  const wf = parseJson<WorkflowDef | null>(lead.workflow_def, null);
  const leadStage = wf?.stages[i];
  if (!leadStage || (leadStage.scope ?? 'repo') !== 'project') return;
  const mirrored = getStages(lead)[i];
  if (!mirrored) return;
  const { status, summary } = mirrored;
  const children = many<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND scope = 'repo'`, lead.task_id);
  for (const child of children) {
    const stages = getStages(child);
    if (!stages[i]) continue;
    stages[i] = { ...stages[i], status, summary };
    saveStages(child.id, stages);
  }
}

// The post-mortem runs on the workflow's reflection model when it has one. A
// workflow that opted out of reflection still learns from its failures: null
// here means "the built-in post-mortem agent from Settings" (learning.postMortem).
export function reflectionModel(run: RunRow): string | null {
  const wf = parseJson<WorkflowDef | null>(run.workflow_def, null);
  return wf?.reflection ? wf.reflection.model : null;
}
