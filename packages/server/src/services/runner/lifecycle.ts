import fs from 'node:fs';
import path from 'node:path';
import { one, many, insert, update, parseJson } from '../../db.js';
import { noteOutcome } from '../autopilotBreaker.js';
import type { TaskRow, ProjectRow, RepoRow, WorkflowRow } from '../../db/rows.js';
import * as gitops from '../gitops.js';
import * as learning from '../learning.js';
import * as push from '../push.js';
import { type WorkflowDef, resolveWorkflowScopes } from '../../workflow-schema.js';
import type { PlanQuestion } from '../planQuestions.js';
import * as planQuestions from '../planQuestions.js';
import { bus, emitState } from '../../sse.js';
import { WORKTREES_DIR } from '../../env.js';
import { errorMessage, slug, nowIso, truncate, HttpError } from '../../util.js';
import { taskNumber, setTaskRepos, productRepoCount } from '../tasks.js';
import { dynamicWorkflow } from '../dynamicWorkflow.js';
import {
  activity,
  getActiveRun,
  getRun,
  getStages,
  initStages,
  mirrorLeadStage,
  reflectionModel,
  runNumber,
  type RunRow,
} from './state.js';
import { emitRunEvent } from './events.js';
import { activeRuns, forgetRun, runLoopSettled, trackRunLoop } from './live.js';
import { createQuestion, recordAutoApprovedGate, supersedeQuestionsOn } from './questions.js';
import { drainInterventions, expireHeldMessages, resetStagesFrom } from './interventions.js';
import { noteBoundaryDelivery } from './messages.js';
import { runStage, type AttachInfo, type ResumeCtx } from './stage.js';
import { openWorkspace } from './workspace.js';
import { refreshBaseForWorktree } from './freshBase.js';
import { finalize } from './finalize.js';
import { settleFollowUps } from './followups.js';
import { startLeadRun, blockEnd, startRepoBlock, concludeLead, childSettled } from './lead.js';
import { retargetBlock } from './retarget.js';
import { spawnSubtasksAndConclude } from './leadSpawn.js';
import { parkForProposal } from './proposalPark.js';
import { killStageProcess } from './stageControl.js';
import { prepareVideoWorktree } from './videoWorkspace.js';
import { issueRunToken, revokeIfEnded } from '../media.js';

// The stage controls read as part of the lifecycle - Stop, Skip and Resume are
// as much "a way a run moves" as starting or aborting one - but their code sits
// in stageControl.ts, since this file is already the runner's longest.
export { stopStage, skipStage, resumeStage } from './stageControl.js';

// ---------- lifecycle ----------
//
// Starting a run, driving it stage by stage, and every way it can end. execute()
// is the loop: it decides what happens between stages (the budget guard, queued
// interventions, human gates) and hands the stage itself to runStage().
//
// This module and followups.ts reference each other on purpose: finishing or
// failing a run settles its follow-up rows, and settling them can start the next
// run. Both sides are hoisted function declarations, so the cycle is inert at
// module-initialization time and only exists where the recursion really does.

export function startTask(taskId: number, workflowId: number, repoId: number, userId: number | null): RunRow {
  return startTaskForRepos(taskId, workflowId, [repoId], userId)[0];
}

