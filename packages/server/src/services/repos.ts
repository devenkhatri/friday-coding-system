import fs from 'node:fs';
import path from 'node:path';
import { many, one, parseJson, update } from '../db.js';
import type { ProjectRow, RepoRow } from '../db/rows.js';
import { HttpError, errorMessage, nowIso } from '../util.js';
import * as gitops from './gitops.js';
import * as github from './github.js';
import * as ghIdentity from './githubIdentity.js';
import { REPO_ROLES, type Repo, type RepoHead, type RepoRole } from '@friday/shared';

// The one place a repository row becomes the payload the web reads. The row
// keeps `consumes` as a JSON string and `role`/`role_source` as plain TEXT;
// the payload has the parsed list and the narrowed unions, so a caller never
// re-parses a column or widens a type by spreading the row.

export function isRepoRole(value: unknown): value is RepoRole {
  return typeof value === 'string' && (REPO_ROLES as readonly string[]).includes(value);
}

// A product repository is one a task's code lives in: not a reference checkout
// (someone else's, read only) and not Friday's own video workspace. Every place
// that counts or lists "the project's repositories" for a task, a worktree or
// the code map goes through this or PRODUCT_REPO_WHERE, so a video repository is
// never mistaken for the product. docs/video-plan.md, Sub-project 2.
export function isProductRepo(repo: Pick<RepoRow, 'is_reference' | 'role'>): boolean {
  return !repo.is_reference && repo.role !== 'video';
}

// The same rule as SQL. `role` is nullable, and a NULL role is a product repository.
export const PRODUCT_REPO_WHERE = "is_reference = 0 AND COALESCE(role, '') <> 'video'";

export function repoConsumes(row: Pick<RepoRow, 'consumes'>): number[] {
  const list = parseJson<unknown>(row.consumes, []);
  return Array.isArray(list) ? list.filter((id): id is number => Number.isInteger(id)) : [];
}

// docs/product-tasks-plan.md, Phase 4c: the order a task's pull requests
// merge in, and the order Merge All takes them - a repository comes after
// every repository it consumes, so a backend the web app consumes merges
// first. This is a different question from Phase 4a's `orderRepoWaves` (which
// repositories may *start* at once within one fan-out block): a merge is
// never parallel, so there is exactly one order rather than waves of it, tied
// by name rather than id so the order reads the same to a person regardless
// of when each repository was added to the project.
export function mergeOrder(projectId: number, repoIds: number[]): number[] {
  const remaining = new Set(repoIds);
  if (remaining.size <= 1) return [...remaining];

  const idList = [...remaining];
  const rows = many<Pick<RepoRow, 'id' | 'name' | 'consumes'>>(
    `SELECT id, name, consumes FROM repos WHERE project_id = ? AND id IN (${idList.map(() => '?').join(',')})`,
    projectId,
    ...idList,
  );
  const byId = new Map(rows.map(r => [r.id, r]));
  const nameOf = (id: number): string => byId.get(id)?.name ?? String(id);
  // What each repository consumes, restricted to this same set - a `consumes`
  // edge to a repository outside repoIds is not an ordering constraint here.
  const dependsOn = new Map<number, Set<number>>();
  for (const id of idList) {
    const row = byId.get(id);
    const consumes = row ? repoConsumes(row) : [];
    dependsOn.set(id, new Set(consumes.filter(c => c !== id && remaining.has(c))));
  }

  const placed = new Set<number>();
  const order: number[] = [];
  while (remaining.size) {
    const free = idList.filter(id => remaining.has(id) && [...(dependsOn.get(id) ?? [])].every(dep => placed.has(dep)));
    // Nothing is free only when what is left forms a cycle; picking the
    // alphabetically-first of what remains still makes forward progress and
    // breaks the cycle the same way every time this project is asked.
    const candidates = free.length ? free : [...remaining];
    candidates.sort((a, b) => nameOf(a).localeCompare(nameOf(b)) || a - b);
    const next = candidates[0];
    order.push(next);
    placed.add(next);
    remaining.delete(next);
  }
  return order;
}

