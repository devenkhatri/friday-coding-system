import fs from 'node:fs';
import path from 'node:path';
import { one, many } from '../../db.js';
import { isProductRepo } from '../repos.js';
import type { TaskRow, RepoRow } from '../../db/rows.js';
import * as gitops from '../gitops.js';
import { WORKTREES_DIR } from '../../env.js';
import { slug, HttpError } from '../../util.js';
import { taskNumber } from '../tasks.js';
import { refreshBaseForWorktree } from './freshBase.js';

// ---------- the task workspace ----------
//
// A repo-scope run gets one worktree, on its own branch, and that is the whole
// of what it can see written to disk. A project-scope stage (docs/product-tasks-plan.md,
// Phase 2) needs more: a place to read - and, once the worktree guard learns
// about it, write - across every repository of the project at once, so a scope
// or verify stage can judge the product as a whole rather than one repository
// blind to its siblings.
//
// That place is the task workspace: one directory per task, holding one git
// worktree per repository of the project, each already checked out on the
// branch that repository's run would use. It is created once, on the first
// project-scope stage of a task, and reused - by that task's later
// project-scope stages and, eventually, by the repo-scope runs the scope stage
// fans out to - rather than rebuilt every time, so work a stage leaves behind
// in one repository is still there the next time any stage of the same task
// looks at it.

export interface WorkspaceRepo {
  repo_id: number;
  name: string;
  role: string | null;
  // Where a stage should look for this repository: the worktree Friday made
  // for it, or - for a reference repository - the checkout it was given at
  // setup, read in place. Never a copy: the plan promises a reference repo is
  // never cloned, so there is nothing else this path could point at.
  path: string;
  // The worktree actually created under the workspace directory, or null for
  // a reference repository, which has none - see openWorkspace's comment on
  // why one is never made for it.
  worktree: string | null;
  // The task's branch on this repository, or null for a reference repository,
  // which is read-only and so never gets a branch of its own.
  branch: string | null;
  base_branch: string | null;
}

export interface Workspace {
  dir: string;
  repos: WorkspaceRepo[];
}

// The directory holding a task's workspace, named the same way lifecycle.ts
// names a run's own worktree (task number, then a slug of the title) so the
// two kinds of directory read as siblings under WORKTREES_DIR rather than two
// unrelated naming schemes.
// Suffixed so it can never be the same path as a single-repository run's own
// worktree, which lifecycle.ts names `<num>-<slug>` under the same directory.
export function workspaceDir(task: TaskRow): string {
  const num = taskNumber(task.project_id, task.id);
  return path.join(WORKTREES_DIR, `${num}-${slug(task.title)}-workspace`);
}

// The branch name a run of this task on this repository would get from
// lifecycle.ts's startTaskForRepos - reproduced here rather than imported so a
// project-scope stage's pre-made worktree lands on exactly the branch a later
// repo-scope run for the same repository will look for (and so reuse the
// worktree the workspace already made instead of creating a second one).
// lifecycle.ts is expected to switch to calling this directly once the fan-out
// work of Phase 2d lands; until then the two copies are kept identical by the
// unit test below that builds the expected string the same way lifecycle.ts
// does and compares it against this function's output.
export function taskBranch(task: TaskRow, repo: Pick<RepoRow, 'name'>, repoCount: number): string {
  const num = taskNumber(task.project_id, task.id);
  const taskSlug = slug(task.title);
  const name = repoCount === 1 ? `${num}-${taskSlug}` : `${num}-${taskSlug}-${slug(repo.name)}`;
  return `friday/${name}`;
}

// The repositories a workspace spans: everything the project has except the video
// workspace, which is Friday's own and never part of a task's worktrees or branch
// naming. A reference repository stays in, listed by its own path.
function workspaceRepos(projectId: number): RepoRow[] {
  return many<RepoRow>('SELECT * FROM repos WHERE project_id = ? ORDER BY name', projectId).filter(
    r => r.role !== 'video',
  );
}

// The name given to the repository count used above when the workspace is
// opened: every non-reference repository of the project, not just the ones a
// scope stage will eventually name. The workspace exists *before* any audit
// has decided which repositories the task touches, so it has no smaller set
// to count - and using the project's full count here is also what keeps a
// worktree the workspace made reusable later: whatever repositories a fan-out
// run eventually spans, the branch name for one repository only ever depends
// on whether the project has one repository or several, not on which subset
// of several a particular run happens to touch.
function repoCountFor(repos: RepoRow[]): number {
  return repos.filter(isProductRepo).length;
}

