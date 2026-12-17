import { many, one } from '../../db.js';
import { PRODUCT_REPO_WHERE } from '../repos.js';
import type { CodeMapRow, RepoRow } from '../../db/rows.js';
import type { CodeMapStatus, ProjectCodeMap } from '@friday/shared';
import * as gitops from '../gitops.js';
import { hasMap, readMap } from './format.js';
import { changesSince, dropTestsAndDocs, staleness, uncoveredFiles } from './stale.js';
import { isSyncing } from './sync.js';

// What the Repositories tab shows for one project. Split out of sync.ts
// (round two, step 1) once the uncovered count and the working-tree switch
// pushed that file past its size - this is the one read-only path through the
// module, so it stands alone cleanly.

// What the tab shows. `present`, `areas` and `stale` are read live from the
// repository itself - the map is a file in the code, so the row is only a
// record of the last sync, never the source of truth for what is there now.
export async function status(projectId: number): Promise<ProjectCodeMap> {
  const repos = many<RepoRow>(
    `SELECT * FROM repos WHERE project_id = ? AND ${PRODUCT_REPO_WHERE} ORDER BY name`,
    projectId,
  );
  const out: CodeMapStatus[] = [];
  for (const repo of repos) {
    const row = one<CodeMapRow>('SELECT * FROM code_map WHERE repo_id = ?', repo.id);
    const live = await liveMap(repo.path);
    out.push({
      repo_id: repo.id,
      name: repo.name,
      present: live.present,
      uncovered: live.uncovered,
      areas: live.areas,
      stale: live.stale,
      synced_at: row?.synced_at ?? null,
      synced_sha: row?.synced_sha ?? null,
      pushed: !!row?.pushed,
      error: row?.error ?? null,
      cost_usd: row?.cost_usd ?? 0,
    });
  }
  return { running: isSyncing(projectId), repos: out };
}

// Read-only: a developer's own clone, never the state a run or a base sync is
// judged against. `changesSince(..., { workingTree: false })` looks only at
// what is actually committed, so an untracked scratch file or an uncommitted
// edit sitting in that clone never turns the map red on the Repositories tab
// (round two, step 1) - the badge should track what shipped, not what is
// merely on someone's disk right now.
//
// `dropTestsAndDocs()` runs here too (round three): `refreshForRun` and
// `syncBase` both apply it before judging staleness, so a refresh never starts
// over a test-only or docs-only change - but until now `status()` judged
// staleness against the raw change list, so an area whose only committed
// change was exactly that kind read as permanently stale: no refresh would
// ever agree there was anything to do, so nothing would ever clear it.
async function liveMap(
  repoPath: string,
): Promise<{ present: boolean; areas: number; stale: number; uncovered: number }> {
  const none = { present: false, areas: 0, stale: 0, uncovered: 0 };
  try {
    if (!hasMap(repoPath) || !(await gitops.isGitRepo(repoPath))) return none;
    const map = readMap(repoPath);
    let stale = 0;
    for (const area of map.areas) {
      const changes = area.synced ? await changesSince(repoPath, area.synced, { workingTree: false }) : null;
      const filtered = changes && dropTestsAndDocs(changes);
      if (!filtered || staleness({ index: null, areas: [area] }, filtered).stale.length) stale++;
    }
    // The index counts as one more stale file: it holds the folder tree and the
    // Areas table, and a stale area always dates it too.
    let indexStale = stale > 0 || map.index?.synced == null;
    if (!indexStale && map.index?.synced) {
      const changes = await changesSince(repoPath, map.index.synced, { workingTree: false });
      const filtered = changes && dropTestsAndDocs(changes);
      indexStale = !filtered || staleness(map, filtered).indexStale;
    }
    const uncovered = await uncoveredFiles(repoPath, map);
    return { present: true, areas: map.areas.length, stale: stale + (indexStale ? 1 : 0), uncovered: uncovered.length };
  } catch {
    return none;
  }
}
