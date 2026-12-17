import { Router } from 'express';
import { one } from '../db.js';
import { projectRole, requireProject, type AuthedRequest } from '../auth.js';
import * as repos from '../services/repos.js';
import { HttpError } from '../util.js';
import { id as idSchema, nonEmptyString, parseBody, parseParams, z } from '../validate.js';
import { emitState } from '../sse.js';
import type { RepoRow } from '../db/rows.js';
import type { ProjectRepoHeads } from '@friday/shared';

// A repository's working copy on disk: what it is checked out on, moving it onto
// another branch, and pulling. Registering, unregistering and the base branch new
// task branches start from live in `projects.ts`; what a GitHub account can reach
// lives in `github.ts`. The sidebar's status row and Settings > Repositories both
// go through exactly these endpoints, so neither grows its own idea of who may do
// what.
export const reposRouter = Router();

const projectParams = z.object({ id: idSchema });
const repoParams = projectParams.extend({ repoId: idSchema });
const checkoutBody = z.object({ branch: nonEmptyString(300) });

function repoOf(projectId: number, repoId: number): RepoRow {
  const repo = one<RepoRow>('SELECT * FROM repos WHERE id = ? AND project_id = ?', repoId, projectId);
  if (!repo) throw new HttpError(404, 'repo not found');
  return repo;
}

// Not `/repos/heads`: that would be read as a repo id by every sibling route.
reposRouter.get('/projects/:id/repo-heads', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const payload: ProjectRepoHeads = {
    admin: projectRole(user, projectId) === 'admin',
    repos: await repos.repoHeads(projectId),
  };
  res.json(payload);
});

// Switching the working copy is a project admin's call: everyone in the project
// shares this one checkout, and a run's worktrees branch off it.
reposRouter.post('/projects/:id/repos/:repoId/checkout', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId, repoId } = parseParams(repoParams, req.params);
  requireProject(user, projectId, { admin: true });
  const repo = repoOf(projectId, repoId);
  const { branch } = parseBody(checkoutBody, req.body);
  await repos.checkoutBranch(repo, branch);
  emitState({ project_id: projectId });
  res.json({ ok: true, branch, note: 'the working copy moved; runs in progress keep the worktree they started in' });
});

// Pulling is open to any member - it only ever fast-forwards, and it goes out
// with the caller's own credentials.
reposRouter.post('/projects/:id/repos/:repoId/sync', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId, repoId } = parseParams(repoParams, req.params);
  requireProject(user, projectId);
  const repo = repoOf(projectId, repoId);
  const action = await repos.syncForUser(projectId, user.id, repo);
  emitState({ project_id: projectId });
  res.json({ ok: true, action, repo: repos.repoPublic(repoOf(projectId, repoId)) });
});
