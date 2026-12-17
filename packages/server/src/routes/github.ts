import { Router, type Request } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { one, many, insert, run, update } from '../db.js';
import { requireProject, requireInstanceAdmin, type AuthedRequest } from '../auth.js';
import * as github from '../services/github.js';
import * as ghcli from '../services/ghcli.js';
import * as ghIdentity from '../services/githubIdentity.js';
import * as gitops from '../services/gitops.js';
import { syncRepo } from '../services/repos.js';
import { projectDir } from '../env.js';
import { HttpError, nowIso } from '../util.js';
import { id as idSchema, nonEmptyString, parseBody, parseParams, parseQuery, trimmedString, z } from '../validate.js';
import { emitState } from '../sse.js';
import type { ProjectRow, RepoRow } from '../db/rows.js';
import type { GhAccountRoster, GithubPanel, GithubRepoOption } from '@friday/shared';

export const githubRouter = Router();

const STATE_COOKIE = 'friday_github_state';

// ---------- request shapes ----------
//
// Every handler below parses its params, query and body through one of these before
// it touches the database. Checks a schema cannot make - that the connected account
// can actually reach a repo, that a path is a git repository - stay in the handler,
// after the parse, with the wording they always had.

const projectParams = z.object({ id: idSchema });
const repoParams = projectParams.extend({ repoId: idSchema });

export interface Connection {
  id: number;
  project_id: number;
  user_id: number;
  login: string;
  avatar_url: string | null;
  access_token: string;
  created_at: string;
}

function findConnection(projectId: number, userId: number): Connection | null {
  return one<Connection>('SELECT * FROM github_connections WHERE project_id = ? AND user_id = ?', projectId, userId);
}

// Every fetch goes through the caller's own connection, so a project member who
// has not connected yet cannot ride on a teammate's token
// (`ghIdentity.requireReadToken`, shared with the repo sync in `repos.ts`).

function project(req: Request, opts: { admin?: boolean } = {}): ProjectRow {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId, opts);
  return one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId)!;
}

// github.com/owner/repo, git@github.com:owner/repo.git and the https clone URL
// all name the same repo; compare them on that owner/name alone.
function remoteSlug(url: string | null): string | null {
  if (!url) return null;
  const m = /github\.com[/:]([^/]+\/[^/]+?)(?:\.git)?\/?$/i.exec(url.trim());
  return m ? m[1].toLowerCase() : null;
}

// ---------- connect / disconnect ----------

// The one-click connect: bounce the browser to GitHub and come back with a token
// bound to this user and this project. The project id rides in `state` because an
// OAuth App has a single callback URL; the nonce half is the CSRF check.
const connectQuery = z.object({ project_id: idSchema });

githubRouter.get('/github/connect', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { project_id: projectId } = parseQuery(connectQuery, req.query);
  requireProject(user, projectId);
  const nonce = crypto.randomBytes(16).toString('hex');
  res.cookie(STATE_COOKIE, nonce, { httpOnly: true, sameSite: 'lax', maxAge: 600_000, path: '/' });
  const url =
    'https://github.com/login/oauth/authorize?' +
    new URLSearchParams({
      client_id: github.clientId(),
      redirect_uri: `${req.protocol}://${req.get('host')}/api/github/callback`,
      scope: 'repo read:org',
      state: `${nonce}.${projectId}`,
    }).toString();
  res.redirect(url);
});

// state and code are compared/forwarded as opaque strings, never parsed apart.
const callbackQuery = z.object({
  state: z.string().default(''),
  code: z.string().default(''),
});

githubRouter.get('/github/callback', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { state, code } = parseQuery(callbackQuery, req.query);
  const [nonce, rawProjectId] = state.split('.');
  const projectId = Number(rawProjectId);
  const cookies = req.cookies as Record<string, unknown> | undefined;
  if (!nonce || nonce !== cookies?.[STATE_COOKIE]) throw new HttpError(400, 'GitHub OAuth state mismatch');
  res.clearCookie(STATE_COOKIE, { path: '/' });
  requireProject(user, projectId);

  const { token, scope } = await github.exchangeCode(code, `${req.protocol}://${req.get('host')}/api/github/callback`);
  const viewer = await github.viewer(token);
  const existing = findConnection(projectId, user.id);
  if (existing) {
    update('github_connections', existing.id, {
      login: viewer.login,
      avatar_url: viewer.avatar_url,
      access_token: token,
      scope,
      created_at: nowIso(),
    });
  } else {
    insert('github_connections', {
      project_id: projectId,
      user_id: user.id,
      login: viewer.login,
      avatar_url: viewer.avatar_url,
      access_token: token,
      scope,
      created_at: nowIso(),
    });
  }
  emitState({ project_id: projectId }); // this project's connection changed
  res.redirect(`/projects/${projectId}/settings`);
});