export interface TaskPr {
  repo_id: number;
  repo_name: string;
  repo_path: string;
  pr_url: string;
}

// Every pull request open right now for a task, one per repository - the
// latest run's URL when a rerun or follow-up reused the branch, same as the
// board's own `prsByTask` dedupe - in merge order. Shared by finalize.ts (the
// cross-repository section every PR body carries, and the run summary) and
// bulkMerge.ts (the order Merge All takes them), so there is exactly one place
// that turns "a task's runs" into "the task's PRs, in the order they merge".
export function taskPrs(taskId: number, projectId: number): TaskPr[] {
  const rows = many<TaskPr>(
    `SELECT r.repo_id AS repo_id, repos.name AS repo_name, repos.path AS repo_path, r.pr_url AS pr_url
     FROM runs r
     JOIN repos ON repos.id = r.repo_id
     JOIN (
       SELECT repo_id, MAX(id) AS mid FROM runs
       WHERE task_id = ? AND repo_id IS NOT NULL AND pr_url IS NOT NULL
       GROUP BY repo_id
     ) latest ON latest.mid = r.id
     WHERE r.task_id = ?`,
    taskId,
    taskId,
  );
  const order = mergeOrder(
    projectId,
    rows.map(r => r.repo_id),
  );
  const byRepo = new Map(rows.map(r => [r.repo_id, r]));
  return order.map(id => byRepo.get(id)).filter((r): r is TaskPr => Boolean(r));
}

export function repoPublic(row: RepoRow): Repo {
  return {
    ...row,
    source: row.source === 'github' ? 'github' : 'local',
    role: isRepoRole(row.role) ? row.role : null,
    role_source: row.role_source === 'set' ? 'set' : 'proposed',
    consumes: repoConsumes(row),
  };
}

// ---------- the working copy on disk ----------

// What each of a project's repositories is checked out on right now, for the
// status row under the project in the sidebar. Read live from git rather than
// from the row, because nothing tells Friday when somebody switches a branch in
// their own terminal. The project's default repository leads, since that is the
// one the row opens on.
export async function repoHeads(projectId: number): Promise<RepoHead[]> {
  const project = one<Pick<ProjectRow, 'default_repo_id'>>(
    'SELECT default_repo_id FROM projects WHERE id = ?',
    projectId,
  );
  const rows = many<RepoRow>('SELECT * FROM repos WHERE project_id = ? ORDER BY name COLLATE NOCASE', projectId);
  const heads = await Promise.all(
    rows.map(async (row): Promise<RepoHead> => {
      const cloned = fs.existsSync(path.join(row.path, '.git'));
      const [branch, dirty] = cloned
        ? await Promise.all([gitops.currentBranch(row.path), gitops.isDirty(row.path)])
        : [null, false];
      return {
        repo_id: row.id,
        name: row.name,
        branch,
        dirty,
        default_branch: row.default_branch,
        source: row.source === 'github' ? 'github' : 'local',
        has_remote: !!row.has_remote,
        cloned,
      };
    }),
  );
  const isDefault = (h: RepoHead): boolean => h.repo_id === project?.default_repo_id;
  return [...heads.filter(isDefault), ...heads.filter(h => !isDefault(h))];
}

// Check a branch out in the repository's own working copy - what the sidebar's
// branch switcher does. A run works in its own worktree, so this never moves
// what an agent is holding; git itself refuses when the branch is checked out in
// one of those worktrees, or when the switch would throw away uncommitted work.
export async function checkoutBranch(repo: RepoRow, branch: string): Promise<void> {
  const branches = await gitops.listBranches(repo.path);
  if (!branches.includes(branch)) throw new HttpError(400, `"${branch}" is not a branch of this repo`);
  try {
    await gitops.checkout(repo.path, branch);
  } catch (err) {
    // git says exactly why in its own words ("Your local changes would be
    // overwritten", "already used by worktree at ..."); that is the message the
    // person needs, not a generic failure.
    throw new HttpError(400, `could not switch ${repo.name} to ${branch}: ${errorMessage(err)}`);
  }
}