// Start one run per repo in parallel. For a single repo this is identical to the
// original startTask; for multiple repos each repo gets its own branch, worktree,
// and PR while sharing one task and one workflow invocation per repo.
// userId null = started by the scheduler (auto-run from the Ready queue).
// workflowId null means Dynamic - no predefined stage sequence
// (services/dynamicWorkflow.ts) - rather than a real, saved workflow.
export function startTaskForRepos(
  taskId: number,
  workflowId: number | null,
  repoIds: number[],
  userId: number | null,
): RunRow[] {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) throw new HttpError(404, 'task not found');
  if (getActiveRun(taskId)) throw new HttpError(400, 'this task already has an active run');

  let wf: WorkflowDef;
  let wfRow: WorkflowRow | null = null;
  if (workflowId != null) {
    wfRow = one<WorkflowRow>('SELECT * FROM workflows WHERE id = ? AND project_id = ?', workflowId, task.project_id);
    if (!wfRow) throw new HttpError(404, 'workflow not found in this project');
    const parsed = parseJson<WorkflowDef | null>(wfRow.definition, null);
    if (!parsed) throw new HttpError(400, 'workflow definition is corrupt');
    wf = parsed;
  } else {
    wf = dynamicWorkflow();
  }
  // Resolve every 'auto' stage scope against the project's real repository
  // count once, here, before this run's copy of the definition is written to
  // runs.workflow_def below (or to the lead's, in startLeadRun) - everything
  // downstream (this function, lead.ts, checks.ts, finalize.ts, recovery.ts,
  // retarget.ts) reads a plain 'project' or absent from then on and never
  // needs to know 'auto' exists. See workflow-schema.ts's resolveWorkflowScopes
  // and docs/workflow-simplification-plan.md, Phase 2.
  wf = resolveWorkflowScopes(wf, productRepoCount(task.project_id));

  // A workflow with a project-scope stage runs as one lead: the scope stage
  // decides the task's repositories (docs/product-tasks-plan.md, Phase 2d), so
  // an empty repoIds is valid here - it just means nothing was resolved up
  // front and the scope stage has the say. A workflow with none behaves
  // exactly as before this phase, and still needs at least one repo since
  // there is no lead run left to decide one later (services/startTask.ts's
  // resolveStartRepos already refuses or falls back before repoIds reaches
  // here for that case, but this guard stays as the last line of defence). A
  // Dynamic workflow never has a project-scope stage, so it always takes the
  // ordinary repo-run path below.
  if (wf.stages.some(s => s.scope === 'project')) return [startLeadRun(task, wfRow!, wf, repoIds, userId)];
  if (!repoIds.length) throw new HttpError(400, 'at least one repo is required');

  const repos = repoIds.map(repoId => {
    const repo = one<RepoRow>('SELECT * FROM repos WHERE id = ? AND project_id = ?', repoId, task.project_id);
    if (!repo) throw new HttpError(404, `repo ${repoId} not found in this project`);
    return repo;
  });

  const taskSlug = slug(task.title);
  const stages = initStages(wf);
  // Branch numbering must match the task number a person sees on the board, not
  // tasks.id - the global AUTOINCREMENT key shared by every project's tasks.
  const num = taskNumber(task.project_id, task.id);

  const runs: RunRow[] = [];
  for (const repo of repos) {
    // Each repo gets a unique branch and worktree so they never collide.
    const name = repos.length === 1 ? `${num}-${taskSlug}` : `${num}-${taskSlug}-${slug(repo.name)}`;
    const runId = insert('runs', {
      task_id: task.id,
      project_id: task.project_id,
      repo_id: repo.id,
      workflow_id: workflowId,
      workflow_name: wf.name,
      workflow_def: JSON.stringify(wf),
      status: 'running',
      stage_index: 0,
      stages: JSON.stringify(stages),
      branch: `friday/${name}`,
      worktree: path.join(WORKTREES_DIR, name),
      base_branch: null,
      pr_url: null,
      cost_usd: 0,
      error: null,
      started_by: userId,
      started_at: nowIso(),
      finished_at: null,
      input: task.description ?? null,
    });
    activeRuns.set(runId, { cancel: null, canceled: false });
    runs.push(getRun(runId)!);
  }

  update('tasks', task.id, { status: 'running', hold_run: 0, updated_at: nowIso() });
  const runIds = runs.map(r => r.id);
  activity(task.id, userId, 'run_started', { run_ids: runIds, workflow: wf.name, auto: userId == null });
  for (const run of runs) {
    emitRunEvent(run, { type: 'run_started', workflow: wf.name, branch: run.branch, input: task.description ?? null });
  }
  emitState({ project_id: task.project_id, task_id: task.id });

  for (const run of runs) {
    execute(run.id, 0, null).catch((err: unknown) => markRunFailed(run.id, errorMessage(err)));
  }
  return runs;
}