githubRouter.delete('/projects/:id/github', (req, res) => {
  const user = (req as AuthedRequest).user;
  const p = project(req);
  run('DELETE FROM github_connections WHERE project_id = ? AND user_id = ?', p.id, user.id);
  emitState({ project_id: p.id });
  res.json({ ok: true });
});

// ---------- the project's GitHub panel ----------

// Connection state plus, for every included GitHub repo, whether this user's own
// account can reach it and whether its folder is on disk yet.
githubRouter.get('/projects/:id/github', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const p = project(req);
  const conn = findConnection(p.id, user.id);
  const repos = many<RepoRow>(`SELECT * FROM repos WHERE project_id = ? AND source = 'github' ORDER BY name`, p.id);
  // The same token the panel's actions would use, so "no access" here means the
  // sync button really would fail rather than describing a different account.
  const readToken = (await ghIdentity.readIdentity(p.id, user.id).catch(() => null))?.token ?? null;

  const state = await Promise.all(
    repos.map(async r => {
      const cloned = fs.existsSync(path.join(r.path, '.git'));
      const origin = cloned ? await gitops.remoteUrl(r.path) : null;
      // Null means unknown - not connected yet, or GitHub could not be asked right
      // now. Only a definite answer from GitHub greys a repo out.
      const access = readToken
        ? await github.getRepo(readToken, r.full_name!).then(
            x => !!x,
            () => null,
          )
        : null;
      return {
        id: r.id,
        access,
        cloned,
        // A reference path that does not point at this repo is the one thing a human
        // has to resolve by hand, so name it rather than silently pulling the wrong tree.
        // is_reference is an integer column, so this has to be coerced: a bare 0 here
        // is what `{st?.mismatch && ...}` renders as a stray "0" in Project Settings.
        mismatch: !!(cloned && r.is_reference && origin != null && remoteSlug(origin) !== remoteSlug(r.clone_url)),
      };
    }),
  );

  // Which of the machine's GitHub CLI accounts this project acts as, and which
  // ones it could act as. Read live from gh, so an account logged out in a
  // terminal shows up as missing here rather than failing at push time.
  const accounts = await ghcli.listAccounts().catch(() => []);
  const chosen = String(p.github_account ?? '').trim();

  const payload: GithubPanel = {
    configured: github.isConfigured(),
    connection: conn ? { login: conn.login, avatar_url: conn.avatar_url, connected_at: conn.created_at } : null,
    project_path: projectDir(p),
    repos: state,
    account: {
      chosen: chosen || null,
      // A project pinned to an account gh no longer holds: pushes will refuse
      // rather than go out as somebody else, so the panel has to say so.
      missing: !!chosen && !accounts.some(a => a.login.toLowerCase() === chosen.toLowerCase()),
      available: accounts,
      // What actually happens today if a run finished right now.
      effective:
        (await ghIdentity.writeIdentity(p.id, user.id).catch(() => null))?.login ??
        accounts.find(a => a.active)?.login ??
        null,
    },
  };
  res.json(payload);
});

// ---------- which account the project pushes as ----------

// The GitHub CLI accounts this machine holds, combined with which projects are
// pinned to each. `ghcli`'s cache means neither this nor the roster below ever
// shells out to `gh` on a plain page visit - only a refresh, an add, or a sign
// out does that.
function buildRoster(snapshot: ghcli.AccountsSnapshot): GhAccountRoster {
  const { available, accounts } = snapshot;
  const pinned = many<Pick<ProjectRow, 'id' | 'name' | 'github_account'>>(
    `SELECT id, name, github_account FROM projects WHERE github_account IS NOT NULL AND github_account != ''`,
  );
  const usedBy = (login: string) =>
    pinned
      .filter(p => String(p.github_account).toLowerCase() === login.toLowerCase())
      .map(p => ({ id: p.id, name: p.name }));

  return {
    available,
    accounts: accounts.map(a => ({ ...a, projects: usedBy(a.login) })),
    // A project pinned to an account gh no longer holds. Its runs stop rather than
    // pushing as somebody else, so Settings has to be able to say so out loud.
    orphaned: pinned
      .filter(p => !accounts.some(a => a.login.toLowerCase() === String(p.github_account).toLowerCase()))
      .map(p => ({ id: p.id, name: p.name, login: String(p.github_account) })),
  };
}

