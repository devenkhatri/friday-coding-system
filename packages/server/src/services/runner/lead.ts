import { one, many, insert, update, parseJson } from '../../db.js';
import type { TaskRow, WorkflowRow, TaskActivityRow } from '../../db/rows.js';
import { type WorkflowDef } from '../../workflow-schema.js';
import { emitState } from '../../sse.js';
import { errorMessage, slug, nowIso } from '../../util.js';
import { taskNumber, taskRepos } from '../tasks.js';
import { activity, getRun, getStages, initStages, mirrorLeadStage, saveStages, type RunRow } from './state.js';
import { emitRunEvent } from './events.js';
import { activeRuns, forgetRun } from './live.js';
import { openWorkspace, workspaceDir, workspaceLayout, type Workspace } from './workspace.js';
import { concludeTask } from './finalize.js';
import { execute, markRunFailed } from './lifecycle.js';
import { expireHeldMessages } from './interventions.js';
import { orderRepoWaves, readyPending, blockSummary, repoNameFor, type CycleEdge } from './leadOrder.js';
import { settleRetarget } from './retarget.js';

// ---------- the lead and its children ----------
//
// docs/product-tasks-plan.md, Phase 2d: a workflow with a project-scope stage
// runs as one lead rather than one run per repository. The lead runs every
// project-scope stage itself, in the task workspace (workspace.ts); a
// repository-scope stage instead starts a "block" of child runs - one per
// repository, each a repo-scope run exactly like today's, confined to the
// stages between this project-scope stage and the next (or the workflow's
// end) - and the lead parks at the block's first stage while they work.
//
// This module and lifecycle.ts reference each other on purpose, the same way
// lifecycle.ts and followups.ts already do: execute() delegates a
// repository-scope stage on the lead to startRepoBlock here, and a child
// settling (in execute(), markRunFailed, or abortRun) calls back into
// childSettled here, which itself calls back into execute()/markRunFailed on
// the lead. Both sides are hoisted function declarations, so the cycle is
// inert at module-initialization time and only exists where the recursion
// really does.

