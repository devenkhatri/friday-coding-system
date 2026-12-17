import fs from 'node:fs';
import { one, many, insert, update, parseJson } from '../../db.js';
import type { TaskRow, RepoRow, FollowupRow } from '../../db/rows.js';
import * as gitops from '../gitops.js';
import * as ghIdentity from '../githubIdentity.js';
import * as taskUpdates from '../taskUpdates.js';
import { type WorkflowDef } from '../../workflow-schema.js';
import type { WorkflowTarget } from '@friday/shared';
import { targetOf } from '../workflowTarget.js';
import { bus, emitState, taskScope } from '../../sse.js';
import { nowIso, truncate, HttpError, errorMessage } from '../../util.js';
import { activity, getActiveRun, getRun, initStages, type RunRow } from './state.js';
import { emitRunEvent } from './events.js';
import { activeRuns } from './live.js';
import { execute, markRunFailed } from './lifecycle.js';

// ---------- follow-ups: small changes without a full rerun ----------
//
// "Change that color, then we're done" should not cost a plan/implement/test
// cycle. A follow-up is a single lightweight revise session in the task's
// existing worktree and branch: applies immediately when the task is idle
// (review/failed/done), queues while a run is active, and the finalize step
// pushes to the same branch so the existing PR just gains a commit.
//
// See the note in lifecycle.ts on why these two modules reference each other.

// The exact text the "Fix conflicts" button sends (mirrors FIX_CONFLICTS_INSTRUCTION
// in packages/web/src/api.ts). Matched here so only that follow-up pays for pulling
// the base branch from origin before its revise session starts - other follow-ups
// never touch the base branch, so a stale local copy of it costs them nothing.
const FIX_CONFLICTS_INSTRUCTION =
  'This branch has merge conflicts with its base branch. Merge the latest base branch into this branch and resolve every conflict, keeping the intent of both sides. Then run the cheapest relevant check (typecheck, build, or the tests around the conflicted files) to confirm the resolution holds. Change nothing else.';

// `reverify`: once the change has applied, re-record the branch's flows so the
// reviewer sees the revised build the way they saw the first (services/reverify.ts
// listens for the 'followup_applied' event this raises).
export async function requestFollowUp(
  taskId: number,
  userId: number,
  instruction: string,
  opts: { reverify?: boolean } = {},
): Promise<{ queued: boolean }> {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) throw new HttpError(404, 'task not found');
  instruction = String(instruction ?? '').trim();
  if (!instruction) throw new HttpError(400, 'describe the change first');
  const lastWithTree = one<RunRow>(
    `SELECT * FROM runs WHERE task_id = ? AND worktree IS NOT NULL ORDER BY id DESC LIMIT 1`,
    taskId,
  );
  if (!lastWithTree) throw new HttpError(400, 'no run to build on yet; start the task with a workflow first');
  insert('followups', {
    task_id: taskId,
    instruction,
    status: 'pending',
    run_id: null,
    reverify: opts.reverify ? 1 : 0,
    created_by: userId,
    created_at: nowIso(),
    finished_at: null,
  });
  taskUpdates.addUpdate(taskId, instruction, 'followup', { userId });
  activity(taskId, userId, 'followup_requested', { instruction: truncate(instruction, 200) });
  emitState({ project_id: task.project_id, task_id: taskId });
  const outcome = await maybeStartFollowUps(taskId);
  // The follow-up row and the ticket comment already record what happened; the
  // person who pressed the button hears it as an error rather than as "queued".
  if (outcome === 'nothing-to-revise') {
    throw new HttpError(
      400,
      'the branch this task worked on is gone, so there is nothing to revise; rerun the task instead',
    );
  }
  if (outcome === 'base-pull-failed') {
    throw new HttpError(
      400,
      "could not pull the base branch from origin, so conflicts were not resolved; check the repo's GitHub connection and try again",
    );
  }
  return { queued: outcome !== 'started' };
}

export function listFollowUps(taskId: number): (FollowupRow & { user_name: string | null })[] {
  return many<FollowupRow & { user_name: string | null }>(
    `SELECT f.*, u.name AS user_name FROM followups f LEFT JOIN users u ON u.id = f.created_by WHERE f.task_id = ? ORDER BY f.id`,
    taskId,
  );
}

// Approving a task removes its worktree, but the branch it was working on stays,
// so a small fix on a finished task revives the checkout instead of being refused.
// Only a branch (or repo) that is genuinely gone leaves nothing to build on.
async function ensureFollowUpWorktree(last: RunRow): Promise<boolean> {
  if (fs.existsSync(last.worktree)) return true;
  const repo = one<RepoRow>('SELECT * FROM repos WHERE id = ?', last.repo_id);
  if (!repo) return false;
  try {
    if (!(await gitops.branchExists(repo.path, last.branch))) return false;
    const base = last.base_branch ?? (await gitops.defaultBranch(repo.path));
    await gitops.ensureWorktree(repo.path, last.worktree, last.branch, base);
    return true;
  } catch {
    return false;
  }
}

