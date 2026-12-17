import path from 'node:path';
import { many, one, run as dbRun } from '../../db.js';
import { PRODUCT_REPO_WHERE } from '../repos.js';
import type { ProjectRow, RepoRow, RunRow, TaskRow } from '../../db/rows.js';
import { WORKTREES_DIR } from '../../env.js';
import { emitState } from '../../sse.js';
import { errorMessage, HttpError, nowIso, truncate } from '../../util.js';
import * as gitops from '../gitops.js';
import * as ghIdentity from '../githubIdentity.js';
import { hasMap, readMap, type MapFile } from './format.js';
import { changesSince, dropTestsAndDocs, headSha, staleness, type Change } from './stale.js';
import { confine, diffSummary, dirtyPaths, refreshPrompt, bootstrapPrompt, runMapAgent, stamp } from './agent.js';

// Where the map is actually kept up to date: inside the pull request that made
// it stale (decision 4), on the base branch after a merge Friday did not make
// (decision 5), and from the Repositories tab. Everything here is opt-in by
// presence - a repository with no docs/map/README.md is left alone unless a
// person asks for one (decision 10).

const syncing = new Set<number>();

// Areas whose own `synced` commit this repository cannot resolve are stale
// outright; the rest are judged against `changes`.
function split(
  map: { index: MapFile | null; areas: MapFile[] },
  changes: Change[] | null,
  unknown: Set<MapFile>,
): { stale: MapFile[]; uncovered: string[]; indexStale: boolean } {
  if (!changes) return { stale: map.areas, uncovered: [], indexStale: true };
  const computed = staleness(map, changes);
  const stale = [...computed.stale];
  for (const area of map.areas) if (unknown.has(area) && !stale.includes(area)) stale.push(area);
  return {
    stale,
    uncovered: computed.uncovered,
    indexStale: computed.indexStale || stale.length > 0 || map.index?.synced == null,
  };
}

// ---------- inside the run's own pull request ----------

// Decision 7, revised (round three): the server restamps every file it handed
// to the agent, not only the ones `confine()` finds changed. An agent that
// reads a stale file, decides its own diff changed nothing worth saying, and
// leaves the text alone used to leave that file's `synced` behind forever -
// stale on every later refresh too, and an agent turn spent rereading it each
// time for no result. `stale` is the area files the prompt named, `indexFile`
// is the index's own path when the prompt asked it to be looked at too; the
// union with whatever `confine()` reports actually changed is what gets a new
// header.
function stampTargets(touched: string[], stale: MapFile[], indexFile: string | null): string[] {
  const out = new Set(touched);
  for (const f of stale) out.add(f.file);
  if (indexFile) out.add(indexFile);
  return [...out].sort();
}

/**
 * Decision 4: the PR refreshes its own map. Called from finalize once the run's
 * work is committed and the base branch is merged in, so the only thing the
 * agent's session can dirty is the map itself. Never throws into the run - a
 * failure is one line on the ticket, exactly like a failed PR step.
 */
export interface RunRefreshResult {
  // Every file this refresh wrote a new `synced` into: what confine() found
  // changed, plus every file the agent was handed (decision 7) - so a file the
  // agent read and correctly left alone still shows up here. Empty when
  // nothing was stale, the refresh was skipped, or the agent run failed.
  refreshed: string[];
  // The files the agent was asked to look at, non-empty only when the run
  // failed before or during the agent call - the honest "still stale" list,
  // since a successful run stamps everything it was handed. finalize puts a
  // non-empty list in the PR body.
  stale: string[];
  error: string | null;
}