// The lead run of a product task: one row per task rather than one per
// repository, scoped to the whole project. It has no repository of its own -
// its working directory is the task workspace, opened lazily the first time
// execute() runs a project-scope stage on it - and its branch name is
// informational only, following the same slug rule as a single-repository
// run's.
// `repoIds` is what the task would have started with had it not had a lead
// (today's start precedence, resolved in services/startTask.ts); the scope
// stage decides the task's real repositories, but a workflow that opens with a
// repository-scope stage - or a scope stage that names nothing - needs
// something to fall back to, so it is recorded now and read back by
// startRepoBlock's fallbackRepoIds.
export function startLeadRun(
  task: TaskRow,
  wfRow: WorkflowRow,
  wf: WorkflowDef,
  repoIds: number[],
  userId: number | null,
): RunRow {
  const num = taskNumber(task.project_id, task.id);
  const taskSlug = slug(task.title);
  const dir = workspaceDir(task);
  const runId = insert('runs', {
    task_id: task.id,
    project_id: task.project_id,
    repo_id: null,
    scope: 'project',
    workspace: dir,
    workflow_id: wfRow.id,
    workflow_name: wf.name,
    workflow_def: JSON.stringify(wf),
    status: 'running',
    stage_index: 0,
    stages: JSON.stringify(initStages(wf)),
    branch: `friday/${num}-${taskSlug}`,
    // runs.worktree is NOT NULL; the workspace directory is the honest value
    // for a run that has no single worktree of its own.
    worktree: dir,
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
  const lead = getRun(runId)!;
  activity(task.id, userId, 'lead_started', { repo_ids: repoIds });
  update('tasks', task.id, { status: 'running', hold_run: 0, updated_at: nowIso() });
  activity(task.id, userId, 'run_started', { run_ids: [runId], workflow: wf.name, auto: userId == null });
  emitRunEvent(lead, { type: 'run_started', workflow: wf.name, branch: lead.branch, input: task.description ?? null });
  emitState({ project_id: task.project_id, task_id: task.id });
  execute(lead.id, 0, null).catch((err: unknown) => markRunFailed(lead.id, errorMessage(err)));
  return lead;
}

// The index of the next project-scope stage strictly after i, or the end of
// the workflow - a repository-scope block always runs between two of these
// (or between one and the workflow's end), so this is the one formula that
// says where a block starts and stops, on the lead and on its children alike.
export function blockEnd(wf: WorkflowDef, i: number): number {
  for (let k = i + 1; k < wf.stages.length; k++) {
    if (wf.stages[k].scope === 'project') return k;
  }
  return wf.stages.length;
}

// The repositories to fan out to when a repository-scope block is created for
// the first time: whatever the task currently lists (set by a project-scope
// stage's own `repos`, or by a person attaching one explicitly), else whatever
// this lead was started with - recorded durably on `lead_started` at creation
// time, since a workflow that opens with a repository-scope stage (or a scope
// stage gated on a human who takes a while to answer) may not reach here until
// well after this process, and possibly this server, restarted.
function fallbackRepoIds(taskId: number): number[] {
  const attached = taskRepos(taskId);
  if (attached.length) return attached;
  const started = one<Pick<TaskActivityRow, 'data'>>(
    `SELECT data FROM task_activity WHERE task_id = ? AND type = 'lead_started' ORDER BY id DESC LIMIT 1`,
    taskId,
  );
  return started ? (parseJson<{ repo_ids?: number[] }>(started.data, {}).repo_ids ?? []) : [];
}

function repoNamesFor(ids: (number | null)[]): string[] {
  return ids.map(repoNameFor);
}

function cycleNoteText(edge: CycleEdge): string {
  return `${repoNameFor(edge.from)} and ${repoNameFor(edge.to)} consume each other; starting both without waiting on that edge.`;
}

// Marks the block's stages running with a summary naming who runs now and,
// while anyone is still held back by a `consumes` edge, who waits for it -
// and records the pending list on the block's first stage, the one place
// startRepoBlock and childSettled read it back from, restart or not.
function markLeadBlockState(leadId: number, i: number, j: number, running: RunRow[], pending: number[]): void {
  const stages = getStages(getRun(leadId)!);
  const runningNow = running.filter(c => c.status === 'running' || c.status === 'waiting');
  const summary = blockSummary(repoNamesFor(runningNow.map(c => c.repo_id)), repoNamesFor(pending));
  for (let k = i; k < j; k++) stages[k] = { ...stages[k], status: 'running', summary };
  stages[i] = { ...stages[i], pending_repos: pending.length ? pending : undefined };
  saveStages(leadId, stages);
}

// One child run per repository, copying the workflow and pre-marking every
// stage before i done - the lead already ran them - so the child's own stage
// array reads as a continuation of the same task rather than a fresh start.
function createChildRuns(lead: RunRow, wf: WorkflowDef, i: number, repoIds: number[], ws: Workspace): RunRow[] {
  const leadStages = getStages(lead);
  const children: RunRow[] = [];
  for (const repoId of repoIds) {
    const wsRepo = ws.repos.find(r => r.repo_id === repoId);
    // A reference repository - or one no longer in the project - has no
    // worktree of its own and is never a fan-out target.
    if (!wsRepo?.worktree) continue;
    const stages = initStages(wf);
    for (let k = 0; k < i; k++) {
      stages[k] = { ...stages[k], status: 'done', summary: leadStages[k]?.summary || 'Handled by the project stage' };
    }
    const runId = insert('runs', {
      task_id: lead.task_id,
      project_id: lead.project_id,
      repo_id: repoId,
      scope: 'repo',
      workspace: null,
      workflow_id: lead.workflow_id,
      workflow_name: wf.name,
      workflow_def: lead.workflow_def,
      status: 'running',
      stage_index: i,
      stages: JSON.stringify(stages),
      // A task with a lead has no separate per-repository worktrees - git
      // allows one worktree per branch, and the workspace already made one
      // for this repository on this exact branch.
      branch: wsRepo.branch!,
      worktree: wsRepo.worktree,
      base_branch: wsRepo.base_branch,
      pr_url: null,
      cost_usd: 0,
      error: null,
      started_by: lead.started_by,
      started_at: nowIso(),
      finished_at: null,
      input: lead.input,
    });
    // Deliberately not registered in activeRuns here - startRepoBlock's own
    // "not already active" check right below must see a freshly created child
    // as not yet active, or it would never call execute() on it at all;
    // execute() registers it the moment that call actually happens, the same
    // as it does for a run reattached after a restart.
    children.push(getRun(runId)!);
  }
  if (children.length) {
    activity(lead.task_id, lead.started_by, 'run_started', {
      run_ids: children.map(c => c.id),
      workflow: wf.name,
      auto: lead.started_by == null,
    });
    for (const c of children)
      emitRunEvent(c, { type: 'run_started', workflow: wf.name, branch: c.branch, input: c.input });
    emitState({ project_id: lead.project_id, task_id: lead.task_id });
  }
  return children;
}

// A repository-scope stage on the lead: find (or create) the block's
// children, launch whichever wave is ready now, and return without ever
// awaiting them - the model is the lead parks at this stage's index while its
// children run beside it, and childSettled is what carries the task forward,
// wave by wave, until they have all settled.
export async function startRepoBlock(lead: RunRow, wf: WorkflowDef, i: number): Promise<void> {
  const j = blockEnd(wf, i);
  const existingPending = getStages(lead)[i]?.pending_repos ?? [];

  let children = many<RunRow>(
    `SELECT * FROM runs WHERE task_id = ? AND scope = 'repo' AND status IN ('running','waiting') ORDER BY id`,
    lead.task_id,
  );
  let pending = existingPending;

  if (!children.length && !existingPending.length) {
    // A block that has never started for this stage: decide its full set of
    // repositories and split it into the wave that can start right away
    // (docs/product-tasks-plan.md, Phase 4a's `consumes` order) and the rest,
    // which wait on an edge to one of them.
    const repoIds = fallbackRepoIds(lead.task_id);
    if (!repoIds.length) {
      markRunFailed(lead.id, 'the scope stage named no repository');
      return;
    }
    const ws = await openWorkspace(lead.task_id, {
      userId: lead.started_by ?? null,
      onNote: text => emitRunEvent(lead, { type: 'note', text }),
    });
    const order = orderRepoWaves(repoIds);
    for (const edge of order.cycleEdges) emitRunEvent(lead, { type: 'note', text: cycleNoteText(edge) });
    children = createChildRuns(lead, wf, i, order.ready, ws);
    pending = order.pending;
    if (!children.length && !pending.length) {
      markRunFailed(lead.id, 'the scope stage named no repository');
      return;
    }
  }

  markLeadBlockState(lead.id, i, j, children, pending);

  // Nothing currently active is short of the block's end - a restart landed
  // exactly between the children settling and the lead acting on it, whether
  // or not a later wave is still pending. Route through childSettled instead
  // of duplicating its "launch the next ready wave, else judge the block
  // done" logic here; it re-derives everything from the database, so any
  // existing row for this block works as the anchor that hands it the task.
  if (!children.length || children.every(c => c.stage_index >= j)) {
    const anchor =
      children[0] ??
      one<Pick<RunRow, 'id'>>(
        `SELECT id FROM runs WHERE task_id = ? AND scope = 'repo' AND stage_index >= ? ORDER BY id DESC LIMIT 1`,
        lead.task_id,
        i,
      );
    if (anchor) {
      childSettled(anchor.id);
      return;
    }
  }
  for (const c of children) {
    if (c.stage_index >= j || activeRuns.has(c.id)) continue;
    execute(c.id, i, null, null, j).catch((err: unknown) => markRunFailed(c.id, errorMessage(err)));
  }
}

// The lead's own conclusion: it has no repository, so it never commits or
// opens a PR - the PRs it reports are its children's, gathered here. Shared by
// childSettled (the workflow's last stage was repository-scope) and
// execute() (the workflow's last stage was project-scope, so every child was
// finalized just before this was called).
// The PR list and the merge order come from concludeTask itself, which reads every
// PR of the task in dependency order; the lead adds nothing of its own.
export function concludeLead(leadId: number): void {
  const lead = getRun(leadId)!;
  mirrorLeadStage(lead, lead.stage_index);
  forgetRun(leadId);
  // Same as an ordinary run finishing (finalize.ts): nothing held for a stage
  // the lead never reached can be delivered now.
  expireHeldMessages(lead);
  update('runs', leadId, { status: 'done', finished_at: nowIso() });
  concludeTask(leadId, [], false);
}

// Called whenever a repository run of a lead-driven task settles - reaches a
// block boundary, fails, or is canceled. Re-reads the lead and the block's
// children fresh every time (SQLite calls here are synchronous), so two
// children settling at once still only acts once: the second call finds
// nothing left to do, either because the first already moved the lead past
// this block or because the lead is no longer running at all.
export function childSettled(childId: number): void {
  const child = getRun(childId);
  if (!child) return;
  const lead = one<RunRow>(
    `SELECT * FROM runs WHERE task_id = ? AND scope = 'project' AND status = 'running' ORDER BY id DESC LIMIT 1`,
    child.task_id,
  );
  if (!lead) return;
  const wf = parseJson<WorkflowDef | null>(lead.workflow_def, null);
  if (!wf) return;
  const i = lead.stage_index;
  if ((wf.stages[i]?.scope ?? 'repo') === 'project') {
    // The lead is not parked at a repository block at all - it is either
    // mid-retarget (a check round on this project-scope stage sent this very
    // child back around instead of re-briefing the stage's own agent; see
    // retarget.ts) or has already finished, in which case settleRetarget is a
    // no-op since nothing at this index names a retarget to wait on.
    settleRetarget(lead, wf, i);
    return;
  }
  const j = blockEnd(wf, i);
  const blockKids = many<RunRow>(
    `SELECT * FROM runs WHERE task_id = ? AND scope = 'repo' AND stage_index >= ? ORDER BY id`,
    child.task_id,
    i,
  );
  if (!blockKids.length) return;
  if (blockKids.some(c => (c.status === 'running' || c.status === 'waiting') && c.stage_index < j)) return; // not every child has settled yet

  const failedChild = blockKids.find(c => c.status === 'failed' || c.status === 'canceled');
  if (failedChild) {
    // A repository others wait on failing or being canceled fails the block
    // outright - a repository still pending never got a run row at all, so
    // it is simply never created; nothing more to drain.
    const stageTitle = wf.stages[Math.min(failedChild.stage_index, wf.stages.length - 1)]?.title ?? wf.stages[i].title;
    const verb = failedChild.status === 'canceled' ? 'was canceled' : 'failed';
    markRunFailed(lead.id, `repository ${repoNameFor(failedChild.repo_id)} ${verb} at stage "${stageTitle}"`);
    return;
  }

  // Every currently active child of this block has settled - before judging
  // whether the whole block is done, launch any repository still waiting on
  // a `consumes` edge whose dependencies are now all satisfied. A sibling
  // reaching the block's end is exactly the event that can start a later
  // wave, so this runs on every settle, not only when the block first started.
  let pending = getStages(lead)[i]?.pending_repos ?? [];
  if (pending.length) {
    const settledIds = new Set<number>(
      blockKids.filter(c => (c.status === 'done' || c.stage_index >= j) && c.repo_id != null).map(c => c.repo_id!),
    );
    const fullRepoIds = [
      ...new Set<number>([...blockKids.filter(c => c.repo_id != null).map(c => c.repo_id!), ...pending]),
    ];
    const ready = readyPending(fullRepoIds, pending, settledIds);
    if (ready.length) {
      // workspaceLayout reads the same paths openWorkspace already created
      // when this block first started - every repository of the project got
      // a worktree then, this one included, so nothing here needs to touch
      // git again.
      const ws = workspaceLayout(lead.task_id);
      const launched = createChildRuns(lead, wf, i, ready, ws);
      pending = pending.filter(id => !ready.includes(id));
      markLeadBlockState(lead.id, i, j, [...blockKids, ...launched], pending);
      if (launched.length) {
        for (const c of launched)
          execute(c.id, i, null, null, j).catch((err: unknown) => markRunFailed(c.id, errorMessage(err)));
        return; // new children are now running; the block is not done yet
      }
      // Every newly-ready repository turned out to have no worktree of its
      // own (createChildRuns's own "reference or removed" skip) - they were
      // dropped from pending just above, exactly as though they had never
      // been named, and the block's completion below is judged on what
      // remains rather than waiting forever on repositories that will never
      // launch.
    }
  }
  if (pending.length) return; // still waiting on an unsettled dependency

  const names = blockKids.map(c => repoNameFor(c.repo_id));
  const stages = getStages(lead);
  for (let k = i; k < j; k++) stages[k] = { ...stages[k], status: 'done', summary: `Done in ${names.join(', ')}` };
  saveStages(lead.id, stages);

  if (j >= wf.stages.length) {
    concludeLead(lead.id);
  } else {
    execute(lead.id, j, null).catch((err: unknown) => markRunFailed(lead.id, errorMessage(err)));
  }
}