// A task's latest worktree, revived if approval (or cleanup) already removed
// it - the same revival a follow-up gets, exposed for Merge All's conflict
// resolution, which needs a real checkout to run `git merge` and an agent in.
//
// docs/product-tasks-plan.md, Phase 4c: a task with more than one pull
// request (a multi-repo task, or the children of a lead) has more than one
// run, and the newest overall is not necessarily the one for the repository a
// caller cares about - so a caller that knows which repository it means
// passes `repoId` and gets that repository's own newest run back, rather
// than whichever repository happened to run last. Either way, a project-scope
// lead run is never a candidate: it has no repo_id of its own to match, and
// its `branch` column is informational only (lead.ts's startLeadRun), not a
// branch anyone should revive and push to.
export async function ensureTaskWorktree(taskId: number, repoId?: number): Promise<RunRow | null> {
  const last =
    repoId != null
      ? one<RunRow>(
          `SELECT * FROM runs WHERE task_id = ? AND repo_id = ? AND worktree IS NOT NULL ORDER BY id DESC LIMIT 1`,
          taskId,
          repoId,
        )
      : one<RunRow>(
          `SELECT * FROM runs WHERE task_id = ? AND repo_id IS NOT NULL AND worktree IS NOT NULL ORDER BY id DESC LIMIT 1`,
          taskId,
        );
  if (!last) return null;
  return (await ensureFollowUpWorktree(last)) ? last : null;
}

// Start a revise run for every pending follow-up, if the task is idle: "started"
// when one is now running, "waiting" when there is nothing to do or a run is in
// the way, "nothing-to-revise" when the work this task did no longer exists,
// "base-pull-failed" when a fix-conflicts follow-up couldn't refresh the base
// branch it needs to resolve against.
type FollowUpStart = 'started' | 'waiting' | 'nothing-to-revise' | 'base-pull-failed';

// The exact ask the board's "Fix conflicts" button files (FIX_CONFLICTS_INSTRUCTION
// in web/src/api.ts) - matched by phrase rather than exact string so a small
// wording edit on either side doesn't silently break detection.
const FIX_CONFLICTS_RE = /merge conflicts with its base branch/i;

function failPendingFollowUps(taskId: number, pending: FollowupRow[], body: string): void {
  for (const f of pending) update('followups', f.id, { status: 'failed', finished_at: nowIso() });
  insert('comments', { task_id: taskId, kind: 'friday', user_id: null, body, created_at: nowIso() });
  emitState(taskScope(taskId));
}

// "Fix conflicts" tells the agent to merge the base branch in, so the base
// branch it sees locally has to be what origin has right now - otherwise the
// resolution is against history nobody shares. Every other follow-up leaves
// the base branch alone, so only this one pays for the fetch.
async function refreshBaseForFixConflicts(task: TaskRow, last: RunRow, pending: FollowupRow[]): Promise<boolean> {
  if (!last.base_branch || !pending.some(f => f.instruction === FIX_CONFLICTS_INSTRUCTION)) return true;
  const repo = one<RepoRow>('SELECT * FROM repos WHERE id = ?', last.repo_id);
  if (!repo || !(await gitops.hasRemote(repo.path))) return true;
  try {
    // readIdentity wants a userId; a follow-up with no author (created_by null,
    // e.g. from the scheduler) simply matches no github_connections row, same as
    // writeIdentity treats a null userId elsewhere.
    const identity = await ghIdentity.readIdentity(task.project_id, pending[0].created_by as number);
    await gitops.refreshBaseBranch(repo.path, last.base_branch, identity.token);
    return true;
  } catch (err) {
    failPendingFollowUps(
      task.id,
      pending,
      `Follow-up could not start: pulling the base branch from origin failed (${truncate(errorMessage(err), 300)}). Fix the connection and try again.`,
    );
    return false;
  }
}

