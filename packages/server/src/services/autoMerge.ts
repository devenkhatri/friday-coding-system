import { one, many, insert, update, parseJson } from '../db.js';
import type { DecisionRow, TaskRow, ProjectRow } from '../db/rows.js';
import { log } from '../log.js';
import { emitState, taskScope } from '../sse.js';
import { nowIso, truncate, errorMessage } from '../util.js';
import type { WorkflowDef } from '../workflow-schema.js';
import * as gitops from './gitops.js';
import * as ghIdentity from './githubIdentity.js';
import * as push from './push.js';
import { featureParkNotice } from './featureShipped.js';
import * as evidence from './evidence.js';
import * as bulkMerge from './bulkMerge.js';
import * as runner from './runner.js';
import { isDriving } from './autopilot.js';
import { taskTarget } from './workflowTarget.js';
import { taskPrs, type TaskPr } from './repos.js';
import { callCounter } from './runner/counterCall.js';
import { emitRunEvent } from './runner/events.js';
import { getRun, getStages, type RunRow } from './runner/state.js';
import { budgetHit, noteMergeFailed } from './autopilotBreaker.js';
import { mergePrompt, parseMergeVerdict, type MergeVerdict } from './autoMergePrompt.js';

// Auto-merge (docs/autopilot-plan.md, Chunk C). When a project has auto_merge on
// and a task reaches Review (runner/finalize.ts's concludeTask calls onReview),
// Friday merges its pull request(s) itself - but only after two things: the
// mechanical conditions, which cost nothing, and a counter_merge verdict, which
// costs a call. The agent is never asked about work whose last check failed, that
// has no evidence, or whose pull request cannot be merged.
//
// It acts on any task of the project, whether or not Autopilot drives it: the
// switch is its own, and a person turns it on. Every decision is a `decisions`
// row of kind 'merge' - written pending before the agent is asked, so a restart
// finds it (recoverPendingMerges) - and shows on the task's timeline. A park
// leaves the task in Review with the reason for a person.
//
// The merge itself is bulkMerge.mergeTaskNow: the project's merge method, the
// per-repository order, the bounded merge_all conflict path, one merge per
// project at a time. A conflict it resolved is decided again on the resolved
// result; a second conflict stops there.

// Tasks this process is deciding, so a task that reaches Review twice quickly
// (a rerun) or a recovery pass never starts a second call for it.
const inFlight = new Set<number>();

function autoMergeOn(projectId: number): boolean {
  return !!one<Pick<ProjectRow, 'auto_merge'>>('SELECT auto_merge FROM projects WHERE id = ?', projectId)?.auto_merge;
}

export function onReview(taskId: number): void {
  const task = one<Pick<TaskRow, 'project_id' | 'status'>>('SELECT project_id, status FROM tasks WHERE id = ?', taskId);
  if (!task || task.status !== 'review' || !autoMergeOn(task.project_id) || inFlight.has(taskId)) return;
  // A video task has no pull request: it is finished by its cut, never merged, so there is
  // nothing to decide and no "no pull request" park to put in front of a person.
  if (taskTarget(taskId) === 'video') return;
  start(taskId);
}

// For tests: whether this process is still deciding the task.
export function isDeciding(taskId: number): boolean {
  return inFlight.has(taskId);
}

// Off the caller's stack: concludeTask is mid-way through settling the run.
function start(taskId: number): void {
  inFlight.add(taskId);
  setImmediate(() => {
    run(taskId)
      .catch((err: unknown) => {
        log.error(`Auto-merge of task ${taskId} failed: ${errorMessage(err)}`);
        const row = one<DecisionRow>(
          `SELECT * FROM decisions WHERE task_id = ? AND kind = 'merge' AND verdict = 'pending' ORDER BY id DESC LIMIT 1`,
          taskId,
        );
        const why = `Auto-merge failed: ${truncate(errorMessage(err), 300)}`;
        if (row) settle(row, { verdict: 'park', reasoning: why }, 0);
        else record(taskId, { verdict: 'park', reasoning: why });
      })
      .finally(() => inFlight.delete(taskId));
  });
}

// After a restart: a merge decision whose call was cut short is asked again,
// unless the task has moved on or auto-merge was switched off meanwhile.
export function recoverPendingMerges(): void {
  const rows = many<DecisionRow>(`SELECT * FROM decisions WHERE kind = 'merge' AND verdict = 'pending' ORDER BY id`);
  for (const row of rows) {
    const task = one<Pick<TaskRow, 'status' | 'project_id'>>(
      'SELECT status, project_id FROM tasks WHERE id = ?',
      row.task_id,
    );
    if (task?.status === 'review' && autoMergeOn(task.project_id)) {
      if (!inFlight.has(row.task_id)) start(row.task_id);
    } else {
      settle(
        row,
        { verdict: 'park', reasoning: 'The task moved on, or auto-merge was switched off, before this was decided.' },
        0,
      );
    }
  }
}

