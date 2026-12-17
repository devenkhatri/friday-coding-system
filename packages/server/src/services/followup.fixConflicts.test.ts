import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { insert, run as dbRun } from '../db.js';
import { nowIso } from '../util.js';
import * as gitops from './gitops.js';
import type { ClaudeResult } from './claude.js';
import * as runner from './runner.js';

// Task #82: "Fix conflicts" must resolve against the base branch as it is on
// origin right now. gitops is REAL here - the whole point is what git actually
// sees in the worktree the revise session runs in - so only the agent process is
// stood in for.
const runClaude = vi.fn();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

// The exact words the "Fix conflicts" button sends, mirroring
// FIX_CONFLICTS_INSTRUCTION in packages/web/src/api.ts. What matters for this
// test is the one thing it tells the agent to do: merge the base branch in.
const FIX_CONFLICTS_INSTRUCTION =
  'This branch has merge conflicts with its base branch. Merge the latest base branch into this branch and resolve every conflict, keeping the intent of both sides. Then run the cheapest relevant check (typecheck, build, or the tests around the conflicted files) to confirm the resolution holds. Change nothing else.';

const BASE = 'main';

async function commitFile(dir: string, name: string, body: string, message: string): Promise<void> {
  fs.writeFileSync(path.join(dir, name), body);
  await gitops.git(['add', '-A'], dir);
  await gitops.git(['commit', '-q', '-m', message], dir);
}

async function identify(dir: string): Promise<void> {
  await gitops.git(['config', 'user.email', 'test@example.com'], dir);
  await gitops.git(['config', 'user.name', 'Test'], dir);
  await gitops.git(['config', 'core.autocrlf', 'false'], dir);
}

const head = async (dir: string, ref: string): Promise<string> =>
  (await gitops.git(['rev-parse', ref], dir)).stdout.trim();

// What GitHub itself would say about the PR: does this branch still conflict with
// the base branch as it exists on origin? merge-tree resolves the merge without
// touching any ref, so asking does not change what the test is measuring.
async function prStillConflicts(repoPath: string, branch: string): Promise<boolean> {
  await gitops.git(['fetch', 'origin'], repoPath);
  try {
    await gitops.git(['merge-tree', '--write-tree', `origin/${BASE}`, branch], repoPath);
    return false;
  } catch {
    return true;
  }
}

// origin, Friday's clone of it, and a task worktree on a branch that has drifted
// from the base - the state a task sitting in review with an open PR is in.
interface World {
  origin: string;
  clone: string;
  worktree: string;
  branch: string;
  taskId: number;
  repoId: number;
}

// `checkout` is what the clone itself is left sitting on, which is never part of
// the task: 'base' is a fresh clone, 'local-only' is a branch somebody made in
// the checkout and has not pushed, so it has no upstream to pull from.
async function buildWorld(opts: { checkout?: 'base' | 'local-only' } = {}): Promise<World> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-fixconflicts-'));
  const origin = path.join(root, 'origin');
  fs.mkdirSync(origin, { recursive: true });
  await gitops.git(['init', '-q', '-b', BASE], origin);
  await identify(origin);
  await commitFile(origin, 'app.ts', 'export const greeting = "hello";\n', 'initial');

  const clone = path.join(root, 'clone');
  await gitops.cloneWithToken(origin, clone, null);
  await identify(clone);

  const projectId = insert('projects', { name: `proj-${path.basename(root)}`, dir: root, created_at: nowIso() });
  const repoId = insert('repos', {
    project_id: projectId,
    name: 'repo',
    path: clone,
    default_branch: BASE,
    has_remote: 1,
    created_at: nowIso(),
  });
  const taskId = insert('tasks', {
    project_id: projectId,
    title: 'Change the greeting',
    description: '',
    status: 'review',
    priority: 'P2',
    position: 1,
    created_at: nowIso(),
  });

  // The task's branch and worktree, exactly as a finished run leaves them.
  const branch = `friday/${taskId}-change-the-greeting`;
  const worktree = path.join(root, 'worktrees', String(taskId));
  await gitops.ensureWorktree(clone, worktree, branch, BASE);
  await identify(worktree);
  await commitFile(worktree, 'app.ts', 'export const greeting = "hi there";\n', 'task work');

  insert('runs', {
    task_id: taskId,
    project_id: projectId,
    repo_id: repoId,
    workflow_id: null,
    workflow_name: 'Bugfix',
    workflow_def: '{}',
    status: 'done',
    stage_index: 0,
    stages: '[]',
    branch,
    worktree,
    base_branch: BASE,
    pr_url: 'https://github.com/acme/web/pull/12',
    cost_usd: 0,
    error: null,
    started_by: null,
    started_at: nowIso(),
    finished_at: nowIso(),
  });

  // Meanwhile somebody else's PR lands on the base branch, touching the same
  // line. The clone was last fetched before that, so its local "main" and its
  // origin/main both still point at the old tip - the PR now says "conflicts".
  await commitFile(origin, 'app.ts', 'export const greeting = "good day";\n', 'someone else lands on main');

  if (opts.checkout === 'local-only') await gitops.git(['checkout', '-q', '-b', 'wip'], clone);

  return { origin, clone, worktree, branch, taskId, repoId };
}