// A base-branch merge is not a small revision: do the mechanical part (the
// merge itself, and finding what it conflicts on) here in code, instead of
// asking the agent to spend its whole turn budget on `git merge` and
// re-discovering the conflicted files by hand (see followUpConflicts.test.ts).
async function mergeBaseForFixConflicts(
  task: TaskRow,
  last: RunRow,
  pending: FollowupRow[],
  stagePrompt: string,
): Promise<{ stagePrompt: string; maxTurns: number }> {
  let maxTurns = 60;
  if (!pending.some(f => FIX_CONFLICTS_RE.test(String(f.instruction))) || !last.base_branch)
    return { stagePrompt, maxTurns };
  // Never block starting the follow-up on identity lookup trouble (gh CLI
  // unreachable, account logged out); the machine's own git identity is a
  // fine fallback for a merge commit, same as commitAuthor() elsewhere.
  const author = await ghIdentity
    .writeIdentity(task.project_id, pending[0].created_by ?? null)
    .then(ghIdentity.authorFor, () => null)
    .catch(() => null);
  const merged = await gitops.mergeBranch(
    last.worktree,
    last.base_branch,
    `Merge ${last.base_branch} into ${last.branch}`,
    author,
  );
  if (merged.ok) {
    stagePrompt = [
      `Git already merged ${last.base_branch} into this branch cleanly; there is nothing to resolve.`,
      stagePrompt,
    ].join('\n\n');
  } else if (merged.conflicts.length) {
    stagePrompt = [
      `Git has already merged ${last.base_branch} into this branch and left it with conflicts in:`,
      merged.conflicts.map(f => `- ${f}`).join('\n'),
      'Resolve every conflict by understanding the intent of both sides and keeping both behaviors working together. Never resolve a conflict by discarding one side wholesale.',
      'Then "git add" the resolved files and conclude the merge with "git commit --no-edit".',
      'Run the cheapest relevant check (typecheck, build, or the tests around the conflicted files) to confirm the resolution holds.',
    ].join('\n\n');
    maxTurns = 100;
  }
  // Neither branch: the merge itself failed for a reason other than
  // conflicts (an unclean worktree, say). Fall back to asking the agent to
  // run the merge, same as before this fix existed.
  return { stagePrompt, maxTurns };
}

// What a video follow-up adds to its revise stage: every change to a video is
// a new cut (docs/video-plan.md, Sub-project 2, "Follow-ups"), shown the same
// way Produce's was. Its budget matches Produce's in seed-workflows/video.yaml.
const VIDEO_REVISE = [
  'This is a video workspace: README.md is the contract for src/cut.json. Keep storyboard.md in step with any scene the change alters.',
  'When the change is in, run npm run check until it passes, then re-render with npm run render in the foreground, which refreshes out/video.mp4, the stills and out/manifest.json.',
  'Friday shows the cut that is in out/ when you finish, and only that one, so the cut the person asked for must be the last thing rendered into out/ itself. For another format render it with npm run render -- --format 9:16 (or --format 1:1), and for a variant of the cut with --cut <file>; never render into another folder, which Friday does not show. The cut it replaces is already kept as its own evidence set.',
  'End with the same evidence item Produce ends with: {"dir": "out", "manifest": "manifest.json", "title": "<the headline>"}. A change without a new out/video.mp4 is not done.',
].join('\n\n');
const VIDEO_REVISE_TURNS = 120;
const VIDEO_REVISE_TIMEOUT_MIN = 60;

// The one-stage workflow a follow-up run executes. A follow-up never opens a
// pull request the original workflow opted out of - e.g. "Verify Task Branch"
// only checks out and verifies a branch somebody else owns, so a follow-up on
// that task must leave its PR alone the same way the original run did. A
// follow-up on a video keeps the video target, so its worktree is prepared the
// same way and its revise stage re-renders the cut.
function followUpWorkflow(
  stagePrompt: string,
  maxTurns: number,
  pr: 'auto' | 'skip',
  target: WorkflowTarget,
): WorkflowDef {
  const video = target === 'video';
  return {
    name: 'Follow-up',
    description: 'Small revisions on completed work, no full rerun.',
    ...(video ? { target } : {}),
    stages: [
      {
        id: 'revise',
        title: 'Revise',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'],
        gate: 'auto',
        retry: 1,
        maxTurns: video ? VIDEO_REVISE_TURNS : maxTurns,
        timeoutMin: video ? VIDEO_REVISE_TIMEOUT_MIN : 20,
        prompt: video ? `${stagePrompt}\n\n${VIDEO_REVISE}` : stagePrompt,
        ...(video ? { rung: 'build' as const } : {}),
      },
    ],
    finalize: { commit: true, pr },
    reflection: false,
  };
}

