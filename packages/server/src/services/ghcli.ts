import { execFile } from 'node:child_process';

// The GitHub CLI can hold several accounts at once - `gh auth login` run more
// than once leaves them all in the keyring, with one marked active. Friday reads
// that list so a project can choose which of them it pushes and opens pull
// requests as.
//
// Two things this deliberately never does. It never runs `gh auth switch`, because
// the active account is the person's own terminal setting and a background PR step
// has no business changing it; instead every command is handed a token through the
// environment. And it never stores a token: the login is what a project remembers,
// and the token is fetched from the CLI at the moment it is needed, so revoking it
// in `gh` revokes it in Friday too.

export interface GhAccount {
  login: string;
  active: boolean;
  scopes: string[];
}

interface Exec {
  code: number | string;
  out: string;
}

function exec(args: string[], timeoutMs = 10_000): Promise<Exec> {
  return new Promise(resolve => {
    execFile('gh', args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (err.code ?? 1) : 0, out: `${stdout ?? ''}${stderr ?? ''}` });
    });
  });
}

export async function available(): Promise<boolean> {
  return (await exec(['--version'], 5000)).code === 0;
}

// `gh auth status` prints a block per account. The shape has been stable for a
// long while, but it is human output, so every field is parsed defensively and a
// line that does not match is simply skipped rather than failing the whole list.
export function parseAuthStatus(text: string): GhAccount[] {
  const accounts: GhAccount[] = [];
  let current: GhAccount | null = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    // Recent gh says "Logged in to github.com account NAME (keyring)"; older
    // single-account output says "Logged in to github.com as NAME (oauth_token)".
    const login = /^[^\w]*Logged in to \S+ (?:account |as )?(\S+)/i.exec(line)?.[1];
    if (login) {
      current = { login: login.replace(/[()]/g, ''), active: false, scopes: [] };
      accounts.push(current);
      continue;
    }
    if (!current) continue;
    if (/^-?\s*Active account:\s*true$/i.test(line)) current.active = true;
    const scopes = /^-?\s*Token scopes:\s*(.*)$/i.exec(line)?.[1];
    if (scopes)
      current.scopes = scopes
        .split(',')
        .map(s => s.trim().replace(/^'|'$/g, ''))
        .filter(Boolean);
  }
  // One account and nothing saying otherwise is the active one.
  if (accounts.length === 1) accounts[0].active = true;
  return accounts;
}

export async function listAccounts(hostname = 'github.com'): Promise<GhAccount[]> {
  const res = await exec(['auth', 'status', '--hostname', hostname]);
  // A non-zero exit means "no accounts on this host", which is an empty list, not
  // an error: the caller falls back to whatever ambient credentials git has.
  return res.code === 0 ? parseAuthStatus(res.out) : [];
}

// ---------- the cached roster ----------
//
// `available()` and `listAccounts()` each spawn `gh`, and the Settings page asked
// for both on every visit, which is why it used to spin for several seconds. The
// roster changes only when somebody signs an account in or out - both of which
// already go through Friday - so a snapshot is cached here and only recomputed
// when the Settings page's Refresh button is pressed, or right after Friday
// itself changes something (a sign-out, a newly launched sign-in).

export interface AccountsSnapshot {
  available: boolean;
  accounts: GhAccount[];
}

let cachedAccounts: AccountsSnapshot | null = null;

async function computeAccounts(hostname = 'github.com'): Promise<AccountsSnapshot> {
  const isAvailable = await available();
  const accounts = isAvailable ? await listAccounts(hostname) : [];
  return { available: isAvailable, accounts };
}

/** The last computed roster, computing it once if nothing has run yet. */
export async function getCachedAccounts(hostname = 'github.com'): Promise<AccountsSnapshot> {
  if (!cachedAccounts) cachedAccounts = await computeAccounts(hostname);
  return cachedAccounts;
}

/** Recomputes the roster now and replaces the cache. */
export async function refreshAccounts(hostname = 'github.com'): Promise<AccountsSnapshot> {
  cachedAccounts = await computeAccounts(hostname);
  return cachedAccounts;
}

// Reading a settings page asks for the same token two or three times over, and
// each ask is a process spawn. A minute is short enough that signing an account
// out of gh still takes effect while you watch, and long enough that a page load
// costs one spawn rather than three. Only successes are cached: a failure has to
// stay live, or a freshly signed-in account would look missing for a minute.
const tokenCache = new Map<string, { token: string; at: number }>();
const TOKEN_TTL = 60_000;

// The token for one specific account, without disturbing which one is active.
// Null when gh does not know that account (it was logged out elsewhere), so the
// caller can fall back instead of pushing as the wrong person.
export async function tokenFor(login: string, hostname = 'github.com'): Promise<string | null> {
  if (!/^[A-Za-z0-9-]{1,39}$/.test(login)) return null;
  const key = `${hostname}/${login}`;
  const hit = tokenCache.get(key);
  if (hit && Date.now() - hit.at < TOKEN_TTL) return hit.token;

  const res = await exec(['auth', 'token', '--hostname', hostname, '--user', login]);
  const token = res.out.trim().split(/\r?\n/)[0]?.trim() ?? '';
  if (res.code !== 0 || !/^\S{8,}$/.test(token)) {
    tokenCache.delete(key);
    return null;
  }
  tokenCache.set(key, { token, at: Date.now() });
  return token;
}

// Drop a cached token immediately - used when a project is pinned to an account,
// so the very next command re-reads it rather than trusting a minute-old answer.
export function forgetToken(login: string, hostname = 'github.com'): void {
  tokenCache.delete(`${hostname}/${login}`);
}

// Sign one account out of the CLI. Naming the account makes this the one auth
// command that needs no terminal: with --user there is nothing to prompt for.
// It only removes the local credential - the token itself is revoked on GitHub,
// under Settings > Applications, not from here.
export async function logout(login: string, hostname = 'github.com'): Promise<void> {
  if (!/^[A-Za-z0-9-]{1,39}$/.test(login)) throw new Error(`"${login}" is not a GitHub login`);
  const res = await exec(['auth', 'logout', '--hostname', hostname, '--user', login], 20_000);
  forgetToken(login, hostname);
  if (res.code !== 0)
    throw new Error(res.out.trim().split(/\r?\n/).slice(-2).join(' ') || `gh auth logout failed for ${login}`);
}