// Listed for project admins so they can pin a project to one of them, with the
// projects already using each account alongside - which is what makes signing
// one out a decision rather than a guess. Served from the cache.
githubRouter.get('/github/accounts', async (req, res) => {
  res.json(buildRoster(await ghcli.getCachedAccounts()));
});

// The Settings page's Refresh button: the one place this roster is allowed to
// shell out to `gh` again, since a plain page visit no longer does.
githubRouter.post('/github/accounts/refresh', async (req, res) => {
  res.json(buildRoster(await ghcli.refreshAccounts()));
});

// Adding an account is the `sign-in-github` setup step, started through
// POST /api/setup/steps/sign-in-github like every other one, so its device code
// and output land in a panel on the page rather than in a console window nobody
// can see. Running it once per account is what builds the list above; it is not a
// "switch", since the accounts already signed in stay signed in.

const accountLoginParams = z.object({ login: nonEmptyString() });
const forceQuery = z.object({ force: z.string().optional() });

githubRouter.delete('/github/accounts/:login', requireInstanceAdmin, async (req, res) => {
  const { login } = parseParams(accountLoginParams, req.params);
  const { force } = parseQuery(forceQuery, req.query);
  const accounts = await ghcli.listAccounts();
  const match = accounts.find(a => a.login.toLowerCase() === login.toLowerCase());
  if (!match) throw new HttpError(404, `the GitHub CLI does not hold an account called "${login}"`);

  // Signing out an account a project is pinned to breaks that project's pushes,
  // so it takes a deliberate second press rather than happening on the first.
  const inUse = many<Pick<ProjectRow, 'id' | 'name'>>(
    'SELECT id, name FROM projects WHERE lower(github_account) = lower(?)',
    match.login,
  );
  if (inUse.length && force !== '1') {
    throw new HttpError(
      409,
      `${match.login} is the account ${inUse.map(p => `"${p.name}"`).join(', ')} pushes as; signing it out stops their runs until another is chosen`,
    );
  }
  await ghcli.logout(match.login);
  ghIdentity.forgetAuthor(match.login);
  await ghcli.refreshAccounts(); // the cached roster no longer holds this account
  // Spans every project pinned to this account, not one - left unscoped.
  emitState();
  res.json({
    ok: true,
    note: inUse.length
      ? `${match.login} signed out of the GitHub CLI; ${inUse.map(p => `"${p.name}"`).join(', ')} now need another account chosen`
      : `${match.login} signed out of the GitHub CLI. Its token is still valid on GitHub until you revoke it under Settings > Applications.`,
  });
});

const accountBody = z.object({ login: trimmedString().default('') });

githubRouter.put('/projects/:id/github/account', async (req, res) => {
  const p = project(req, { admin: true });
  const { login } = parseBody(accountBody, req.body);
  if (!login) {
    update('projects', p.id, { github_account: null });
    emitState({ project_id: p.id });
    res.json({
      ok: true,
      account: null,
      note: 'this project now pushes as whichever account the GitHub CLI has active',
    });
    return;
  }
  const accounts = await ghcli.listAccounts();
  const match = accounts.find(a => a.login.toLowerCase() === login.toLowerCase());
  if (!match) {
    throw new HttpError(
      400,
      `the GitHub CLI does not hold an account called "${login}"; run "gh auth login" for it first`,
    );
  }
  // Prove the token works before pinning the project to it, so a stale keyring
  // entry is caught here rather than at the end of somebody's first run.
  const token = await ghcli.tokenFor(match.login);
  if (!token)
    throw new HttpError(400, `the GitHub CLI could not produce a token for ${match.login}; sign in to it again`);
  const confirmed = await gitops.whoami(token);
  if (confirmed && confirmed.toLowerCase() !== match.login.toLowerCase()) {
    throw new HttpError(400, `that token belongs to ${confirmed}, not ${match.login}`);
  }
  ghcli.forgetToken(match.login);
  ghIdentity.forgetAuthor(match.login);
  update('projects', p.id, { github_account: match.login });
  emitState({ project_id: p.id });
  res.json({
    ok: true,
    account: match.login,
    note: `pushes and pull requests from this project now go out as ${match.login}`,
  });
});