export async function refreshForRun(
  run: Pick<RunRow, 'id' | 'worktree' | 'base_branch' | 'repo_id' | 'project_id'>,
  noteLines: string[],
): Promise<RunRefreshResult> {
  const result: RunRefreshResult = { refreshed: [], stale: [], error: null };
  const dir = run.worktree;
  if (!dir || !hasMap(dir)) return result;
  try {
    const base = run.base_branch || (await gitops.defaultBranch(dir));
    const ref = (await gitops.refExists(dir, `origin/${base}`)) ? `origin/${base}` : base;
    const mergeBase = await mergeBaseWith(dir, ref);
    const map = readMap(dir);
    const changes = await changesSince(dir, mergeBase);
    const { stale, uncovered, indexStale } = split(map, changes && dropTestsAndDocs(changes), new Set());
    if (!stale.length && !indexStale) return result;
    result.stale = stampTargets([], stale, indexStale ? (map.index?.file ?? null) : null);

    const keep = await dirtyPaths(dir);
    const { cost } = await runMapAgent(
      dir,
      refreshPrompt(stale, uncovered, indexStale, await diffSummary(dir, mergeBase)),
      `run-${run.id}`,
    );
    const touched = await confine(dir, keep);
    const files = stampTargets(touched, stale, indexStale ? (map.index?.file ?? null) : null);
    stamp(dir, files, await headSha(dir));
    if (cost) dbRun('UPDATE runs SET cost_usd = cost_usd + ? WHERE id = ?', cost, run.id);
    result.refreshed = files;
    result.stale = [];
    if (files.length) noteLines.push(`Code map refreshed: ${files.join(', ')}`);
  } catch (err) {
    result.error = truncate(errorMessage(err), 300);
    noteLines.push(`Code map refresh skipped: ${result.error}`);
  }
  return result;
}

// Where this branch left the base: the commit its own changes are measured
// from, so a run is never charged for what somebody else merged into base.
async function mergeBaseWith(dir: string, ref: string): Promise<string> {
  const { stdout } = await gitops.git(['merge-base', ref, 'HEAD'], dir);
  return stdout.trim();
}

// ---------- on the base branch ----------

export interface BaseSyncResult {
  refreshed: string[];
  pushed: boolean;
  error: string | null;
  cost: number;
}

// The commit every area file is judged against: the oldest `synced` this clone
// still knows about, plus the files whose own `synced` it cannot resolve at
// all. One diff from the oldest is wider than each file's own, so a file may be
// rewritten that a per-file diff would have left alone - the honest direction
// to be wrong in, and one git call instead of one per area.
async function syncedFrom(
  dir: string,
  map: { index: MapFile | null; areas: MapFile[] },
): Promise<{ from: string | null; unresolved: Set<MapFile> }> {
  const at = new Map<string, number>();
  const unresolved = new Set<MapFile>();
  for (const f of [...map.areas, ...(map.index ? [map.index] : [])]) {
    if (f.synced && !at.has(f.synced)) {
      const when = await gitops.git(['show', '-s', '--format=%ct', `${f.synced}^{commit}`], dir).then(
        r => Number(r.stdout.trim()),
        () => NaN,
      );
      if (Number.isFinite(when)) at.set(f.synced, when);
    }
    if (f !== map.index && (!f.synced || !at.has(f.synced))) unresolved.add(f);
  }
  let from: string | null = null;
  let oldest = Infinity;
  for (const [sha, when] of at) {
    if (when < oldest) {
      oldest = when;
      from = sha;
    }
  }
  return { from, unresolved };
}

/**
 * Decision 5: the base branch, caught up on a throwaway worktree. Bootstraps a
 * repository that has no map at all only when the caller allows it (the
 * Repositories tab does; the after-a-merge catch-up does not). The worktree and
 * its branch are removed whatever happened, and the outcome lands on the
 * `code_map` row rather than being thrown at the caller.
 */