export function markRunFailed(runId: number, message: string): void {
  const run = getRun(runId);
  if (!run) return;
  forgetRun(runId);
  // No stage of this run will start now, so words a person is still holding for
  // one further along can never be delivered (interventions.ts).
  expireHeldMessages(run);
  update('runs', runId, { status: 'failed', error: message, finished_at: nowIso(), token: null });
  // Only update the task status when this is the last active run for it. For multi-repo
  // tasks there can be several concurrent runs; the task stays 'running' while any remain.
  const otherActive = one<Pick<RunRow, 'id'>>(
    `SELECT id FROM runs WHERE task_id = ? AND id != ? AND status IN ('running','waiting')`,
    run.task_id,
    runId,
  );
  if (!otherActive) {
    const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', run.task_id);
    // resume_status, when the run carries one, is where the task came from: a
    // run started against already-finished work (services/generateEvidence.ts)
    // must leave a 'done' task done rather than dropping it back into the queue.
    if (task && ['running', 'waiting'].includes(task.status))
      update('tasks', task.id, { status: run.resume_status ?? 'ready', updated_at: nowIso() });
  }
  insert('comments', {
    task_id: run.task_id,
    kind: 'friday',
    user_id: null,
    body: `Run #${runNumber(run)} failed: ${truncate(message, 500)}`,
    created_at: nowIso(),
  });
  activity(run.task_id, null, 'run_failed', { run_id: runId, error: truncate(message, 200) });
  // A run started against finished work (an evidence recording) is not a task failing.
  if (!run.resume_status) noteOutcome(run.task_id, 'failed');
  // task_title and started_by so a listener that only hears the stream - the voice
  // assistant's proactive announcer - can name the ticket and tell whether the
  // person it is talking to is the one who started it.
  const failedTask = one<Pick<TaskRow, 'title'>>('SELECT title FROM tasks WHERE id = ?', run.task_id);
  emitRunEvent(run, {
    type: 'run_failed',
    error: truncate(message, 500),
    task_title: failedTask?.title ?? null,
    started_by: run.started_by,
  });
  bus.emit('slots', { project_id: run.project_id });
  settleFollowUps(runId, false, run.task_id);
  const wfName = run.workflow_name;
  const stageId = getStages(run)[run.stage_index]?.id ?? null;
  try {
    learning.recordIncident(run, stageId, wfName === 'Follow-up' ? 'followup_failed' : 'run_failed', 0, message);
    learning.settleRun(runId, false, { model: reflectionModel(run), emit: e => emitRunEvent(run, e) });
  } catch (err) {
    emitRunEvent(run, { type: 'note', text: `Learning skipped: ${truncate(errorMessage(err), 200)}` });
  }
  push.notifyProject(run.project_id, {
    title: `Run failed · #${run.task_id}`,
    body: message,
    url: `/projects/${run.project_id}/board?task=${run.task_id}`,
    tag: `task-${run.task_id}`,
  });
  emitState({ project_id: run.project_id, task_id: run.task_id });
  // A repository run of a lead-driven task reports its own failure to the lead
  // rather than deciding the task's fate itself - the lead may still have other
  // children of this block in flight, and only it can judge whether the whole
  // block failed. childSettled is a no-op for an ordinary task with no lead.
  if (run.scope === 'repo') childSettled(runId);
}

// Before each stage, the project's per-run cost ceiling. A human can wave a
// specific run through; the waiver sticks for that run. Returns true when the
// run is now parked on the budget question.
function budgetGuard(run: RunRow, wf: WorkflowDef, i: number): boolean {
  const cap = Number(
    one<Pick<ProjectRow, 'max_run_cost'>>('SELECT max_run_cost FROM projects WHERE id = ?', run.project_id)
      ?.max_run_cost ?? 0,
  );
  if (!(cap > 0) || run.budget_waived || (run.cost_usd ?? 0) < cap) return false;
  createQuestion(
    run,
    wf.stages[i],
    i,
    'budget',
    `This run has spent $${(run.cost_usd ?? 0).toFixed(2)}, at or over the project's $${cap.toFixed(2)} per-run budget, with the "${wf.stages[i].title}" stage still ahead. Keep going?`,
    ['Continue this run past the budget', 'Abort run'],
    'Budget guard',
  );
  return true;
}

