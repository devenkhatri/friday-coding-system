import * as gitops from '../gitops.js';
import * as ghIdentity from '../githubIdentity.js';
import type { RunRow } from '../../db/rows.js';

// The runner's only module-level mutable state, kept in one place so every part
// of the runner sees the same instance: the live cancel handles of the runs this
// process is driving, and the GitHub account each of them acts as.

export const activeRuns = new Map<number, { cancel: (() => void) | null; canceled: boolean }>();

// Every execute() loop this process is currently driving for a run. A loop
// registers itself when it starts and drops out when it settles, so an
// operation that rewinds a run (docs/task-chat-plan.md: a revise, a skip, a
// resume) can wait for the loop already in flight to return before starting
// another - without that, two loops would drive the same run's stages at once.
// A run normally has a single loop; a set rather than one promise means a
// stray overlap is waited out rather than forgotten.
export const runLoops = new Map<number, Set<Promise<void>>>();

export function trackRunLoop(runId: number, loop: Promise<void>): Promise<void> {
  let loops = runLoops.get(runId);
  if (!loops) {
    loops = new Set();
    runLoops.set(runId, loops);
  }
  const set = loops;
  set.add(loop);
  const drop = (): void => {
    set.delete(loop);
    if (!set.size) runLoops.delete(runId);
  };
  // Handled both ways here, while the caller keeps the original promise and its
  // own .catch - so this never swallows a failure and never leaves one unhandled.
  loop.then(drop, drop);
  return loop;
}

// Resolves once no execute() loop is driving this run. A loop that starts
// another before settling is waited out too, up to a bound so a pathological
// run can never park a caller here for good.
export async function runLoopSettled(runId: number): Promise<void> {
  for (let i = 0; i < 20; i++) {
    const loops = runLoops.get(runId);
    if (!loops?.size) return;
    await Promise.allSettled([...loops]);
  }
}

// Resolves once the loops driving this run at this moment have returned -
// nothing that starts afterwards. For a caller that is waiting on one specific
// loop to let go (the one whose stage it just killed) and would otherwise end
// up waiting on the very run it is about to start.
export async function currentRunLoopsSettled(runId: number): Promise<void> {
  const loops = runLoops.get(runId);
  if (!loops?.size) return;
  await Promise.allSettled([...loops]);
}

// The GitHub account a run acts as. Every commit it makes, the push and the pull
// request all have to come from the same account, so it is resolved once and
// remembered for the life of the run - including across a mid-run settings change,
// which would otherwise leave a branch half-authored by two people.
export const runIdentities = new Map<
  number,
  Promise<{ identity: ghIdentity.Identity; author: gitops.Author | null }>
>();

export function actingAs(run: RunRow): Promise<{ identity: ghIdentity.Identity; author: gitops.Author | null }> {
  let pending = runIdentities.get(run.id);
  if (!pending) {
    pending = (async () => {
      const identity = await ghIdentity.writeIdentity(run.project_id, run.started_by ?? null);
      return { identity, author: await ghIdentity.authorFor(identity) };
    })().catch(() => ({ identity: { token: null, login: null, source: 'none' as const }, author: null }));
    runIdentities.set(run.id, pending);
  }
  return pending;
}

// Both maps are keyed by run id and cleared together whenever a run reaches a
// terminal state.
export function forgetRun(runId: number): void {
  activeRuns.delete(runId);
  runIdentities.delete(runId);
}
