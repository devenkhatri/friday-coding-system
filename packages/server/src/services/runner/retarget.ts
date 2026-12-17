import { one, many, update } from '../../db.js';
import type { RepoRow } from '../../db/rows.js';
import { type WorkflowDef } from '../../workflow-schema.js';
import { errorMessage } from '../../util.js';
import { getRun, getStages, mirrorLeadStage, saveStages, type Finding, type RunRow } from './state.js';
import { emitRunEvent } from './events.js';
import { findingsText } from './checks.js';
import { namesJoin, repoNameFor } from './leadOrder.js';
import { execute, markRunFailed } from './lifecycle.js';

// ---------- sending a repository's block back around ----------
//
// docs/product-tasks-plan.md, Phase 4b: a project-scope stage's judge can name
// a specific repository in a finding (checks.ts's `Finding.repo`); when that
// repository has a live child run under this task, its block is sent back to
// redo its part instead of re-briefing the project-scope stage's own agent.
// stage.ts detects the match (matchRetargetGroups) and ends the stage with a
// `retarget` outcome; lifecycle.ts's execute() hands that outcome to
// retargetBlock below, which reverts the named children and starts them
// again; childSettled (lead.ts) calls settleRetarget once a repository
// reaches this stage's index again, which is what resumes the stage.
//
// This module and lifecycle.ts reference each other on purpose, the same way
// lead.ts and lifecycle.ts already do: execute() delegates a `retarget`
// outcome to retargetBlock here, and a retargeted child settling calls back
// into childSettled (lead.ts), which calls settleRetarget here, which calls
// back into execute()/markRunFailed on the lead. Both sides are hoisted
// function declarations, so the cycle is inert at module-initialization time
// and only exists where the recursion really does.

export interface RetargetGroup {
  repoId: number;
  repoName: string;
  findings: Finding[];
  // The repository's own run under this task - already resolved here so
  // retargetBlock never has to look it up a second time.
  child: RunRow;
}

// Matches a failed judge's findings, by repository name, against a live child
// run of this task. checks.ts parses whatever name the judge wrote into a
// finding's `repo` without validating it, so an unknown name, or one this
// task never fanned out to, simply matches nothing here - which is what
// leaves it to today's "briefs this stage's own agent" path instead.
export function matchRetargetGroups(projectId: number, taskId: number, findings: Finding[]): RetargetGroup[] {
  const named = findings.filter((f): f is Finding & { repo: string } => !!f.repo?.trim());
  if (!named.length) return [];
  const repos = many<Pick<RepoRow, 'id' | 'name'>>('SELECT id, name FROM repos WHERE project_id = ?', projectId);
  const byName = new Map(repos.map(r => [r.name.toLowerCase(), r]));
  const groups = new Map<number, RetargetGroup>();
  for (const f of named) {
    const repo = byName.get(f.repo.trim().toLowerCase());
    if (!repo) continue; // not a repository this project actually has
    const child = one<RunRow>(
      `SELECT * FROM runs WHERE task_id = ? AND scope = 'repo' AND repo_id = ? ORDER BY id DESC LIMIT 1`,
      taskId,
      repo.id,
    );
    if (!child) continue; // a real repository, but this task never fanned out to it
    const g = groups.get(repo.id) ?? { repoId: repo.id, repoName: repo.name, findings: [], child };
    g.findings.push(f);
    groups.set(repo.id, g);
  }
  return [...groups.values()];
}

// The dual of lead.ts's blockEnd: the index of the first repository-scope
// stage after the nearest project-scope stage before i, or 0 when there is
// none - the same "one formula" for where a block starts as blockEnd is for
// where it stops. Needed only here, to know how far back a retargeted
// repository's redo has to reach.
function blockStart(wf: WorkflowDef, i: number): number {
  for (let k = i - 1; k >= 0; k--) {
    if (wf.stages[k].scope === 'project') return k + 1;
  }
  return 0;
}