export async function syncBase(
  repo: RepoRow,
  opts: { token: string | null; author: gitops.Author | null; allowBootstrap?: boolean },
): Promise<BaseSyncResult> {
  const result: BaseSyncResult = { refreshed: [], pushed: false, error: null, cost: 0 };
  let wtPath = '';
  let branch = '';
  let checked: string | null = null;
  let persist = false;
  try {
    if (repo.has_remote) await gitops.fetchOrigin(repo.path, opts.token).catch(() => {});
    const base = await gitops.resolveBaseBranch(repo.path, repo.default_branch);
    const at = Date.now();
    wtPath = path.join(WORKTREES_DIR, `code-map-${repo.id}-${at}`);
    branch = `friday/code-map-sync-${at}`;
    const startRef = (await gitops.refExists(repo.path, `origin/${base}`)) ? `origin/${base}` : base;
    await gitops.ensureWorktree(repo.path, wtPath, branch, startRef);
    checked = await headSha(wtPath);

    // Empty for a bootstrap: there is no pre-existing map to hand the agent a
    // stale list from, so stampTargets() below falls back to exactly what
    // confine() reports the agent wrote.
    let staleFiles: MapFile[] = [];
    let indexFile: string | null = null;

    let prompt: string;
    if (!hasMap(wtPath)) {
      if (!opts.allowBootstrap) return result;
      prompt = bootstrapPrompt(repo.name);
    } else {
      const map = readMap(wtPath);
      const { from, unresolved } = await syncedFrom(wtPath, map);
      const changes = from ? await changesSince(wtPath, from) : null;
      const { stale, uncovered, indexStale } = split(map, changes && dropTestsAndDocs(changes), unresolved);
      if (!stale.length && !indexStale) {
        persist = true;
        return result;
      }
      staleFiles = stale;
      indexFile = indexStale ? (map.index?.file ?? null) : null;
      prompt = refreshPrompt(stale, uncovered, indexStale, from ? await diffSummary(wtPath, from) : '');
    }

    persist = true;
    const { cost } = await runMapAgent(wtPath, prompt, `base-${repo.id}`);
    result.cost = cost;
    const touched = await confine(wtPath);
    const files = stampTargets(touched, staleFiles, indexFile);
    if (!files.length) return result;
    stamp(wtPath, files, checked);
    result.refreshed = files;
    if (!(await gitops.commitAll(wtPath, 'Refresh the code map', opts.author))) return result;

    if (repo.has_remote) {
      // push() sends HEAD:<branch>, so naming the base branch lands the
      // docs-only commit straight on it (decision 5).
      try {
        await gitops.push(wtPath, base, opts.token);
        result.pushed = true;
        // The status is read from the clone at repo.path, which now trails the
        // commit just pushed and would show the map as stale until somebody
        // pulls. Bring it forward when that is plainly safe (base checked out,
        // nothing uncommitted); otherwise the next pull does it.
        await landLocally(repo.path, base, branch);
      } catch (err) {
        result.error = truncate(errorMessage(err), 400);
      }
    } else {
      result.error = await landLocally(repo.path, base, branch);
    }
  } catch (err) {
    persist = true;
    result.error = truncate(errorMessage(err), 400);
  } finally {
    if (wtPath) await gitops.removeWorktree(repo.path, wtPath);
    if (branch) await gitops.deleteBranch(repo.path, branch);
    if (persist) writeRow(repo.id, result, checked);
  }
  return result;
}

// A repository with no remote has nowhere to push, so the commit is
// fast-forwarded onto the base branch in the clone itself - and only when that
// is plainly safe, since the alternative is moving a branch out from under
// whoever is working in it. Returns the reason it could not, or null.
async function landLocally(repoPath: string, base: string, branch: string): Promise<string | null> {
  const current = await gitops.git(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath).then(
    r => r.stdout.trim(),
    () => '',
  );
  // '?? ' lines are untracked files: `git merge --ff-only` already refuses on
  // its own if one of them would be overwritten by the merge, so counting
  // them as dirty here only blocks fast-forwards the merge itself would have
  // allowed (round three) - a scratch file or an unrelated new document sitting
  // in the clone must not be why the pushed commit never lands locally.
  const dirty = await gitops.git(['status', '--porcelain'], repoPath).then(
    r =>
      r.stdout
        .split('\n')
        .map(line => line.trim())
        .some(line => line.length > 0 && !line.startsWith('??')),
    () => true,
  );
  if (current !== base || dirty) return 'the repository has no remote and its base branch is not checked out clean';
  try {
    await gitops.git(['merge', '--ff-only', branch], repoPath);
    return null;
  } catch (err) {
    return truncate(errorMessage(err), 400);
  }
}

