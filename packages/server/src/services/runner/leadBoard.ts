import { many } from '../../db.js';
import { isProductRepo } from '../repos.js';
import type { RunRow, RepoRow } from '../../db/rows.js';
import type { BoardLead, BoardLeadRepo, BoardLeadRepoState } from '@friday/shared';
import { taskRepos } from '../tasks.js';
import { orderRepoWaves } from './leadOrder.js';

// ---------- the run console's grouped lead card ----------
//
// docs/product-tasks-plan.md's lead/child split gives a product task one lead
// run (scope 'project') and one child run per repository; the board today
// shows all of them as separate strips. The grouped run-console card wants one
// row per repository under a single lead card instead, which is what
// `boardLeads` computes: for every active lead, the repositories the scope
// stage decided on (docs/product-tasks-plan.md, Phase 2d/4a), each carrying
// its own latest child run's state, in the same start order startRepoBlock and
// leadOrder.ts's `orderRepoWaves` already use.
//
// Pure read model over data routes/tasks.ts's board handler already loaded
// (or can load in one more query) - no writes, no run events. Kept out of the
// route itself per CLAUDE.md's "routes never hold domain logic" rule.

type ActiveRunLike = Pick<RunRow, 'id' | 'task_id' | 'scope' | 'stage_index' | 'stages' | 'status'>;

// The five states a repo-scope run actually reaches. A status this module has
// never seen (a future value, or a row written by hand) is not treated as any
// of them - it falls back to 'queued' below rather than guessing.
const CHILD_STATES: ReadonlySet<string> = new Set(['running', 'waiting', 'done', 'failed', 'canceled']);

function childState(status: string): BoardLeadRepoState {
  // Falling back to 'queued' rather than throwing keeps the board rendering
  // even if a run status this module does not recognize shows up - the row
  // just reads as not-yet-started instead of the whole card failing to load.
  return CHILD_STATES.has(status) ? (status as BoardLeadRepoState) : 'queued';
}

// The latest repo-scope run per repository, for one task - one query instead
// of one per repository, since a task's repo-run count is small but a project
// can have several leads active at once.
function latestChildByRepo(taskId: number): Map<number, Pick<RunRow, 'id' | 'status' | 'pr_url'>> {
  const rows = many<Pick<RunRow, 'id' | 'repo_id' | 'status' | 'pr_url'>>(
    `SELECT id, repo_id, status, pr_url FROM runs WHERE task_id = ? AND scope = 'repo' ORDER BY id`,
    taskId,
  );
  const byRepo = new Map<number, Pick<RunRow, 'id' | 'status' | 'pr_url'>>();
  // Ascending id order means the last write for a repo id in this loop is
  // always its latest run - a rerun or a later block's child overwrites the
  // one before it.
  for (const r of rows) if (r.repo_id != null) byRepo.set(r.repo_id, r);
  return byRepo;
}

function reposFor(
  taskId: number,
  projectId: number,
  reposById: Map<number, Pick<RepoRow, 'id' | 'name' | 'is_reference' | 'role'>>,
): BoardLeadRepo[] {
  const taskRepoIds = taskRepos(taskId).filter(id => reposById.has(id));
  if (!taskRepoIds.length) return [];

  const children = latestChildByRepo(taskId);
  const { ready, pending, deps } = orderRepoWaves(taskRepoIds);
  const isDone = (repoId: number): boolean => children.get(repoId)?.status === 'done';

  const rowFor = (repoId: number): BoardLeadRepo => {
    const name = reposById.get(repoId)!.name;
    const child = children.get(repoId);
    if (child) {
      return {
        repo_id: repoId,
        repo_name: name,
        state: childState(child.status),
        run_id: child.id,
        pr_url: child.pr_url,
        waiting_on: [],
      };
    }
    // No child yet: either the block has not started (nothing is running
    // this task right now), or a `consumes` edge to a sibling still in
    // progress is holding this repository back - either way `waiting_on`
    // names whichever of its own dependencies have not finished.
    const waitingOn = (deps.get(repoId) ?? [])
      .filter(dep => !isDone(dep))
      .map(dep => reposById.get(dep)?.name ?? String(dep));
    return { repo_id: repoId, repo_name: name, state: 'queued', run_id: null, pr_url: null, waiting_on: waitingOn };
  };

  const skippedIds = [...reposById.values()]
    .filter(r => isProductRepo(r) && !taskRepoIds.includes(r.id))
    .map(r => r.id)
    .sort((a, b) => a - b);

  return [
    ...ready.map(rowFor),
    ...pending.map(rowFor),
    ...skippedIds.map((repoId): BoardLeadRepo => ({
      repo_id: repoId,
      repo_name: reposById.get(repoId)!.name,
      state: 'skipped',
      run_id: null,
      pr_url: null,
      waiting_on: [],
    })),
  ];
}

// One entry per active lead run (scope 'project', status running or
// waiting), in the order routes/tasks.ts's board handler already fetched
// them. A task without a lead contributes nothing here - the board keeps
// showing it as an ordinary run strip.
export function boardLeads(projectId: number, activeRuns: ActiveRunLike[]): BoardLead[] {
  const leads = activeRuns.filter(r => r.scope === 'project' && (r.status === 'running' || r.status === 'waiting'));
  if (!leads.length) return [];

  const reposById = new Map(
    many<Pick<RepoRow, 'id' | 'name' | 'is_reference' | 'role'>>(
      'SELECT id, name, is_reference, role FROM repos WHERE project_id = ?',
      projectId,
    ).map(r => [r.id, r]),
  );

  return leads.map(lead => ({
    run_id: lead.id,
    task_id: lead.task_id,
    repos: reposFor(lead.task_id, projectId, reposById),
  }));
}