// The same framing a failed check gives its own worker today
// (checks.ts's runJudgeCheck), aimed at the repository's own agent instead of
// the project-scope stage that reviewed it.
function retargetBrief(verifyStageTitle: string, round: number, rounds: number, findings: Finding[]): string {
  const list = findingsText(findings);
  return [
    `An independent judge reviewed "${verifyStageTitle}" across every repository and found problems in this repository's part of it (round ${round} of ${rounds}).`,
    list ? `Findings:\n${list}` : '',
    'Fix the root cause of every finding, then end with FRIDAY_STAGE_RESULT.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

// stage.ts's `retarget` outcome, acted on: the lead's own stage i sits
// `pending` again, naming the repositories it is waiting on, and each named
// child is rewound to the block's start and resumed with that repository's
// findings as its next brief. Children not named are left running exactly
// where they are.
export function retargetBlock(
  lead: RunRow,
  wf: WorkflowDef,
  i: number,
  retarget: { groups: RetargetGroup[]; round: number; rounds: number },
): void {
  const { groups, round, rounds } = retarget;
  const p = blockStart(wf, i);
  const names = groups.map(g => g.repoName);

  const stages = getStages(getRun(lead.id)!);
  stages[i] = {
    ...stages[i],
    status: 'pending',
    summary: `Sent back to ${namesJoin(names)}`,
    retarget_repos: groups.map(g => g.repoId),
  };
  saveStages(lead.id, stages);
  // The stage just went back to 'pending' while it waits on the named
  // repositories - mirrored onto every child (not only the named ones), so a
  // child's own board strip agrees with the lead's while the retarget is in
  // flight, the same as it does once the stage first went 'done'.
  mirrorLeadStage(getRun(lead.id)!, i);
  emitRunEvent(lead, {
    type: 'note',
    text: `Sending ${namesJoin(names)} back to redo "${wf.stages[p]?.title ?? 'its part'}" with the judge's findings.`,
  });

  for (const g of groups) {
    const childStages = getStages(g.child);
    for (let k = p; k < i; k++) childStages[k] = { ...childStages[k], status: 'pending' };
    saveStages(g.child.id, childStages);
    update('runs', g.child.id, { stage_index: p });
    const brief = retargetBrief(wf.stages[i].title, round, rounds, g.findings);
    execute(g.child.id, p, { text: brief }, null, i).catch((err: unknown) =>
      markRunFailed(g.child.id, errorMessage(err)),
    );
  }
}

// childSettled's (lead.ts) counterpart for a project-scope stage: a check
// round sent one or more repositories back instead of re-briefing this
// stage's own agent (retargetBlock above). The stage sits `pending` at i,
// naming which repositories it is waiting on in `retarget_repos`; this
// notices they have all reached this index again - or failed - and carries
// the lead forward exactly as an ordinary block completing does, except that
// what comes next is a fresh attempt at this same stage rather than the next
// one.
export function settleRetarget(lead: RunRow, wf: WorkflowDef, i: number): void {
  const stage = getStages(lead)[i];
  const repoIds = stage?.retarget_repos ?? [];
  if (!repoIds.length) return; // this project stage is not waiting on a retarget

  const placeholders = repoIds.map(() => '?').join(',');
  const kids = many<RunRow>(
    `SELECT * FROM runs WHERE task_id = ? AND scope = 'repo' AND repo_id IN (${placeholders}) ORDER BY id DESC`,
    lead.task_id,
    ...repoIds,
  );
  // One row per named repository - its most recent child, in case a
  // repository somehow ended up with more than one run across the task's
  // life; only the latest is the one this retarget round sent back.
  const latest = new Map<number, RunRow>();
  for (const k of kids) if (k.repo_id != null && !latest.has(k.repo_id)) latest.set(k.repo_id, k);
  const named = repoIds.map(id => latest.get(id)).filter((r): r is RunRow => !!r);

  const failed = named.find(c => c.status === 'failed' || c.status === 'canceled');
  if (failed) {
    const stageTitle = wf.stages[Math.min(failed.stage_index, wf.stages.length - 1)]?.title ?? wf.stages[i].title;
    const verb = failed.status === 'canceled' ? 'was canceled' : 'failed';
    markRunFailed(lead.id, `repository ${repoNameFor(failed.repo_id)} ${verb} at stage "${stageTitle}"`);
    return;
  }
  if (named.some(c => (c.status === 'running' || c.status === 'waiting') && c.stage_index < i)) return; // still redoing its part

  const stages = getStages(getRun(lead.id)!);
  stages[i] = { ...stages[i], retarget_repos: undefined };
  saveStages(lead.id, stages);
  execute(lead.id, i, null).catch((err: unknown) => markRunFailed(lead.id, errorMessage(err)));
}