function writeRow(repoId: number, result: BaseSyncResult, sha: string | null): void {
  dbRun(
    `INSERT INTO code_map (repo_id, synced_at, synced_sha, pushed, cost_usd, error) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(repo_id) DO UPDATE SET synced_at = excluded.synced_at,
       synced_sha = COALESCE(excluded.synced_sha, code_map.synced_sha), pushed = excluded.pushed,
       cost_usd = code_map.cost_usd + excluded.cost_usd, error = excluded.error`,
    repoId,
    nowIso(),
    sha,
    result.pushed ? 1 : 0,
    result.cost,
    result.error,
  );
}

// ---------- after a merge Friday did not make ----------

/**
 * Fire and forget: every repository this task opened a pull request against
 * gets its base branch checked. Never bootstraps - a repository that has no map
 * did not ask for one (decision 10) - and never reports upwards; a failure is
 * recorded on the repository's own row and shown on the Repositories tab.
 */
export function afterMerge(taskId: number): void {
  void (async () => {
    const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
    if (!task) return;
    const rows = many<{ repo_id: number; started_by: number | null }>(
      `SELECT DISTINCT repo_id, started_by FROM runs
       WHERE task_id = ? AND repo_id IS NOT NULL AND pr_url IS NOT NULL`,
      taskId,
    );
    if (!rows.length) return;
    const userId = task.created_by ?? rows.find(r => r.started_by)?.started_by ?? null;
    const identity = await ghIdentity.writeIdentity(task.project_id, userId).catch(() => null);
    const author = identity ? await ghIdentity.authorFor(identity) : null;
    const seen = new Set<number>();
    for (const row of rows) {
      if (seen.has(row.repo_id)) continue;
      seen.add(row.repo_id);
      const repo = one<RepoRow>(`SELECT * FROM repos WHERE id = ? AND ${PRODUCT_REPO_WHERE}`, row.repo_id);
      if (!repo) continue;
      await syncBase(repo, { token: identity?.token ?? null, author, allowBootstrap: false });
      emitState({ project_id: task.project_id });
    }
  })().catch(() => {
    /* a catch-up nobody asked for must never take a merge down with it */
  });
}

// ---------- the Repositories tab ----------

export function isSyncing(projectId: number): boolean {
  return syncing.has(projectId);
}

// The whole project, or one repository of it; answers at once and reports
// through the state stream as each repository lands. Unlike afterMerge this
// generates a missing map, because a person pressed the button.
export function startSync(projectId: number, userId: number, repoId?: number): void {
  if (!one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId)) throw new HttpError(404, 'project not found');
  if (syncing.has(projectId)) throw new HttpError(400, 'this project is being synced right now');
  const repos = many<RepoRow>(
    repoId
      ? `SELECT * FROM repos WHERE project_id = ? AND ${PRODUCT_REPO_WHERE} AND id = ?`
      : `SELECT * FROM repos WHERE project_id = ? AND ${PRODUCT_REPO_WHERE} ORDER BY name`,
    ...(repoId ? [projectId, repoId] : [projectId]),
  );
  if (!repos.length) throw new HttpError(400, 'this project has no repositories to map');
  syncing.add(projectId);
  emitState({ project_id: projectId });
  void (async () => {
    const identity = await ghIdentity.writeIdentity(projectId, userId).catch(() => null);
    const author = identity ? await ghIdentity.authorFor(identity) : null;
    for (const repo of repos) {
      await syncBase(repo, { token: identity?.token ?? null, author, allowBootstrap: true });
      emitState({ project_id: projectId });
    }
  })().finally(() => {
    syncing.delete(projectId);
    emitState({ project_id: projectId });
  });
}

// `status()`, read by the Repositories tab, lives in ./status.ts - it is the
// one read-only path through this module and split out once the working-tree
// switch and the uncovered count pushed this file past its size.