async function run(taskId: number): Promise<void> {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) return;
  const first = await decide(taskId, false);
  if (first.verdict !== 'merge') return;

  // The second look, after a conflict was resolved: recorded as its own row.
  let parkedOnResolved = false;
  const item = await bulkMerge.mergeTaskNow(task.project_id, task.created_by, taskId, {
    label: 'Auto-merge',
    via: 'auto-merge',
    silent: true,
    afterResolve: async () => {
      const second = await decide(taskId, true);
      if (second.verdict === 'merge') return null;
      parkedOnResolved = true;
      return second.reasoning;
    },
  });
  if (item.status === 'merged') return;
  if (parkedOnResolved) {
    noteMergeFailed(
      taskId,
      'it was left in Review after a conflict was resolved, and the second look did not clear it',
    );
    return;
  }
  const why = `The merge did not go through: ${item.error ?? 'unknown reason'}`;
  record(taskId, { verdict: 'park', reasoning: why });
  noteMergeFailed(taskId, why);
}

// One decision: mechanical conditions first (no agent, no cost), then the agent.
async function decide(taskId: number, resolvedConflict: boolean): Promise<MergeVerdict> {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId)!;
  const stop = (reason: string): MergeVerdict => {
    const v: MergeVerdict = { verdict: 'park', reasoning: reason };
    record(taskId, v);
    return v;
  };
  if (task.status !== 'review') return stop('The task is no longer in Review.');
  if (!autoMergeOn(task.project_id)) return stop('Auto-merge was switched off before this was decided.');

  // A driven task's feature past its turn or hour cap gets no more automatic calls.
  const over = isDriving(task) ? budgetHit(taskId) : null;
  if (over) return stop(over);

  const prs = taskPrs(taskId, task.project_id);
  if (!prs.length) return stop('This task has no pull request to merge, so it is left in Review.');
  const identity = await ghIdentity.writeIdentity(task.project_id, task.created_by).catch(() => null);
  const why = await unmet(task, prs, identity?.token ?? null, resolvedConflict);
  if (why) return stop(why);

  // The runs come with their worktrees in place, so the agent can read them.
  const runs: RunRow[] = [];
  for (const pr of prs) {
    const r = await runner.ensureTaskWorktree(taskId, pr.repo_id);
    if (r) runs.push(r);
  }
  if (runs.length !== prs.length) return stop('A worktree for the pull request could not be opened to review it.');

  const row = pendingRow(task, runs[0].id);
  emitRunEvent(runs[0], {
    type: 'note',
    text: "Auto-merge: the counter agent is deciding whether to merge this task in the person's place.",
  });
  const res = await callCounter({
    run: runs[0],
    agent: 'counter_merge',
    prompt: await mergePrompt({ task, prs, runs, resolvedConflict }),
    stageId: 'merge',
    tag: `merge-d${row.id}`,
  });
  let verdict: MergeVerdict = res.ok
    ? parseMergeVerdict(res.text)
    : {
        verdict: 'park',
        reasoning: `The counter agent could not decide: ${truncate(res.error ?? 'its session failed', 300)}`,
      };
  // The world may have moved while it thought: a person merged or moved the
  // task, or switched auto-merge off. Theirs stands; the agent's is a park.
  const fresh = one<Pick<TaskRow, 'status'>>('SELECT status FROM tasks WHERE id = ?', taskId);
  if (verdict.verdict === 'merge' && (fresh?.status !== 'review' || !autoMergeOn(task.project_id))) {
    verdict = {
      verdict: 'park',
      reasoning: 'Someone moved the task, or auto-merge was switched off, before the counter agent decided.',
    };
  }
  settle(row, verdict, res.costUsd);
  return verdict;
}