// A stage with a gate that needs confirming ('human' or 'agent') has finished.
// Auto Approve Plans may settle a human plan gate in place; otherwise the run
// parks on the gate question - which, on an Autopilot task or an 'agent' gate,
// createQuestion hands to the counter agent (runner/autopilot.ts) rather than
// leaving for a person. Returns true when the run is now waiting.
export function openGate(runId: number, wf: WorkflowDef, i: number, fullText: string, planQs: PlanQuestion[]): boolean {
  const run = getRun(runId)!;
  const stage = wf.stages[i];
  const summary = getStages(run)[i].summary || '(no summary)';
  // Auto Approve Plans (a per-project setting) only ever touches the "plan"
  // stage's human gate - other human gates in a workflow (a survey, a release
  // note) are a different kind of checkpoint and keep asking regardless, and
  // an 'agent' gate on the plan stage means what it says: Friday reads the
  // plan before approving it.
  if (
    stage.id === 'plan' &&
    stage.gate === 'human' &&
    !!one<Pick<ProjectRow, 'auto_approve_plans'>>(
      'SELECT auto_approve_plans FROM projects WHERE id = ?',
      run.project_id,
    )?.auto_approve_plans
  ) {
    recordAutoApprovedGate(run, stage, i, summary, fullText || null, planQs);
    return false;
  }
  // The plan text starts folded with each question's recommended answer, so
  // a human who approves without touching the picker still gets a plan that
  // reflects the recommendations - "accepts the recommendation" needs no
  // extra click. Picking a different answer (answerPlanQuestions) re-folds
  // over this same block.
  const preFolded = planQs.length
    ? planQuestions.foldAnswers(
        fullText ?? '',
        planQs.map(q => ({ question: q.question, answer: q.options[q.recommended ?? 0] })),
      )
    : fullText || null;
  createQuestion(
    run,
    stage,
    i,
    'gate',
    `Review the "${stage.title}" stage output. ${truncate(summary, 800)}`,
    ['Approve and continue', 'Request changes (add a note)', 'Abort run'],
    `Gate on stage "${stage.title}"`,
    preFolded,
    planQs,
  );
  return true;
}

// The loop itself is executeLoop below; this wrapper is what every way into it
// goes through - a fresh run, a human's answer, a follow-up, a lead's block, a
// stage control - so the run is always registered as "a loop is driving this".
// Anything that rewinds a run (stageControl.ts, stageChat.ts) waits on
// runLoopSettled() before starting a second one. Callers keep the promise, and
// their own .catch, exactly as before.
export function execute(
  runId: number,
  fromStage: number,
  resumeCtx: ResumeCtx | null,
  attach: AttachInfo | null = null,
  until?: number,
): Promise<void> {
  // The run token a video stage's friday-media shim authenticates with
  // (services/media/token.ts): minted the first time a loop drives this run,
  // kept across a wait or a restart, and nulled once the loop leaves the run
  // ended. markRunFailed and abortRun null it too, for an end reached outside
  // any loop.
  issueRunToken(runId);
  return trackRunLoop(
    runId,
    executeLoop(runId, fromStage, resumeCtx, attach, until).finally(() => revokeIfEnded(runId)),
  );
}

