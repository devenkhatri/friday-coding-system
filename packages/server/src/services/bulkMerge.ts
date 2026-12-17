import path from 'node:path';
import { one, many, insert, update } from '../db.js';
import { chargeTurns } from './usage.js';
import type { TaskRow, ProjectRow } from '../db/rows.js';
import * as gitops from './gitops.js';
import * as ghIdentity from './githubIdentity.js';
import * as runner from './runner.js';
import * as prWatch from './pr-watch.js';
import { runClaude } from './claude.js';
import { runAs } from './builtinAgents.js';
import { taskPrs, type TaskPr } from './repos.js';
import { RUNS_DIR } from '../env.js';
import { nowIso } from '../util.js';
import { emitState, taskScope } from '../sse.js';
import { getStages, type RunRow } from './runner/state.js';
import { toMergeMethod, type MergeMethod } from '@friday/shared';

// Merge All: the Review column merges every task's PR itself, one at a time, in
// board order. A clean PR just merges; a conflicted one gets the base branch
// merged into the task's worktree and a bounded agent session to resolve it,
// mirroring what "Fix conflicts" does by hand but without waiting for a human.
// One job runs per project at a time; its state lives here in memory (like
// runner's activeRuns) and rides the board's existing SSE refresh rather than
// its own polling endpoint.
//
// docs/product-tasks-plan.md, Phase 4c: a task can carry more than one PR (the
// children of a lead, or a plain multi-repo task), so one item here can stand
// for several pull requests - merged one after another, in repos.taskPrs'
// merge order, stopping at the first one this item cannot get past.

export type BulkMergeStatus = 'pending' | 'merging' | 'resolving' | 'merged' | 'failed';

export interface BulkMergeItem {
  task_id: number;
  title: string;
  status: BulkMergeStatus;
  error: string | null;
  // The task's repositories, in the order their PRs merge (repos.mergeOrder's
  // dependency order on repos.consumes) - set only once there is more than
  // one, so there is an order worth stating; absent for the common
  // single-repository task.
  repos?: string[];
}

export interface BulkMergeJob {
  status: 'running' | 'done';
  items: BulkMergeItem[];
  started_at: string;
  finished_at: string | null;
}

// repos.taskPrs' order, named, once a task actually has more than one PR to
// order - undefined (not an empty or single-element list) otherwise, so the
// panel can tell "nothing to state" from "state it".
function orderedRepoNames(taskId: number, projectId: number): string[] | undefined {
  const prs = taskPrs(taskId, projectId);
  return prs.length > 1 ? prs.map(p => p.repo_name) : undefined;
}

const jobs = new Map<number, BulkMergeJob>();

// One merge runs per project at a time, whichever way it was asked for: a
// Merge All job's items and an auto-merge (services/autoMerge.ts) queue on the
// same chain, so two merges never race for the same base branch.
const locks = new Map<number, Promise<unknown>>();

export function withProjectLock<T>(projectId: number, fn: () => Promise<T>): Promise<T> {
  const run = (locks.get(projectId) ?? Promise.resolve()).then(fn, fn);
  const tail = run.catch(() => undefined);
  locks.set(projectId, tail);
  void tail.then(() => {
    if (locks.get(projectId) === tail) locks.delete(projectId);
  });
  return run;
}

// What differs when a task is merged for auto-merge rather than by Merge All:
// the words it uses, whether a failure is written up here (auto-merge records
// its own decision instead), and a second look after a resolved conflict.
export interface MergeOptions {
  label: string;
  via: string;
  silent?: boolean;
  // Called after a conflict was resolved and pushed, before the merge is tried
  // again. A string stops the merge with that as the reason.
  afterResolve?: () => Promise<string | null>;
}
const MERGE_ALL: MergeOptions = { label: 'Merge All', via: 'merge-all' };

// Merges one task's pull request(s) now, on the project's chain, and reports the
// item's outcome. The caller has already decided it should be merged.
export async function mergeTaskNow(
  projectId: number,
  userId: number | null,
  taskId: number,
  opts: MergeOptions,
): Promise<BulkMergeItem> {
  const title = one<Pick<TaskRow, 'title'>>('SELECT title FROM tasks WHERE id = ?', taskId)?.title ?? '';
  const item: BulkMergeItem = { task_id: taskId, title, status: 'pending', error: null };
  await withProjectLock(projectId, () => mergeOne(projectId, userId, item, opts));
  return item;
}

export function jobFor(projectId: number): BulkMergeJob | null {
  return jobs.get(projectId) ?? null;
}

