import { one } from '../db.js';
import type { ProjectRow } from '../db/rows.js';
import { HttpError } from '../util.js';
import * as ghcli from './ghcli.js';
import * as github from './github.js';

// Who Friday acts as on GitHub. There are two roles here, and keeping them apart
// is the whole point:
//
//   READ  - what a person can see, clone and pull. Always that person's own
//           connection, never a teammate's, so nobody ever reaches a repo through
//           somebody else's access.
//   WRITE - who the project's branches, pushes and pull requests come from. This
//           is a property of the project, not of whoever happened to press the
//           button, so a project can be pinned to one GitHub account and every run
//           in it - including the ones the scheduler starts while nobody is
//           watching - lands as that account.
//
// A project picks its write account from the ones the GitHub CLI already holds on
// this machine (`gh auth login` run once per account). Friday stores only the
// login; the token is fetched from the CLI when a command needs it.

export type IdentitySource = 'project-account' | 'connection' | 'owner-connection' | 'gh-default' | 'none';

export interface Identity {
  /** Null means "use whatever ambient credentials git and gh already have". */
  token: string | null;
  login: string | null;
  source: IdentitySource;
}

const NONE: Identity = { token: null, login: null, source: 'none' };
const AMBIENT: Identity = { token: null, login: null, source: 'gh-default' };

const connection = (projectId: number, userId: number) =>
  one<{ login: string; access_token: string }>(
    'SELECT login, access_token FROM github_connections WHERE project_id = ? AND user_id = ?',
    projectId,
    userId,
  );

async function projectAccount(project: Pick<ProjectRow, 'github_account'> | null): Promise<Identity | null> {
  const login = String(project?.github_account ?? '').trim();
  if (!login) return null;
  const token = await ghcli.tokenFor(login);
  // The account was logged out of gh since it was chosen. Falling through to
  // whoever is active would push as the wrong person, so this stays a hard null
  // and the caller reports it.
  return token ? { token, login, source: 'project-account' } : null;
}

// The identity a person's own reads go through. The project's account only steps
// in when this instance has no OAuth App at all, because then there is no per-user
// identity to keep separate in the first place.
export async function readIdentity(projectId: number, userId: number): Promise<Identity> {
  const conn = connection(projectId, userId);
  if (conn) return { token: conn.access_token, login: conn.login, source: 'connection' };
  if (github.isConfigured()) return NONE;
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId);
  return (await projectAccount(project)) ?? AMBIENT;
}

// The same identity, but as a hard requirement: every "list what I can see",
// "clone this" and "pull this" path shares this one refusal, so a member who has
// not connected their own account can never ride on a teammate's token.
export async function requireReadToken(projectId: number, userId: number): Promise<{ token: string; login: string }> {
  const identity = await readIdentity(projectId, userId);
  if (identity.token && identity.login) return { token: identity.token, login: identity.login };
  throw new HttpError(
    403,
    github.isConfigured()
      ? 'connect your own GitHub account to this project first'
      : 'choose the GitHub account this project uses in Project settings, or sign one in with "gh auth login"',
  );
}

// The identity the project pushes and opens pull requests as. userId is null for
// runs the scheduler started, which is exactly why the project's own account comes
// first: an unattended run still has an account to be.
export async function writeIdentity(projectId: number, userId: number | null): Promise<Identity> {
  const project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId);
  const chosen = await projectAccount(project);
  if (chosen) return chosen;
  if (userId) {
    const conn = connection(projectId, userId);
    if (conn) return { token: conn.access_token, login: conn.login, source: 'connection' };
  }
  if (project?.created_by) {
    const conn = connection(projectId, Number(project.created_by));
    if (conn) return { token: conn.access_token, login: conn.login, source: 'owner-connection' };
  }
  return AMBIENT;
}

// Why a push or PR would go out as nobody in particular, in one sentence, for the
// run log. Empty when the identity is a real, resolved account.
export function unresolvedNote(project: Pick<ProjectRow, 'github_account'> | null, identity: Identity): string {
  const wanted = String(project?.github_account ?? '').trim();
  if (wanted && identity.source !== 'project-account') {
    return `this project is set to push as "${wanted}", but the GitHub CLI no longer holds that account; run "gh auth login" for it`;
  }
  return '';
}

// ---------- commit authorship ----------

// The name and email commits are signed with. Taken from the account itself so the
// commit is attributed to it on GitHub, and so a push cannot trip GitHub's private
// email protection: an account with a hidden address gets the noreply form GitHub
// itself uses, which is the numeric id plus the login.
export interface Author {
  name: string;
  email: string;
}

const authorCache = new Map<string, { author: Author; at: number }>();
const AUTHOR_TTL = 30 * 60 * 1000;

export async function authorFor(identity: Identity): Promise<Author | null> {
  if (!identity.token || !identity.login) return null;
  const hit = authorCache.get(identity.login);
  if (hit && Date.now() - hit.at < AUTHOR_TTL) return hit.author;
  try {
    const viewer = await github.viewer(identity.token);
    const author: Author = {
      name: viewer.name?.trim() || viewer.login,
      email: viewer.email?.trim() || `${viewer.id}+${viewer.login}@users.noreply.github.com`,
    };
    authorCache.set(identity.login, { author, at: Date.now() });
    return author;
  } catch {
    // Never block a commit on the API being unreachable; the machine's own git
    // identity is a perfectly good fallback.
    return null;
  }
}

export function forgetAuthor(login: string): void {
  authorCache.delete(login);
}