// "Sync" as both Settings > Repositories and the sidebar's status row offer it:
// clone the repo into the project folder if it is not there yet, or fast-forward
// the clone that already is. A reference repo is updated where it lives instead
// of being cloned a second time.
export async function syncRepo(repo: RepoRow, token: string | null): Promise<'cloned' | 'updated'> {
  if (fs.existsSync(path.join(repo.path, '.git'))) {
    await gitops.pullWithToken(repo.path, token);
    update('repos', repo.id, { last_synced_at: nowIso() });
    return 'updated';
  }
  if (repo.is_reference || !repo.clone_url) throw new HttpError(400, `${repo.path} is not a git repository`);
  if (fs.existsSync(repo.path) && fs.readdirSync(repo.path).length > 0) {
    throw new HttpError(400, `${repo.path} already exists and is not a clone of ${repo.full_name}`);
  }
  await gitops.cloneWithToken(repo.clone_url, repo.path, token);
  update('repos', repo.id, {
    default_branch: await gitops.defaultBranch(repo.path),
    has_remote: 1,
    last_synced_at: nowIso(),
  });
  return 'cloned';
}

// Who may pull what, and with whose credentials. A repository included from
// GitHub goes through the caller's own connection and their own access, exactly
// as it did when this lived in the GitHub route. A repository added by path is
// pulled with whatever credentials the caller happens to have - none is fine,
// since a remote that is not GitHub needs no token - because the point of the
// status row's sync button is that it works on the repos a project really has.
export async function syncForUser(projectId: number, userId: number, repo: RepoRow): Promise<'cloned' | 'updated'> {
  if (repo.source !== 'github') {
    if (!repo.has_remote) throw new HttpError(400, `${repo.name} has no remote to pull from`);
    const identity = await ghIdentity.readIdentity(projectId, userId);
    return syncRepo(repo, identity.token);
  }
  const { token, login } = await ghIdentity.requireReadToken(projectId, userId);
  if (!(await github.getRepo(token, repo.full_name!))) {
    throw new HttpError(403, `your GitHub account (${login}) has no access to ${repo.full_name}`);
  }
  return syncRepo(repo, token);
}

// What a repository is, and what it consumes: a person's or a role-inference
// agent's edit, never a bare route-level coercion. A route only gets this far
// once its own zod schema already narrowed `role` to REPO_ROLES or null, but
// `isRepoRole` is checked again here so a caller that is not an HTTP request
// (the repo_roles built-in agent, Phase 1b) gets the same guarantee.
export function setRepoRole(
  projectId: number,
  repoId: number,
  patch: { role?: RepoRole | null; consumes?: number[] },
): void {
  const dbPatch: Partial<RepoRow> = {};
  if (patch.role !== undefined) {
    if (patch.role !== null && !isRepoRole(patch.role)) throw new HttpError(400, 'invalid repository role');
    // A role someone chose, or explicitly cleared, is a decision - not a guess
    // Friday can second-guess on the next sync.
    dbPatch.role = patch.role;
    dbPatch.role_source = 'set';
  }
  if (patch.consumes !== undefined) {
    if (patch.consumes.includes(repoId)) throw new HttpError(400, 'a repository cannot consume itself');
    const validIds = new Set(
      many<Pick<RepoRow, 'id'>>('SELECT id FROM repos WHERE project_id = ?', projectId).map(r => r.id),
    );
    for (const id of patch.consumes) {
      if (!validIds.has(id)) throw new HttpError(400, `repo ${id} not found in this project`);
    }
    dbPatch.consumes = JSON.stringify(patch.consumes);
  }
  if (Object.keys(dbPatch).length) update('repos', repoId, dbPatch);
}