async function executeLoop(
  runId: number,
  fromStage: number,
  resumeCtx: ResumeCtx | null,
  attach: AttachInfo | null,
  until?: number,
): Promise<void> {
  let run = getRun(runId);
  if (!run) return;
  if (!activeRuns.has(runId)) activeRuns.set(runId, { cancel: null, canceled: false });
  const wf = parseJson<WorkflowDef | null>(run.workflow_def, null);
  if (!wf) {
    markRunFailed(runId, 'workflow definition is corrupt');
    return;
  }
  // A repository-scope run never runs past the project-scope stage that
  // follows its block - the lead is what runs that stage. `until` lets a
  // caller that already knows the block's end (startRepoBlock, recovery) say
  // so explicitly; every other caller (a human answering a gate, a follow-up,
  // rerunFromStage) just calls execute() as it always has, and gets the right
  // boundary anyway because it falls out of the same formula.
  const stopAt = until ?? (run.scope === 'repo' ? blockEnd(wf, fromStage) : wf.stages.length);

  if (
    run.scope === 'project' &&
    wf.stages[fromStage]?.scope === 'project' &&
    (getStages(run)[fromStage]?.retarget_repos?.length ?? 0) > 0
  ) {
    // A project-scope stage's check sent one or more repositories back to
    // redo their part instead of re-briefing this stage's own agent
    // (checks.ts's `repo` findings, retarget.ts's retargetBlock). Nothing may
    // run this stage again until every named repository's child reaches it -
    // settleRetarget (called from childSettled once that child settles) is
    // what clears this and resumes it. Checked here, before anything async,
    // so a caller that reaches this stage synchronously (recovery re-entering
    // every active run in one loop, without awaiting each) sees the flag
    // exactly as it stood when this call started, never a value a
    // concurrently settling child raced ahead to clear first.
    return;
  }

  if (run.scope === 'project') {
    // The lead has no repository or worktree of its own - it works in the
    // task workspace, opened (or reopened; idempotent) before any stage of it
    // runs, in place of the repo/base-branch/ensureWorktree preamble below.
    const leadRun = run;
    await openWorkspace(leadRun.task_id, {
      userId: leadRun.started_by ?? null,
      onNote: text => emitRunEvent(leadRun, { type: 'note', text }),
    });
  } else {
    const repo = one<RepoRow>('SELECT * FROM repos WHERE id = ?', run.repo_id);
    if (!repo) {
      markRunFailed(runId, 'repo no longer exists');
      return;
    }

    if (!run.base_branch) {
      update('runs', runId, { base_branch: await gitops.resolveBaseBranch(repo.path, repo.default_branch) });
      run = getRun(runId)!;
    }
    if (!fs.existsSync(path.join(run.worktree, '.git'))) {
      const note = await refreshBaseForWorktree(repo.path, run.base_branch!, run.project_id, run.started_by ?? null);
      if (note) emitRunEvent(run, { type: 'note', text: note });
    }
    const mode = await gitops.ensureWorktree(repo.path, run.worktree, run.branch, run.base_branch!);
    if (mode === 'created')
      emitRunEvent(run, { type: 'note', text: `Worktree created on branch ${run.branch} (base ${run.base_branch})` });
    // The video workspace's junction, kit and theme (videoWorkspace.ts); never
    // while reattaching, since a stage is already working in that tree.
    if (!attach) prepareVideoWorktree(run, repo);
  }

  let ctx = resumeCtx;
  let att = attach;
  for (let i = fromStage; i < stopAt; i++) {
    run = getRun(runId)!;
    // A person passed this stage over while the run was still working its way
    // towards it (stageControl.ts's skipStage, docs/task-chat-plan.md). Skipping
    // a stage the run has not reached only marks it; this is where the loop
    // honours that mark, whether the skip happened a moment ago or before the
    // last restart.
    if (getStages(run)[i]?.status === 'skipped') continue;
    // docs/product-tasks-plan.md, Phase 5c: the stage just before this one
    // decided the task is an umbrella instead of a fan-out target - whether
    // this iteration is a fresh execute() call resuming past that stage's own
    // human gate, or the same call falling straight through an auto one, the
    // lead never runs stage i (or anything after it): it spawns the
    // subtasks now and concludes instead. subtasksFromMarker already dropped
    // whatever the stage named with no title, so nothing here needs to.
    if (run.scope === 'project' && i > 0 && (wf.stages[i - 1]?.scope ?? 'repo') === 'project') {
      const proposal = getStages(run)[i - 1]?.subtasks;
      if (proposal?.length) {
        spawnSubtasksAndConclude(run, i - 1, proposal);
        return;
      }
    }
    if (!att && budgetGuard(run, wf, i)) return;
    // Anything a human queued against this run since the last stage ended. This is
    // the only safe moment to act on it: no agent is holding the worktree, so the
    // run can be rewound to its planning stage without pulling the rug on one.
    // Not while reattaching after a restart - that stage is already in flight.
    if (!att) {
      const { restartFrom, held } = drainInterventions(runId, wf, i);
      // A message the stage in flight could not take live waited for exactly
      // this moment: expireRunMessages folded it into one of the interventions
      // just applied, so its bubble in the stage it was sent to stops saying it
      // is waiting for the boundary (messages.ts).
      noteBoundaryDelivery(run);
      if (restartFrom !== null && restartFrom < i) {
        i = restartFrom - 1; // the loop's i++ lands on restartFrom
        ctx = null;
        continue;
      }
      // Words typed into this stage while it was still pending (the per-stage
      // chat's held messages) are its first user turn: appended to a resume
      // this stage was already getting, and otherwise carried into its brief as
      // what the person said (see ResumeCtx.held in stage.ts).
      if (held) ctx = ctx ? { ...ctx, text: `${ctx.text}\n\n${held}` } : { text: held, held: true };
    }
    update('runs', runId, { stage_index: i });

    if (run.scope === 'project' && (wf.stages[i].scope ?? 'repo') !== 'project') {
      // A repository-scope stage on the lead starts (or resumes) a block of
      // child runs rather than running here - see startRepoBlock.
      await startRepoBlock(run, wf, i);
      return;
    }

    const result = await runStage(runId, wf, i, ctx, att);
    const { outcome, fullText, planQuestions: planQs = [], repos, retarget } = result;
    ctx = null;
    att = null;
    if (outcome === 'canceled' || outcome === 'waiting') return;
    if (outcome === 'retarget') {
      retargetBlock(run, wf, i, retarget!);
      return;
    }
    if (outcome === 'done' && run.scope === 'project') {
      // The lead just finished a project-scope stage itself - mirror its
      // done state onto every child's own copy of this same stage, or a
      // child's board strip would show it "pending" forever (see
      // mirrorLeadStage, state.ts).
      mirrorLeadStage(getRun(runId)!, i);
    }
    if (outcome === 'done' && run.scope === 'project' && repos?.length) {
      // The scope stage is where the task's repositories are decided - written
      // here, not by the stage layer, since only the lead's own loop knows
      // this run is the one that speaks for the whole task.
      setTaskRepos(run.task_id, repos, run.project_id);
    }
    // A proposal the stage said it cannot go on without parks the run here, in
    // front of the gate; answers.ts resumes it through the gate when it settles.
    if (outcome === 'done' && parkForProposal(getRun(runId)!, wf, i, fullText, planQs)) return;
    if (outcome === 'done' && wf.stages[i].gate !== 'auto') {
      if (openGate(runId, wf, i, fullText, planQs)) return;
    }
  }

  if (stopAt >= wf.stages.length) {
    if (run.scope === 'project') {
      // The umbrella check above never got an iteration to run in: the
      // decision was on the workflow's very last stage, and a human gate on
      // it (resumeAt(i + 1, ...) landing exactly on wf.stages.length) leaves
      // the loop nothing to enter at all. Checked once here, the same way,
      // before treating this as an ordinary conclusion.
      const lastIdx = wf.stages.length - 1;
      const lastProposal =
        lastIdx >= 0 && wf.stages[lastIdx]?.scope === 'project' ? getStages(run)[lastIdx]?.subtasks : undefined;
      if (lastProposal?.length) {
        spawnSubtasksAndConclude(run, lastIdx, lastProposal);
        return;
      }
      // The workflow's last stage was project-scope: the lead ran it itself
      // above, and every repository-scope block before it left its children
      // parked at this stage's index rather than finalized. Finalize each of
      // them now, in turn, then conclude once.
      const kids = many<RunRow>(
        `SELECT * FROM runs WHERE task_id = ? AND scope = 'repo' AND status = 'running' ORDER BY id`,
        run.task_id,
      );
      for (const c of kids) await finalize(c.id);
      concludeLead(run.id);
    } else {
      await finalize(runId);
    }
    return;
  }

  // A repository run stopped at a block boundary short of the workflow's end:
  // it has nothing further of its own to do until the lead walks past the
  // project-scope stage that follows. Record where it parked, drop it from the
  // live map (nothing is driving it right now - see startRepoBlock's own
  // "already active" check), and tell the lead.
  update('runs', runId, { stage_index: stopAt });
  activeRuns.delete(runId);
  childSettled(runId);
}