export async function maybeStartFollowUps(taskId: number): Promise<FollowUpStart> {
  if (getActiveRun(taskId)) return 'waiting';
  const pending = many<FollowupRow>(
    `SELECT * FROM followups WHERE task_id = ? AND status = 'pending' ORDER BY id`,
    taskId,
  );
  if (!pending.length) return 'waiting';
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId)!;
  const last = one<RunRow>(
    `SELECT * FROM runs WHERE task_id = ? AND worktree IS NOT NULL ORDER BY id DESC LIMIT 1`,
    taskId,
  );
  if (!last || !(await ensureFollowUpWorktree(last))) {
    failPendingFollowUps(
      taskId,
      pending,
      'Follow-up could not start: the branch this task worked on is gone, so there is nothing to revise. Rerun the task instead.',
    );
    return 'nothing-to-revise';
  }

  if (!(await refreshBaseForFixConflicts(task, last, pending))) return 'base-pull-failed';

  const list = pending.map((f, i) => `${i + 1}. ${f.instruction}`).join('\n');
  const basePrompt = [
    'The work on this branch is already complete and reviewed. Apply ONLY the small follow-up changes below; touch nothing else.',
    list,
    'Keep each change minimal and in the existing style. If a fast check exists (typecheck, quick test, build), run the cheapest one relevant to your change. Do not revisit or redo the original task.',
  ].join('\n\n');
  const { stagePrompt, maxTurns } = await mergeBaseForFixConflicts(task, last, pending, basePrompt);

  // The workflow the task ran last, not a fresh default - a follow-up revises
  // what that run produced, so it must honor the same finalize.pr decision.
  // So must it keep the target: a follow-up on a video re-renders the cut.
  const prior = parseJson<WorkflowDef>(last.workflow_def, {} as WorkflowDef);
  const wf = followUpWorkflow(stagePrompt, maxTurns, prior.finalize?.pr === 'skip' ? 'skip' : 'auto', targetOf(prior));

  const stages = initStages(wf);
  const runId = insert('runs', {
    task_id: task.id,
    project_id: task.project_id,
    repo_id: last.repo_id,
    workflow_id: null,
    workflow_name: wf.name,
    workflow_def: JSON.stringify(wf),
    status: 'running',
    stage_index: 0,
    stages: JSON.stringify(stages),
    branch: last.branch,
    worktree: last.worktree,
    base_branch: last.base_branch,
    pr_url: null,
    cost_usd: 0,
    error: null,
    started_by: pending[0].created_by,
    started_at: nowIso(),
    finished_at: null,
    input: list,
  });
  for (const f of pending) update('followups', f.id, { status: 'applying', run_id: runId });
  update('tasks', task.id, { status: 'running', updated_at: nowIso() });
  activeRuns.set(runId, { cancel: null, canceled: false });
  const run = getRun(runId)!;
  activity(task.id, null, 'run_started', { run_id: runId, workflow: wf.name, followup: true });
  emitRunEvent(run, { type: 'run_started', workflow: wf.name, branch: run.branch, input: list });
  // What each person typed shows in the Revise stage's chat like any message
  // they send (buildStageThread.ts): the instruction is the brief, but a chat
  // that starts with the agent's reply and none of the ask reads as a lost one.
  for (const f of pending) {
    const who =
      f.created_by != null ? one<{ name: string }>('SELECT name FROM users WHERE id = ?', f.created_by) : null;
    emitRunEvent(run, {
      type: 'human',
      key: `followup-${f.id}`,
      who: who?.name ?? 'You',
      text: f.instruction,
      stage: 'revise',
    });
  }
  emitState({ project_id: run.project_id, task_id: run.task_id });
  execute(runId, 0, null).catch((err: unknown) => markRunFailed(runId, errorMessage(err)));
  return 'started';
}

// Called when any run reaches a terminal state: settle its follow-up rows and
// chain anything that queued up in the meantime.
export function settleFollowUps(runId: number, success: boolean, taskId: number): void {
  const rows = many<Pick<FollowupRow, 'id' | 'reverify' | 'created_by'>>(
    `SELECT id, reverify, created_by FROM followups WHERE run_id = ?`,
    runId,
  );
  for (const r of rows) update('followups', r.id, { status: success ? 'applied' : 'failed', finished_at: nowIso() });
  const wantsReverify = rows.find(r => r.reverify);
  if (success && wantsReverify)
    bus.emit('followup_applied', {
      task_id: taskId,
      run_id: runId,
      user_id: wantsReverify.created_by ?? null,
      reverify: true,
    });
  setTimeout(() => {
    maybeStartFollowUps(taskId).catch(() => {
      /* chained start is best effort */
    });
  }, 500);
}

export async function cleanupTaskWorktree(taskId: number): Promise<void> {
  const runs = many<RunRow>('SELECT * FROM runs WHERE task_id = ?', taskId);
  for (const r of runs) {
    if (['running', 'waiting'].includes(r.status) || !r.worktree) continue;
    const repo = one<RepoRow>('SELECT * FROM repos WHERE id = ?', r.repo_id);
    if (!repo) continue;
    // Parallel stages (retired) left a worktree per role beside the task's own;
    // one may still be on disk from a run made before they went.
    for (const role of ['implementer', 'verifier', 'test-writer']) {
      const dir = `${r.worktree}--${role}`;
      if (fs.existsSync(dir)) await gitops.removeWorktree(repo.path, dir);
    }
    if (fs.existsSync(r.worktree)) await gitops.removeWorktree(repo.path, r.worktree);
  }
}