// The per-repository entry, computed the same way for openWorkspace and
// workspaceLayout below: a reference repository is listed by its own checkout
// path with no worktree and no branch; every other repository gets the
// worktree path a workspace would give it (`<dir>/<slug(name)>`) and its task
// branch. `base` is whatever the caller already knows about the base branch -
// the real, git-resolved one for openWorkspace, or null for workspaceLayout,
// which never touches git and so never learns it.
function repoEntry(dir: string, task: TaskRow, repo: RepoRow, repoCount: number, base: string | null): WorkspaceRepo {
  if (repo.is_reference) {
    // A reference repository lives outside the project folder on purpose -
    // it is someone else's repository the project only reads for context -
    // and is never cloned into it. Making a worktree for it would mean
    // cloning it after all, so it is listed by its own checkout path
    // instead, with no worktree and no branch of its own.
    return {
      repo_id: repo.id,
      name: repo.name,
      role: repo.role,
      path: repo.path,
      worktree: null,
      branch: null,
      base_branch: null,
    };
  }
  const branch = taskBranch(task, repo, repoCount);
  const wtPath = path.join(dir, slug(repo.name));
  return {
    repo_id: repo.id,
    name: repo.name,
    role: repo.role,
    path: wtPath,
    worktree: wtPath,
    branch,
    base_branch: base,
  };
}

// Opens (or reopens) the task's workspace: a worktree per non-reference
// repository of the task's project, each on that repository's task branch off
// its resolved base branch. Idempotent - ensureWorktree reuses a worktree
// directory that already has a `.git` file in it - so a second project-scope
// stage of the same task, or a retry of the first one, finds the same trees
// with whatever the previous stage left in them rather than a fresh checkout.
export async function openWorkspace(
  taskId: number,
  opts: { userId?: number | null; onNote?: (text: string) => void } = {},
): Promise<Workspace> {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) throw new HttpError(404, 'task not found');
  const repos = workspaceRepos(task.project_id);
  const dir = workspaceDir(task);
  const repoCount = repoCountFor(repos);

  const entries: WorkspaceRepo[] = [];
  for (const repo of repos) {
    if (repo.is_reference) {
      entries.push(repoEntry(dir, task, repo, repoCount, null));
      continue;
    }
    const base = await gitops.resolveBaseBranch(repo.path, repo.default_branch);
    const entry = repoEntry(dir, task, repo, repoCount, base);
    if (!fs.existsSync(path.join(entry.worktree!, '.git'))) {
      const note = await refreshBaseForWorktree(repo.path, base, task.project_id, opts.userId ?? null);
      if (note) opts.onNote?.(`${repo.name}: ${note}`);
    }
    await gitops.ensureWorktree(repo.path, entry.worktree!, entry.branch!, base);
    entries.push(entry);
  }
  return { dir, repos: entries };
}

// The same entries openWorkspace would produce, computed purely from the
// database and never touching git: no ensureWorktree, no resolveBaseBranch (so
// base_branch always reads null here), just the paths and branch names those
// calls would have used. A project-scope stage in stage.ts needs this before
// every launch - which worktrees exist, to hand them to the CLI as --add-dir
// and to the worktree guard as write roots - and doing that with the async,
// git-touching openWorkspace on every stage attempt would mean shelling out to
// git (and, on a task whose workspace was already closed, silently recreating
// worktrees) just to read back paths this function can compute from the row.
export function workspaceLayout(taskId: number): Workspace {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) throw new HttpError(404, 'task not found');
  const repos = workspaceRepos(task.project_id);
  const dir = workspaceDir(task);
  const repoCount = repoCountFor(repos);
  return { dir, repos: repos.map(repo => repoEntry(dir, task, repo, repoCount, null)) };
}

// Removes every worktree the workspace holds and the workspace directory
// itself. Branches are left alone - finalize.ts is what decides whether a
// task's branches still have a home (an open PR, a follow-up) once its runs
// are done, and closing a workspace does not mean a project-scope stage will
// never run again for this task.
export async function closeWorkspace(taskId: number): Promise<void> {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) return;
  const repos = workspaceRepos(task.project_id);
  const dir = workspaceDir(task);
  for (const repo of repos) {
    if (repo.is_reference) continue;
    await gitops.removeWorktree(repo.path, path.join(dir, slug(repo.name)));
  }
  fs.rmSync(dir, { recursive: true, force: true });
}