// Rerun one stage, and everything after it. Downstream stages always go too: a
// review that passed against an implementation that has just been replaced reads
// as a green tick for code that no longer exists, which is worse than no result.
//
// A stop parks its run as 'waiting' rather than ending it (stageControl.ts), and
// so does a gate, so "the task has an active run" is not on its own a reason to
// refuse: this run being the task's own active one is the normal state a rerun
// is asked for from. What may not be true is that something is still driving it
// - a stage in flight, or a loop still winding down from the stop that killed
// one - so those are what is actually checked.
export async function rerunFromStage(runId: number, stageIndex: number, userId: number | null): Promise<void> {
  const run = getRun(runId);
  if (!run) throw new HttpError(404, 'run not found');
  if (run.status === 'running') throw new HttpError(409, 'stop this run before rerunning a stage of it');
  const wf = parseJson<WorkflowDef | null>(run.workflow_def, null);
  if (!wf) throw new HttpError(400, 'this run has no usable workflow definition');
  if (!Number.isInteger(stageIndex) || stageIndex < 0 || stageIndex >= wf.stages.length) {
    throw new HttpError(400, 'that stage is not part of this run');
  }
  const active = getActiveRun(run.task_id);
  if (active && active.id !== runId) throw new HttpError(409, 'this task already has a run in progress');
  if (active) {
    if (getStages(run).some(s => s.status === 'running'))
      throw new HttpError(409, 'stop the stage that is still running before rerunning this run');
    // The loop that was driving it may still be returning from the stage it
    // just had killed; a second loop started on top of it would drive the same
    // stages twice (live.ts's runLoopSettled, the same wait a revise takes).
    await runLoopSettled(runId);
  }

  // Every question standing against a stage about to be wiped - the gate this
  // run is parked on included - describes a result that is being replaced, and
  // would otherwise keep asking a person for an answer the server would refuse.
  supersedeQuestionsOn(
    run,
    getStages(run)
      .slice(stageIndex)
      .map(s => s.id),
    userId,
  );
  resetStagesFrom(runId, stageIndex);
  update('runs', runId, {
    status: 'running',
    stage_index: stageIndex,
    error: null,
    finished_at: null,
    started_at: nowIso(),
  });
  update('tasks', run.task_id, { status: 'running', hold_run: 0, updated_at: nowIso() });
  activity(run.task_id, userId, 'stage_rerun', {
    run_id: runId,
    stage: wf.stages[stageIndex].id,
    also: wf.stages.slice(stageIndex + 1).map(s => s.title),
  });
  emitRunEvent(getRun(runId)!, { type: 'note', text: `Rerunning from "${wf.stages[stageIndex].title}".` });
  emitState({ project_id: run.project_id, task_id: run.task_id });
  execute(runId, stageIndex, null).catch((err: unknown) => markRunFailed(runId, errorMessage(err)));
}