// Starts a run if none is active for this project; a second press while one is
// already going just hands back its current progress instead of doubling up.
// taskIds scopes the run to exactly the Review tasks the board had on screen
// when the button was pressed - the board applies its own assignee/label
// filters before it ever reaches here, so this must never silently widen back
// out to every Review task or a filtered view's confirmation would undersell
// what actually gets merged.
export function startMergeAll(projectId: number, userId: number, taskIds?: number[] | null): BulkMergeJob {
  const existing = jobs.get(projectId);
  if (existing?.status === 'running') return existing;

  const rows =
    taskIds && taskIds.length
      ? many<{ task_id: number; title: string }>(
          `SELECT id AS task_id, title FROM tasks WHERE project_id = ? AND status = 'review' AND id IN (${taskIds.map(() => '?').join(',')}) ORDER BY position`,
          projectId,
          ...taskIds,
        )
      : many<{ task_id: number; title: string }>(
          `SELECT id AS task_id, title FROM tasks WHERE project_id = ? AND status = 'review' ORDER BY position`,
          projectId,
        );
  const job: BulkMergeJob = {
    status: 'running',
    items: rows.map(r => ({
      task_id: r.task_id,
      title: r.title,
      status: 'pending',
      error: null,
      // Known up front, before merging even starts, so the panel can state
      // the order for every queued task rather than only the one in flight.
      repos: orderedRepoNames(r.task_id, projectId),
    })),
    started_at: nowIso(),
    finished_at: null,
  };
  jobs.set(projectId, job);
  emitState({ project_id: projectId });
  runJob(projectId, userId, job).catch(() => {
    job.status = 'done';
    job.finished_at = nowIso();
    emitState({ project_id: projectId });
  });
  return job;
}

async function runJob(projectId: number, userId: number, job: BulkMergeJob): Promise<void> {
  for (const item of job.items) {
    await withProjectLock(projectId, () => mergeOne(projectId, userId, item, MERGE_ALL));
    emitState({ project_id: projectId });
  }
  job.status = 'done';
  job.finished_at = nowIso();
  emitState({ project_id: projectId });
}

async function mergeOne(
  projectId: number,
  userId: number | null,
  item: BulkMergeItem,
  opts: MergeOptions,
): Promise<void> {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', item.task_id);
  if (!task || task.status !== 'review') {
    item.status = 'failed';
    item.error = 'no longer in review';
    return;
  }

  const prs = taskPrs(item.task_id, projectId);
  if (!prs.length) {
    item.status = 'failed';
    item.error = 'no pull request found for this task';
    return;
  }
  item.repos = prs.length > 1 ? prs.map(p => p.repo_name) : undefined;

  const method = toMergeMethod(
    one<Pick<ProjectRow, 'merge_method'>>('SELECT merge_method FROM projects WHERE id = ?', projectId)?.merge_method,
  );
  const identity = await ghIdentity.writeIdentity(projectId, userId).catch(() => null);
  const token = identity?.token ?? null;
  // A single-repository task's error keeps the plain wording it always had;
  // naming the repository only earns its place once there is more than one
  // PR for a person to tell apart.
  const prefix = (name: string): string => (prs.length > 1 ? `${name}: ` : '');

  for (const pr of prs) {
    item.status = 'merging';
    emitState({ project_id: projectId, task_id: item.task_id });

    let outcome = await tryMerge(pr, token, method, task);
    if (!outcome.ok && outcome.conflicted) {
      item.status = 'resolving';
      emitState({ project_id: projectId, task_id: item.task_id });
      const resolved = await resolveConflict(item.task_id, pr, token, identity);
      if (!resolved) {
        fail(
          item,
          task,
          pr.pr_url,
          userId,
          `${prefix(pr.repo_name)}could not resolve the merge conflict automatically; use "Fix conflicts" to resolve it by hand`,
          opts,
        );
        return;
      }
      // The resolved branch is what would land, so a caller that decides can look
      // again before it does; a second conflict below is not resolved again.
      const stop = opts.afterResolve ? await opts.afterResolve() : null;
      if (stop) {
        fail(item, task, pr.pr_url, userId, `${prefix(pr.repo_name)}${stop}`, opts);
        return;
      }
      outcome = await tryMerge(pr, token, method, task);
    }

    if (!outcome.ok) {
      fail(item, task, pr.pr_url, userId, `${prefix(pr.repo_name)}${outcome.error ?? 'merge failed'}`, opts);
      return;
    }
  }

  item.status = 'merged';
  await prWatch.settleMerged(
    { task_id: item.task_id, title: task.title, project_id: projectId, pr_url: prs[prs.length - 1].pr_url },
    opts.via,
  );
}

function fail(
  item: BulkMergeItem,
  task: TaskRow,
  prUrl: string,
  userId: number | null,
  reason: string,
  opts: MergeOptions,
): void {
  item.status = 'failed';
  item.error = reason;
  if (opts.silent) {
    emitState(taskScope(item.task_id));
    return;
  }
  runner.activity(item.task_id, userId, 'bulk_merge_failed', { url: prUrl, reason });
  insert('comments', {
    task_id: item.task_id,
    kind: 'friday',
    user_id: null,
    body: `${opts.label} could not merge ${prUrl}: ${reason}`,
    created_at: nowIso(),
  });
  emitState(taskScope(item.task_id));
}

