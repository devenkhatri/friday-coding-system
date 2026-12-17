import { one, many } from '../../db.js';
import type { RepoRow } from '../../db/rows.js';
import { repoConsumes } from '../repos.js';

// ---------- dependency order within a repository-scope block ----------
//
// docs/product-tasks-plan.md, Phase 4a: when a block fans out to several
// repositories at once, a repository that `consumes` a sibling this same
// block also names should not start until that sibling has finished the
// block - it would otherwise be racing to call an API the sibling has not
// implemented yet. A `consumes` edge to a repository the block does not name
// is not a real ordering constraint here (that repository is not part of
// this fan-out at all), so it never delays anything.
//
// This module holds the pure graph computation only - no database writes, no
// runs, no run events. lead.ts owns what to do with the result: which
// children to create now, what to record as pending, and what to log about a
// cycle.

export interface CycleEdge {
  from: number;
  to: number;
}

export interface RepoWaves {
  /** Repositories with no unmet within-block dependency - safe to start now. */
  ready: number[];
  /** The rest, each waiting on at least one entry in `deps`. */
  pending: number[];
  /** Each repository's remaining within-block dependencies, cycle edges already dropped. */
  deps: Map<number, number[]>;
  /** consumes edges dropped to break a cycle, in the order they were found. */
  cycleEdges: CycleEdge[];
}

// The `consumes` edges among just this block's own repositories: a repo this
// block does not include, or a repo that no longer resolves at all (removed
// from the project since it was named), drops out of the list entirely - the
// same "starts at once" treatment the plan gives an edge to an unnamed repo.
function consumesWithinBlock(repoIds: number[]): Map<number, number[]> {
  const idSet = new Set(repoIds);
  const rows = repoIds.length
    ? many<RepoRow>(`SELECT * FROM repos WHERE id IN (${repoIds.map(() => '?').join(',')})`, ...repoIds)
    : [];
  const byId = new Map(rows.map(r => [r.id, r]));
  const raw = new Map<number, number[]>();
  for (const id of repoIds) {
    const row = byId.get(id);
    raw.set(id, row ? repoConsumes(row).filter(c => idSet.has(c) && c !== id) : []);
  }
  return raw;
}

// Splits a block's repositories into the wave that can start now and the
// rest, breaking any cycle by dropping the edge that closes it. The walk
// visits repositories in ascending id order, so the same block always breaks
// the same edge - restart or not, first call or a later re-check from
// childSettled - without needing to persist which edge that was.
export function orderRepoWaves(repoIds: number[]): RepoWaves {
  const raw = consumesWithinBlock(repoIds);
  const deps = new Map<number, Set<number>>(repoIds.map(id => [id, new Set<number>()]));
  const cycleEdges: CycleEdge[] = [];
  const state = new Map<number, 'visiting' | 'done'>();

  function visit(id: number): void {
    if (state.get(id)) return;
    state.set(id, 'visiting');
    for (const dep of raw.get(id) ?? []) {
      if (state.get(dep) === 'visiting') {
        // dep is an ancestor of id on this same walk: following id -> dep
        // would close the cycle, so this is the edge that is dropped.
        cycleEdges.push({ from: id, to: dep });
        continue;
      }
      visit(dep);
      deps.get(id)!.add(dep);
    }
    state.set(id, 'done');
  }
  for (const id of [...repoIds].sort((a, b) => a - b)) visit(id);

  const ready = repoIds.filter(id => (deps.get(id)?.size ?? 0) === 0);
  const pending = repoIds.filter(id => (deps.get(id)?.size ?? 0) > 0);
  return { ready, pending, deps: new Map([...deps].map(([k, v]) => [k, [...v]])), cycleEdges };
}

// Which of the still-pending repositories now have every within-block
// dependency satisfied - called again, with the block's full repository set,
// whenever a sibling settles. Recomputing from `repos.consumes` each time
// (rather than persisting the dependency graph on the run) keeps the one
// thing the runner actually stores across a restart - `pending_repos` - a
// plain id list, at the cost of one small query.
export function readyPending(repoIds: number[], pending: number[], settledIds: Set<number>): number[] {
  const { deps } = orderRepoWaves(repoIds);
  return pending.filter(id => (deps.get(id) ?? []).every(dep => settledIds.has(dep)));
}

// ---------- shared naming helpers ----------
//
// Small enough, and needed on both sides of the lead/retarget split (lead.ts
// and retarget.ts), that a third pure-helpers module would be more ceremony
// than the one function it would hold.

// A repository's name for a human-facing sentence - lead.ts's block summaries
// and failure messages, and retarget.ts's "sent back to" summary and note.
export function repoNameFor(repoId: number | null): string {
  if (repoId == null) return 'its repository';
  return one<Pick<RepoRow, 'name'>>('SELECT name FROM repos WHERE id = ?', repoId)?.name ?? `repo ${repoId}`;
}

// ---------- the block's live summary ----------

export function namesJoin(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.slice(0, -1).join(', ')}, and ${names[names.length - 1]}`;
}

// The block's stage summary while it is still in progress: who is running
// now and, while a `consumes` edge still holds anyone back, who waits for it
// - for example "In backend; web and mobile wait for it", then "In web,
// mobile" once nothing is left waiting. childSettled overwrites this once
// more, with "Done in ...", when the whole block finishes.
export function blockSummary(runningNames: string[], waitingNames: string[]): string {
  const running = namesJoin(runningNames) || 'nothing yet';
  if (!waitingNames.length) return `In ${running}`;
  const verb = waitingNames.length === 1 ? 'waits' : 'wait';
  const pronoun = runningNames.length === 1 ? 'it' : 'them';
  return `In ${running}; ${namesJoin(waitingNames)} ${verb} for ${pronoun}`;
}