// `opts.hold` distinguishes a human's "stop working on this" (cancelRun,
// stopAllProjectRuns) from every other reason a run gets aborted (budget guard,
// a rejected gate, a failed check, a declined retry - see answers.ts). Those
// other cases are still the human answering a question mid-run, but the answer
// is a judgement on that run's output, not an instruction to leave the task
// alone - the scheduler picking it straight back up is the point. Only a bare
// cancel means the human wants the machine queue to stop touching this task
// until they say otherwise, which is what hold_run (see scheduler.ts's kick)
// is for.
export function abortRun(runId: number, reason: string, opts: { hold?: boolean } = {}): void {
  const { hold = false } = opts;
  const run = getRun(runId);
  // Already settled: nothing to do. Without this guard, a lead's cascade below
  // and stopAllProjectRuns's own blanket loop can both reach the same child,
  // and the second call must not throw or reprocess an already-canceled run.
  if (!run || !['running', 'waiting'].includes(run.status)) return;
  // Belt and braces: the in-memory cancel handle, and the stage's stored pid in
  // case no handle exists (e.g. right around a restart) - killStageProcess
  // (stageControl.ts) is the same kill a stopped stage gets.
  killStageProcess(run, run.stage_index);
  forgetRun(runId);
  // Same as markRunFailed: the stages still ahead will never run, so nothing
  // held for them can ever be delivered (interventions.ts).
  expireHeldMessages(run);
  // A held task is otherwise silent - nothing runs, nothing fails, nothing
  // appears to happen. Folding the note into `reason` (rather than a new
  // field) puts it everywhere reason already goes unchanged: the run's error,
  // the task's own comment thread below, and the run_canceled event that
  // Transcript.tsx renders as "Run canceled ({reason})" - no new event type
  // needed for the person to see why the task stopped moving.
  const fullReason = hold ? `${reason}. Held after you canceled the run - start it again to resume.` : reason;
  update('runs', runId, { status: 'canceled', error: fullReason, finished_at: nowIso(), token: null });
  // Same rule as markRunFailed: a run that carries a resume_status was started
  // on work that was already finished, so aborting it hands the task back the
  // status it had rather than declaring it ready to be worked on again.
  const backTo = run.resume_status ?? 'ready';
  update(
    'tasks',
    run.task_id,
    hold ? { status: backTo, hold_run: 1, updated_at: nowIso() } : { status: backTo, updated_at: nowIso() },
  );
  insert('comments', {
    task_id: run.task_id,
    kind: 'friday',
    user_id: null,
    body: `Run #${runNumber(run)} ${reason}. The worktree and branch were kept.${hold ? ' Held after you canceled the run - start it again to resume.' : ''}`,
    created_at: nowIso(),
  });
  activity(run.task_id, null, 'run_canceled', { run_id: runId, reason: fullReason });
  const canceledTask = one<Pick<TaskRow, 'title'>>('SELECT title FROM tasks WHERE id = ?', run.task_id);
  emitRunEvent(run, {
    type: 'run_canceled',
    reason: fullReason,
    task_title: canceledTask?.title ?? null,
    started_by: run.started_by,
  });
  bus.emit('slots', { project_id: run.project_id });
  settleFollowUps(runId, false, run.task_id);
  // A human stopping a healthy run teaches nothing; an abort at a gate or after
  // a failure is a judgement on the work, and the stage failures before it are
  // already on record. Either way, settle so an incident-bearing run learns.
  try {
    if (/gate/.test(reason))
      learning.recordIncident(run, getStages(run)[run.stage_index]?.id ?? null, 'aborted', 0, reason);
    learning.settleRun(runId, false, { model: reflectionModel(run), emit: e => emitRunEvent(run, e) });
  } catch (err) {
    emitRunEvent(run, { type: 'note', text: `Learning skipped: ${truncate(errorMessage(err), 200)}` });
  }
  emitState({ project_id: run.project_id, task_id: run.task_id });
  if (run.scope === 'project') {
    // Cancelling the lead takes its children down with it - there is no point
    // letting a repository run keep working on a task whose scope stage was
    // just aborted. Same task, same cancel, so the hold decision carries down
    // unchanged - otherwise this second call's own default would flip hold_run
    // back to 0 right after the block above set it.
    const children = many<Pick<RunRow, 'id'>>(
      `SELECT id FROM runs WHERE task_id = ? AND scope = 'repo' AND status IN ('running','waiting')`,
      run.task_id,
    );
    for (const c of children) abortRun(c.id, reason, { hold });
  } else if (run.scope === 'repo') {
    // A child's own cancellation is a fact the lead has to hear about: it may
    // still be waiting on siblings of the same block.
    childSettled(runId);
  }
}

// A human sending a reviewed task back is the strongest signal the loop gets: the
// run "succeeded" and was still wrong. Their comment says why.
export function recordReopen(taskId: number, reason: string): void {
  const last = one<RunRow>(`SELECT * FROM runs WHERE task_id = ? AND status = 'done' ORDER BY id DESC LIMIT 1`, taskId);
  if (!last) return;
  const stageId = getStages(last).at(-1)?.id ?? null;
  learning.recordIncident(
    last,
    stageId,
    'reopened',
    0,
    reason || 'The human reopened the task after reviewing the result.',
  );
  learning.settleRun(last.id, false, { model: reflectionModel(last), emit: e => emitRunEvent(last, e) });
}

export function cancelRun(runId: number): void {
  const run = getRun(runId);
  if (!run || !['running', 'waiting'].includes(run.status)) throw new HttpError(400, 'run is not active');
  abortRun(runId, 'canceled by the human', { hold: true });
}

export function stopAllProjectRuns(projectId: number): number {
  const active = many<RunRow>(`SELECT * FROM runs WHERE project_id = ? AND status IN ('running','waiting')`, projectId);
  for (const r of active) abortRun(r.id, 'stopped by the human (stop all)', { hold: true });
  return active.length;
}