// Attempts the merge on GitHub itself. Checks mergeability first so a real
// conflict is never mistaken for (or by) some other reason `gh pr merge` fails,
// like a blocked check.
async function tryMerge(
  pr: TaskPr,
  token: string | null,
  method: MergeMethod,
  task: TaskRow,
): Promise<{ ok: boolean; conflicted?: boolean; error?: string }> {
  const { repo_path: repoPath, pr_url: url } = pr;
  const state = await gitops.prState(repoPath, url, token);
  if (state?.state === 'MERGED') return { ok: true };

  const info = await gitops.prMergeable(repoPath, url, token);
  if (info?.mergeable === 'CONFLICTING') return { ok: false, conflicted: true };

  const res = await gitops.mergePr(repoPath, url, token, { method, ...squashMessage(task, pr) });
  if (res.ok) return { ok: true };

  // GitHub may not have finished computing mergeability on the first check;
  // a failed merge is the moment to ask again before reporting a generic error.
  const recheck = await gitops.prMergeable(repoPath, url, token);
  if (recheck?.mergeable === 'CONFLICTING') return { ok: false, conflicted: true };
  return { ok: false, error: res.error };
}

// The one commit a squash lands as: the task's title for the subject, and what
// each stage of the PR's own latest run reported for the body - the same lines
// the PR description carries under "Run summary". Empty when the run left none,
// which lets GitHub fall back to its own default body.
function squashMessage(task: TaskRow, pr: TaskPr): { subject: string; body: string } {
  const run = one<RunRow>(
    'SELECT * FROM runs WHERE task_id = ? AND repo_id = ? ORDER BY id DESC LIMIT 1',
    task.id,
    pr.repo_id,
  );
  const body = run
    ? getStages(run)
        .filter(s => s.summary)
        .map(s => `- ${s.title}: ${s.summary}`)
        .join('\n')
    : '';
  return { subject: task.title, body };
}

// Merges the PR's base branch into the task's own worktree, resolving whatever
// conflicts come up in one bounded session, then pushes so the PR on GitHub is
// clean to merge.
async function resolveConflict(
  taskId: number,
  pr: TaskPr,
  token: string | null,
  identity: ghIdentity.Identity | null,
): Promise<boolean> {
  // Passing pr.repo_id makes ensureTaskWorktree pick this PR's own repository's
  // newest run rather than the task's newest run overall, so a multi-repository
  // task's second (or third) PR gets resolved in its own worktree instead of
  // being refused (docs/product-tasks-plan.md, Phase 4c).
  const run = await runner.ensureTaskWorktree(taskId, pr.repo_id);
  if (!run) return false;

  await gitops.fetchOrigin(pr.repo_path, token).catch(() => {});
  const author = identity ? await ghIdentity.authorFor(identity) : null;
  const base = run.base_branch ?? (await gitops.defaultBranch(pr.repo_path));

  const merged = await gitops.mergeBranch(
    run.worktree,
    `origin/${base}`,
    `Merge ${base} to resolve the pull request's conflicts`,
    author,
  );
  if (!merged.ok) {
    const solved = await resolveWithAgent(taskId, run, merged.conflicts, author);
    if (!solved) return false;
  }

  try {
    await gitops.push(run.worktree, run.branch, token);
    return true;
  } catch {
    return false;
  }
}

async function resolveWithAgent(
  taskId: number,
  run: runner.RunRow,
  conflicts: string[],
  author: gitops.Author | null,
): Promise<boolean> {
  const prompt = [
    `You are Friday's merge reconciler. Merge All is merging this task's pull request on GitHub, but merging the base branch into the task's own branch first hit conflicts. Git left a conflicted merge in progress in this directory.`,
    `Conflicted files:\n${conflicts.map(f => `- ${f}`).join('\n')}`,
    'Resolve every conflict by understanding the intent of both sides and keeping both behaviors working together. Never resolve a conflict by discarding one side wholesale.',
    'The implementation side is authoritative on behavior: if a test contradicts it, keep the test but adjust it to the implemented behavior rather than changing the implementation here.',
    'Then "git add" the resolved files and conclude the merge with a commit. Touch nothing unrelated to the conflict.',
    'End your reply with a single line: FRIDAY_STAGE_RESULT {"status":"done","summary":"how you resolved each conflict"}',
  ].join('\n\n');

  const agent = runAs('merge_all');
  const handle = runClaude({
    cwd: run.worktree,
    prompt,
    outFile: path.join(RUNS_DIR, `merge-all-${taskId}-${run.id}-${Date.now()}.jsonl`),
    model: agent.model,
    effort: agent.effort,
    permissionMode: 'acceptEdits',
    allowedTools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'],
    maxTurns: 40,
    timeoutMs: 12 * 60 * 1000,
  });
  const res = await handle.promise;
  if (res.costUsd) update('runs', run.id, { cost_usd: (run.cost_usd ?? 0) + res.costUsd });
  chargeTurns(run.id, res.turns);

  if ((await gitops.conflictedFiles(run.worktree)).length) {
    await gitops.abortMerge(run.worktree);
    return false;
  }
  if (await gitops.mergeInProgress(run.worktree)) {
    try {
      await gitops.concludeMerge(run.worktree, author);
    } catch {
      await gitops.abortMerge(run.worktree);
      return false;
    }
  }
  return true;
}