// The conditions a merge needs before the agent is asked: the reason the first
// one fails, or null. A conflicting pull request is not one of them - that is
// what the conflict path is for - except after it was resolved once already.
async function unmet(task: TaskRow, prs: TaskPr[], token: string | null, resolved: boolean): Promise<string | null> {
  const latest = many<RunRow>(
    `SELECT r.* FROM runs r JOIN (SELECT repo_id, MAX(id) AS mid FROM runs WHERE task_id = ? AND pr_url IS NOT NULL GROUP BY repo_id) l ON l.mid = r.id`,
    task.id,
  );
  for (const r of latest) {
    const lastDef = parseJson<WorkflowDef | null>(r.workflow_def, null)?.stages.at(-1);
    if (!lastDef?.check) continue;
    const rounds = (getStages(r).find(s => s.id === lastDef.id)?.rounds ?? []).filter(x => x.verdict !== 'skipped');
    if (rounds.at(-1)?.verdict !== 'pass') {
      return `The last stage's check ("${lastDef.title}") did not pass, so the task is left in Review for a person.`;
    }
  }
  const sets = evidence.listSets(task.id);
  const files = one(
    `SELECT 1 FROM attachments WHERE owner_kind = 'task' AND owner_id = ? AND kind = 'evidence'`,
    task.id,
  );
  if (!sets.length && !files) return 'No evidence is attached to this task, so it is left in Review for a person.';
  if (sets.length && sets[0].status !== 'passed') {
    return `The newest evidence recording ${sets[0].status === 'failed' ? 'failed' : 'errored'}, so the task is left in Review for a person.`;
  }
  for (const pr of prs) {
    const state = await gitops.prState(pr.repo_path, pr.pr_url, token);
    if (state?.state === 'CLOSED') {
      return `The pull request ${pr.pr_url} is closed, so the task is left in Review for a person.`;
    }
    const info = await gitops.prMergeable(pr.repo_path, pr.pr_url, token);
    if (!info && !state) {
      return `GitHub could not be reached for ${pr.pr_url}, so the task is left in Review for a person.`;
    }
    if (resolved && info?.mergeable === 'CONFLICTING') {
      return `The pull request ${pr.pr_url} still conflicts after the conflict was resolved, so the task is left in Review for a person.`;
    }
  }
  return null;
}

function newRow(task: Pick<TaskRow, 'id' | 'project_id'>, runId: number | null): DecisionRow {
  const id = insert('decisions', {
    project_id: task.project_id,
    task_id: task.id,
    run_id: runId,
    question_id: null,
    stage_id: 'merge',
    kind: 'merge',
    verdict: 'pending',
    answer: null,
    reasoning: '',
    cost_usd: 0,
    created_at: nowIso(),
    decided_at: null,
  });
  return one<DecisionRow>('SELECT * FROM decisions WHERE id = ?', id)!;
}

// The pending row for a task, or a fresh one: one at a time, so a recovery pass
// reuses the row the interrupted call left.
function pendingRow(task: TaskRow, runId: number): DecisionRow {
  return (
    one<DecisionRow>(
      `SELECT * FROM decisions WHERE task_id = ? AND kind = 'merge' AND verdict = 'pending' ORDER BY id DESC LIMIT 1`,
      task.id,
    ) ?? newRow(task, runId)
  );
}

// A decision made without the agent (a condition unmet, a merge that failed).
function record(taskId: number, v: MergeVerdict): void {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) return;
  const runId = one<Pick<RunRow, 'id'>>('SELECT id FROM runs WHERE task_id = ? ORDER BY id DESC LIMIT 1', taskId)?.id;
  settle(newRow(task, runId ?? null), v, 0);
}

// Writes the verdict onto the row, the task's activity and, for a park, tells
// the project the task is waiting on a person.
function settle(d: DecisionRow, v: MergeVerdict, costUsd: number): void {
  update('decisions', d.id, { verdict: v.verdict, reasoning: v.reasoning, cost_usd: costUsd, decided_at: nowIso() });
  runner.activity(d.task_id, null, 'autopilot_decided', {
    decision_id: d.id,
    kind: 'merge',
    verdict: v.verdict,
    reasoning: truncate(v.reasoning, 600),
  });
  const run = d.run_id != null ? getRun(d.run_id) : null;
  if (run) {
    emitRunEvent(run, {
      type: 'note',
      text: `Auto-merge ${v.verdict === 'merge' ? 'decided to merge' : 'left the task in Review'}: ${truncate(v.reasoning, 500)}`,
    });
  }
  if (v.verdict === 'park') {
    const t = one<Pick<TaskRow, 'title' | 'project_id'>>('SELECT title, project_id FROM tasks WHERE id = ?', d.task_id);
    if (t) {
      const feature = featureParkNotice(d.task_id, v.reasoning);
      push.notifyProject(t.project_id, {
        title: feature?.title ?? `Friday needs you · #${d.task_id} ${truncate(t.title, 40)}`,
        body: feature?.body ?? `Auto-merge left this in Review: ${truncate(v.reasoning, 200)}`,
        url: `/projects/${t.project_id}/board?task=${d.task_id}`,
        tag: `task-${d.task_id}`,
      });
    }
  }
  emitState(taskScope(d.task_id));
}