beforeEach(() => {
  runClaude.mockReset();
  for (const t of [
    'incidents',
    'lessons',
    'questions',
    'runs',
    'tasks',
    'comments',
    'task_activity',
    'task_updates',
    'followups',
    'repos',
    'workflows',
    'projects',
  ]) {
    dbRun(`DELETE FROM ${t}`);
  }
});

// The human presses "Fix conflicts" on the task's PR, and the revise session is a
// real agent doing what the instruction says: merge the base branch into this
// branch, resolving any conflict by keeping both sides' intent, inside the
// worktree Friday handed it. It parks afterwards so the run stops at the moment
// these tests are about.
async function pressFixConflicts(w: World): Promise<void> {
  let merged: Promise<unknown> | null = null;
  runClaude.mockImplementation((opts: any) => {
    merged = (async () => {
      try {
        await gitops.git(['merge', '--no-edit', BASE], opts.cwd);
      } catch {
        fs.writeFileSync(path.join(opts.cwd, 'app.ts'), 'export const greeting = "hi there and good day";\n');
        await gitops.git(['add', '-A'], opts.cwd);
        await gitops.git(['commit', '--no-edit'], opts.cwd);
      }
    })();
    return { promise: new Promise<ClaudeResult>(() => {}), cancel: vi.fn(), pid: null };
  });

  const res = await runner.requestFollowUp(w.taskId, 1, FIX_CONFLICTS_INSTRUCTION);
  assert.equal(res.queued, false, 'the task is idle, so the revise session starts at once');
  await vi.waitFor(() => assert.ok(merged, 'the revise session started and merged the base branch'));
  // TS's control-flow analysis cannot see the reassignment inside runClaude's mock
  // closure above, so it narrows `merged` to `null` here even though the waitFor
  // just confirmed it is set; the cast reflects what is actually true at runtime.
  await (merged as unknown as Promise<unknown>);
}

// Asserted as one object so a failure shows the whole picture at once: which base
// commit the resolution merged, whether origin was consulted at all, and what the
// PR looks like afterwards.
async function outcome(w: World): Promise<Record<string, unknown>> {
  return {
    mergedBase: await head(w.worktree, BASE),
    originRefInClone: await head(w.clone, `origin/${BASE}`),
    prStillConflicts: await prStillConflicts(w.clone, w.branch),
  };
}

function resolved(originTip: string): Record<string, unknown> {
  return {
    // The base branch the resolution merged has to be what origin has right
    // now; anything else resolves conflicts against history nobody shares.
    mergedBase: originTip,
    // Which means origin has to have been pulled before resolution started.
    originRefInClone: originTip,
    // And the point of pressing the button: the PR is no longer conflicted.
    prStillConflicts: false,
  };
}

test("Fix conflicts resolves against origin's current base branch, not a stale local copy", async () => {
  const w = await buildWorld();
  await pressFixConflicts(w);
  assert.deepEqual(await outcome(w), resolved(await head(w.origin, BASE)));
}, 20_000); // real init/clone/worktree/commit chain across two repos - slower than the default 5s under a busy parallel run, especially on Windows

// Task #97: the clone is a working checkout that people (and Friday's own
// branches) leave sitting on whatever they were last on. Refreshing the base
// branch must be about the base branch, not about whatever HEAD happens to be:
// on a branch nobody has pushed there is no upstream to pull from, and the whole
// follow-up used to fail before an agent ever started.
test('Fix conflicts works when the clone sits on a branch with no upstream', async () => {
  const w = await buildWorld({ checkout: 'local-only' });
  await pressFixConflicts(w);
  assert.deepEqual(await outcome(w), resolved(await head(w.origin, BASE)));
}, 20_000);
