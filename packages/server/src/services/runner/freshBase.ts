import * as gitops from '../gitops.js';
import * as ghIdentity from '../githubIdentity.js';
import { errorMessage, truncate } from '../../util.js';
import { log } from '../../log.js';

// Docs/autopilot-plan.md, Chunk A1: a task's worktree is created off the base
// branch, so the base has to be what origin has right now - otherwise a task
// created after a teammate merged starts from history that is already stale and
// its PR conflicts before it is opened. This fetches the base just before a
// worktree is created.
//
// A fetch that fails (offline, no access, a diverged local base) never fails the
// run: the worktree is created off the local base as it always was, and the
// failure comes back as a note for the run's timeline. A repository with no
// origin has nothing to fetch and is left alone without a note.

async function tip(repoPath: string, base: string): Promise<string | null> {
  return gitops.git(['rev-parse', '--verify', `refs/heads/${base}`], repoPath).then(
    r => r.stdout.trim(),
    () => null,
  );
}

export async function refreshBaseForWorktree(
  repoPath: string,
  base: string,
  projectId: number,
  userId: number | null,
): Promise<string | null> {
  try {
    if (!(await gitops.hasRemote(repoPath))) return null;
    // A run with no author (the scheduler's) resolves to the project's own account.
    const identity = await ghIdentity.writeIdentity(projectId, userId).catch(() => null);
    const before = await tip(repoPath, base);
    await gitops.refreshBaseBranch(repoPath, base, identity?.token ?? null);
    const after = await tip(repoPath, base);
    return before && after && before !== after
      ? `Base branch ${base} moved on origin; the worktree starts from ${after.slice(0, 8)}`
      : null;
  } catch (err) {
    const text = truncate(errorMessage(err), 200);
    log.warn(`Could not refresh ${base} in ${repoPath}: ${text}`);
    return `Could not refresh base branch ${base} from origin (${text}); starting from the local copy`;
  }
}