// The picker: everything the connected account can reach, minus what is already in.
githubRouter.get('/projects/:id/github/repos', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const p = project(req);
  const gh = await ghIdentity.requireReadToken(p.id, user.id);
  const included = new Set(
    many<Pick<RepoRow, 'full_name'>>(
      'SELECT full_name FROM repos WHERE project_id = ? AND full_name IS NOT NULL',
      p.id,
    ).map(r => String(r.full_name).toLowerCase()),
  );
  const repos = await github.listRepos(gh.token);
  const options: GithubRepoOption[] = repos.map(r => ({ ...r, included: included.has(r.full_name.toLowerCase()) }));
  res.json({ repos: options });
});

// ---------- include, reference ----------
//
// Pulling an already-included repo is `repos.ts`'s sync endpoint; including one
// here clones it through the same `repos.syncRepo`.

const includeRepoBody = z.object({ full_name: trimmedString().default('') });

githubRouter.post('/projects/:id/github/repos', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const p = project(req, { admin: true });
  const gh = await ghIdentity.requireReadToken(p.id, user.id);
  const { full_name: fullName } = parseBody(includeRepoBody, req.body);
  if (!/^[\w.-]+\/[\w.-]+$/.test(fullName)) throw new HttpError(400, 'full_name must look like owner/repo');

  const remote = await github.getRepo(gh.token, fullName);
  if (!remote) throw new HttpError(403, `your GitHub account (${gh.login}) has no access to ${fullName}`);
  if (one('SELECT id FROM repos WHERE project_id = ? AND lower(full_name) = lower(?)', p.id, fullName)) {
    throw new HttpError(400, `${fullName} is already in this project`);
  }
  if (one('SELECT id FROM repos WHERE project_id = ? AND name = ?', p.id, remote.name)) {
    throw new HttpError(400, `a repo named "${remote.name}" is already registered in this project`);
  }

  const repoId = insert('repos', {
    project_id: p.id,
    name: remote.name,
    path: path.join(projectDir(p), remote.name),
    full_name: remote.full_name,
    clone_url: remote.clone_url,
    source: 'github',
    default_branch: remote.default_branch,
    has_remote: 1,
    is_reference: 0,
    last_synced_at: null,
    created_at: nowIso(),
  });
  const action = await syncRepo(one<RepoRow>('SELECT * FROM repos WHERE id = ?', repoId)!, gh.token);
  emitState({ project_id: p.id });
  res.json({ repo: one('SELECT * FROM repos WHERE id = ?', repoId), action });
});

const referenceBody = z.object({ path: trimmedString(4000).default('') });

// Point a repo at a clone that already lives outside the project folder, or clear
// the override to go back to the folder Friday manages.
githubRouter.put('/projects/:id/repos/:repoId/reference', async (req, res) => {
  const p = project(req, { admin: true });
  const { repoId } = parseParams(repoParams, req.params);
  const repo = one<RepoRow>('SELECT * FROM repos WHERE id = ? AND project_id = ?', repoId, p.id);
  if (!repo) throw new HttpError(404, 'repo not found');
  if (repo.source !== 'github') throw new HttpError(400, 'only repos included from GitHub have a reference path');

  const { path: raw } = parseBody(referenceBody, req.body);
  if (!raw) {
    update('repos', repo.id, { is_reference: 0, path: path.join(projectDir(p), repo.name) });
    emitState({ project_id: p.id });
    res.json({ ok: true, repo: one('SELECT * FROM repos WHERE id = ?', repo.id) });
    return;
  }

  const refPath = path.resolve(raw);
  if (!(await gitops.isGitRepo(refPath))) throw new HttpError(400, `${refPath} is not a git repository`);
  const slug = remoteSlug(await gitops.remoteUrl(refPath));
  update('repos', repo.id, {
    path: refPath,
    is_reference: 1,
    default_branch: await gitops.defaultBranch(refPath),
    has_remote: (await gitops.hasRemote(refPath)) ? 1 : 0,
    last_synced_at: nowIso(),
  });
  emitState({ project_id: p.id });
  res.json({
    ok: true,
    repo: one('SELECT * FROM repos WHERE id = ?', repo.id),
    // Accepted either way; a mismatch is worth saying out loud, not worth blocking on.
    warning: slug && slug !== remoteSlug(repo.clone_url) ? `${refPath} tracks ${slug}, not ${repo.full_name}` : null,
  });
});
