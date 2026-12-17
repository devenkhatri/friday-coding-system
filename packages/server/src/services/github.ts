import { getSetting } from '../db.js';
import { HttpError } from '../util.js';

// Thin client for the GitHub OAuth App web flow and the few REST endpoints the
// per-project connection needs. One OAuth App is registered once by the instance
// owner in Settings; every user then connects their own account per project with
// a single click, and Friday only ever acts through that user's own token.

const API = 'https://api.github.com';
const HEADERS = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };

export interface GithubRepo {
  full_name: string;
  name: string;
  clone_url: string;
  default_branch: string;
  private: boolean;
  description: string;
  pushed_at: string | null;
}

// name and email are what a commit made as this account is signed with. Both are
// null on an account that keeps them private, and the caller then falls back to
// the noreply form GitHub itself uses.
export interface GithubUser {
  id: number;
  login: string;
  avatar_url: string;
  name: string | null;
  email: string | null;
}

// The fields read out of GitHub's OAuth token-exchange response.
interface GithubTokenResponse {
  access_token?: string;
  scope?: string;
  error_description?: string;
}

// The fields read out of a GitHub REST API repo object (list or single).
interface GithubRepoApi {
  full_name: string;
  name: string;
  clone_url: string;
  default_branch?: string | null;
  private?: boolean;
  description?: string | null;
  pushed_at?: string | null;
}

export function isConfigured(): boolean {
  return !!(getSetting('github_client_id') && getSetting('github_client_secret'));
}

export function clientId(): string {
  const id = getSetting('github_client_id');
  if (!id)
    throw new HttpError(400, 'GitHub is not configured on this instance; an admin adds an OAuth App in Settings');
  return id;
}

async function apiGet<T>(token: string, path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, { headers: { ...HEADERS, Authorization: `Bearer ${token}` } });
  if (res.status === 401) throw new HttpError(401, 'your GitHub connection is no longer valid; connect again');
  if (!res.ok) throw new HttpError(res.status === 404 ? 404 : 400, `GitHub API ${path} failed (${res.status})`);
  return (await res.json()) as T;
}

// Exchanges the ?code= from the callback for the user's access token.
export async function exchangeCode(code: string, redirectUri: string): Promise<{ token: string; scope: string }> {
  const secret = getSetting('github_client_secret');
  if (!secret) throw new HttpError(400, 'GitHub is not configured on this instance');
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: clientId(), client_secret: secret, code, redirect_uri: redirectUri }),
  });
  const body = (await res.json().catch(() => ({}))) as GithubTokenResponse;
  if (!res.ok || !body.access_token) {
    throw new HttpError(
      400,
      `GitHub token exchange failed${body.error_description ? `: ${body.error_description}` : ''}`,
    );
  }
  return { token: body.access_token, scope: body.scope ?? '' };
}

export function viewer(token: string): Promise<GithubUser> {
  return apiGet<GithubUser>(token, '/user');
}

const shape = (r: GithubRepoApi): GithubRepo => ({
  full_name: r.full_name,
  name: r.name,
  clone_url: r.clone_url,
  default_branch: r.default_branch ?? 'main',
  private: !!r.private,
  description: r.description ?? '',
  pushed_at: r.pushed_at ?? null,
});

// Every repo the token can reach - owned, collaborated on, and through org teams -
// most recently pushed first, which is the order the picker wants.
export async function listRepos(token: string, maxPages = 4): Promise<GithubRepo[]> {
  const out: GithubRepo[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = await apiGet<GithubRepoApi[]>(
      token,
      `/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member&page=${page}`,
    );
    out.push(...batch.map(shape));
    if (batch.length < 100) break;
  }
  return out;
}

// The repo as this token sees it, or null when the account has no access to it.
// This is the gate on cloning: a teammate only ever fetches what their own
// account can already read.
export async function getRepo(token: string, fullName: string): Promise<GithubRepo | null> {
  try {
    return shape(await apiGet<GithubRepoApi>(token, `/repos/${fullName}`));
  } catch (err) {
    if (err instanceof HttpError && (err.status === 404 || err.status === 403)) return null;
    throw err;
  }
}
