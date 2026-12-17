import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { errorMessage } from '../util.js';
import type { MergeMethod } from '@friday/shared';

interface RunResult {
  stdout: string;
  stderr: string;
}

// tokenArgs() below smuggles a GitHub token into git as a `-c http...extraheader=`
// value rather than the URL, precisely so it never lands in .git/config or a
// remote URL that outlives the command. An error message that quotes the raw
// args back would undo that: it can end up in a task comment, a log, or an HTTP
// response. Mask any such flag before it reaches an Error, and belt-and-braces
// scrub the header value itself out of whatever text follows - Node's own
// "Command failed: ..." message (used when git prints nothing on stdout/stderr)
// echoes the full argv, extraheader included.
function redactArgs(args: string[]): string[] {
  return args.map((a, i) => (args[i - 1] === '-c' && a.includes('extraheader=') ? '<redacted>' : a));
}
const redactSecrets = (text: string): string =>
  text.replace(/Authorization: Basic \S+/g, 'Authorization: Basic <redacted>');

function runCmd(
  cmd: string,
  args: string[],
  opts: { cwd?: string; input?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      cmd,
      args,
      {
        cwd: opts.cwd,
        windowsHide: true,
        maxBuffer: 16 * 1024 * 1024,
        env: opts.env ? { ...process.env, ...opts.env } : undefined,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || stdout || err.message).trim();
          const e = new Error(redactSecrets(`${cmd} ${redactArgs(args).join(' ')} failed: ${detail}`));
          reject(e);
        } else {
          resolve({ stdout, stderr });
        }
      },
    );
    if (opts.input != null) child.stdin?.write(opts.input);
    child.stdin?.end();
  });
}

export const git = (args: string[], cwd: string): Promise<RunResult> => runCmd('git', args, { cwd });
const gitOk = (args: string[], cwd: string): Promise<boolean> =>
  git(args, cwd).then(
    () => true,
    () => false,
  );

export async function isGitRepo(dir: string): Promise<boolean> {
  if (!fs.existsSync(dir)) return false;
  return gitOk(['rev-parse', '--git-dir'], dir);
}

export async function defaultBranch(repoPath: string): Promise<string> {
  try {
    const { stdout } = await git(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'], repoPath);
    return stdout.trim().replace(/^origin\//, '');
  } catch {
    const { stdout } = await git(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath);
    return stdout.trim();
  }
}

export async function hasRemote(repoPath: string): Promise<boolean> {
  return gitOk(['remote', 'get-url', 'origin'], repoPath);
}

// The branch this clone's own working copy is checked out on right now, as
// opposed to defaultBranch's "what new task branches start from". Null when
// HEAD is detached or the folder is not a repository.
export async function currentBranch(repoPath: string): Promise<string | null> {
  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath).then(
    r => r.stdout.trim(),
    () => '',
  );
  return branch && branch !== 'HEAD' ? branch : null;
}

// Whether tracked files carry uncommitted changes - the `*` VS Code's status bar
// puts after the branch name. Untracked files are deliberately left out: looking
// for them is the expensive half of `git status`, and this is read for every
// repository of every project in the sidebar.
export async function isDirty(repoPath: string): Promise<boolean> {
  const status = await git(['status', '--porcelain', '--untracked-files=no'], repoPath).then(
    r => r.stdout,
    () => '',
  );
  return status.trim().length > 0;
}

// Move a clone's own working copy onto another branch. git refuses the unsafe
// cases itself - uncommitted work the switch would overwrite, or a branch one of
// Friday's run worktrees already holds - and the caller reports what it said.
export async function checkout(repoPath: string, branch: string): Promise<void> {
  await git(['checkout', branch], repoPath);
}

// Branch names a task can start from: remote heads (as of the last fetch) plus
// local branches, minus Friday's own task branches and HEAD noise.
export async function listBranches(repoPath: string): Promise<string[]> {
  const seen = new Set<string>();
  try {
    const { stdout } = await git(['branch', '-r', '--format', '%(refname:short)'], repoPath);
    for (const l of stdout.split('\n')) {
      const t = l.trim();
      if (t && !t.includes('->')) seen.add(t.replace(/^origin\//, ''));
    }
  } catch {
    /* no remote */
  }
  try {
    const { stdout } = await git(['branch', '--format', '%(refname:short)'], repoPath);
    for (const l of stdout.split('\n')) {
      const t = l.trim();
      if (t) seen.add(t);
    }
  } catch {
    /* not a repo yet */
  }
  return [...seen].filter(b => b && b !== 'HEAD' && !b.startsWith('friday/')).sort();
}

// The branch new task branches start from: the repo's configured choice when it
// still exists, the repo's own default otherwise.
export async function resolveBaseBranch(repoPath: string, preferred?: string | null): Promise<string> {
  const p = String(preferred ?? '').trim();
  if (p && (await listBranches(repoPath)).includes(p)) return p;
  return defaultBranch(repoPath);
}

export async function branchExists(repoPath: string, branch: string): Promise<boolean> {
  return gitOk(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repoPath);
}

// Idempotent: reuses an existing worktree directory, revives a stale branch,
// or creates a fresh branch off base.
// Files Friday stages into a worktree for an agent to read - attached files and
// referenced documents - must never reach a commit. info/exclude lives in the
// common git dir, so one entry covers every worktree of the repo and nothing is
// written into the user's repository itself. `.friday/out/` is where a
// project-scope stage writes its report (docs/product-tasks-plan.md, Phase 2c);
// Friday imports that file as a task doc and it must never land in a commit either.
// `e2e-evidence/` is the recorder's output folder (screenshots, videos, manifests);
// Friday collects it from the worktree, so it is never product source.
export const STAGED_EXCLUDES = ['.friday/attachments/', '.friday/docs/', '.friday/out/', 'e2e-evidence/'];

export async function excludeStagedFiles(repoPath: string): Promise<void> {
  const { stdout } = await git(['rev-parse', '--git-common-dir'], repoPath);
  const file = path.join(path.resolve(repoPath, stdout.trim()), 'info', 'exclude');
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const lines = existing.split(/\r?\n/).map(l => l.trim());
  const missing = STAGED_EXCLUDES.filter(e => !lines.includes(e));
  if (!missing.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const sep = existing && !existing.endsWith('\n') ? '\n' : '';
  fs.appendFileSync(file, `${sep}${missing.join('\n')}\n`);
}

export async function ensureWorktree(
  repoPath: string,
  wtPath: string,
  branch: string,
  base: string,
): Promise<'existing' | 'reattached' | 'created'> {
  await excludeStagedFiles(repoPath).catch(() => {
    /* a run must not fail over a hygiene file */
  });
  if (fs.existsSync(path.join(wtPath, '.git'))) return 'existing';
  await git(['worktree', 'prune'], repoPath).catch(() => {});
  clearStaleWorktreeDir(wtPath);
  fs.mkdirSync(path.dirname(wtPath), { recursive: true });
  if (await branchExists(repoPath, branch)) {
    await git(['worktree', 'add', wtPath, branch], repoPath);
    return 'reattached';
  }
  await git(['worktree', 'add', '-b', branch, wtPath, base], repoPath);
  return 'created';
}

// A worktree may hold a link to a directory outside it - the video workspace's
// node_modules junction, which borrows the repository's own install. Git for
// Windows deletes a junction by walking into its target, so removing the
// worktree with the link still in place empties the repository's node_modules
// (and, on a long path, stops half way and leaves the worktree behind without
// its .git file). The links go first, as links, so only the worktree's own
// files are ever deleted.
function unlinkDirectoryLinks(wtPath: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(wtPath, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(wtPath, entry.name);
    try {
      if (fs.lstatSync(full).isSymbolicLink()) fs.rmSync(full);
    } catch {
      /* a link that cannot be removed is left for git to report */
    }
  }
}

export async function removeWorktree(repoPath: string, wtPath: string): Promise<void> {
  unlinkDirectoryLinks(wtPath);
  await git(['worktree', 'remove', '--force', wtPath], repoPath).catch(() => {});
  await git(['worktree', 'prune'], repoPath).catch(() => {});
  // Git stops at a path Windows cannot delete in one piece; what is left is the
  // worktree's own files (the links are gone), and a leftover folder would make
  // the next `worktree add` for this branch refuse to start.
  clearStaleWorktreeDir(wtPath);
}

// A folder at a worktree's path with no .git file in it is what a removal that
// stopped half way leaves behind. Its links go first (see above), and a Windows
// lock held for a moment by a scanner is retried; a folder that still will not
// go is left, and the next ensureWorktree tries again.
function clearStaleWorktreeDir(wtPath: string): void {
  if (!fs.existsSync(wtPath) || fs.existsSync(path.join(wtPath, '.git'))) return;
  unlinkDirectoryLinks(wtPath);
  try {
    fs.rmSync(wtPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    /* still locked */
  }
}

export async function deleteBranch(repoPath: string, branch: string): Promise<void> {
  await git(['branch', '-D', branch], repoPath).catch(() => {});
}

// Merge another branch (the base branch, when a PR has conflicts) into the branch checked out
// at wtPath. On conflict the merge is left in progress for a resolver.
export async function mergeBranch(
  wtPath: string,
  branch: string,
  message: string,
  author?: Author | null,
): Promise<{ ok: boolean; conflicts: string[] }> {
  try {
    await git([...authorArgs(author), 'merge', '--no-ff', '-m', message, branch], wtPath);
    return { ok: true, conflicts: [] };
  } catch {
    return { ok: false, conflicts: await conflictedFiles(wtPath) };
  }
}

export async function conflictedFiles(wtPath: string): Promise<string[]> {
  const { stdout } = await git(['diff', '--name-only', '--diff-filter=U'], wtPath).catch(
    () => ({ stdout: '' }) as RunResult,
  );
  return stdout
    .split('\n')
    .map(s => s.trim())
    .filter(Boolean);
}

export async function mergeInProgress(wtPath: string): Promise<boolean> {
  return gitOk(['rev-parse', '-q', '--verify', 'MERGE_HEAD'], wtPath);
}

export async function concludeMerge(wtPath: string, author?: Author | null): Promise<void> {
  await git([...authorArgs(author), 'commit', '--no-edit'], wtPath);
}

export async function abortMerge(wtPath: string): Promise<void> {
  await git(['merge', '--abort'], wtPath).catch(() => {});
}

// Who a commit is authored by. Passed per command rather than written into the
// repo's config, so the same clone can be committed to as two different accounts
// by two different projects without either one leaving a trace behind.
export interface Author {
  name: string;
  email: string;
}

function authorArgs(author?: Author | null): string[] {
  if (!author?.name || !author?.email) return [];
  return ['-c', `user.name=${author.name}`, '-c', `user.email=${author.email}`];
}

export async function commitAll(wtPath: string, message: string, author?: Author | null): Promise<boolean> {
  await git(['add', '-A'], wtPath);
  const nothingStaged = await gitOk(['diff', '--cached', '--quiet'], wtPath);
  if (nothingStaged) return false;
  await git([...authorArgs(author), 'commit', '-m', message], wtPath);
  return true;
}

export async function aheadCount(wtPath: string, base: string): Promise<number> {
  try {
    const { stdout } = await git(['rev-list', '--count', `${base}..HEAD`], wtPath);
    return Number(stdout.trim()) || 0;
  } catch {
    return 0;
  }
}

// The mirror of aheadCount: how many commits `ref` carries that the branch
// checked out at wtPath does not - what a merge from it would bring in. Zero
// means the branch is already up to date with it (docs/workflow-simplification-plan.md,
// Phase 1a: the finalize sync asks this before it merges anything).
export async function behindCount(wtPath: string, ref: string): Promise<number> {
  try {
    const { stdout } = await git(['rev-list', '--count', `HEAD..${ref}`], wtPath);
    return Number(stdout.trim()) || 0;
  } catch {
    return 0;
  }
}

// Whether a ref resolves to a commit here - a local branch, or `origin/<branch>`
// in a clone that has one and has been fetched.
export async function refExists(wtPath: string, ref: string): Promise<boolean> {
  return gitOk(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], wtPath);
}

export async function diffVsBase(wtPath: string, base: string): Promise<{ diff: string; stat: string; ahead: number }> {
  const ahead = await aheadCount(wtPath, base);
  const range = ahead > 0 ? `${base}...HEAD` : base;
  const [diff, stat] = await Promise.all([
    git(['-c', 'core.quotepath=false', 'diff', range], wtPath).then(
      r => r.stdout,
      () => '',
    ),
    git(['-c', 'core.quotepath=false', 'diff', '--stat', range], wtPath).then(
      r => r.stdout,
      () => '',
    ),
  ]);
  return { diff, stat, ahead };
}

// What a stage left in the working tree, committed or not, against where the
// branch forked from base. Stages do not commit, so diffVsBase's `base...HEAD`
// would show a judge nothing for most of them; this is the diff a judge reads.
export async function workingDiffVsBase(wtPath: string, base: string): Promise<{ diff: string; untracked: string[] }> {
  const mergeBase = await git(['merge-base', base, 'HEAD'], wtPath).then(
    r => r.stdout.trim(),
    () => base,
  );
  const diff = await git(['-c', 'core.quotepath=false', 'diff', mergeBase], wtPath).then(
    r => r.stdout,
    () => '',
  );
  const untracked = await git(['ls-files', '--others', '--exclude-standard'], wtPath).then(
    r =>
      r.stdout
        .split('\n')
        .map(l => l.trim())
        .filter(Boolean),
    () => [],
  );
  return { diff, untracked };
}

export async function push(wtPath: string, branch: string, token?: string | null): Promise<void> {
  await runCmd('git', [...tokenArgs(token), 'push', '-u', 'origin', `HEAD:${branch}`], { cwd: wtPath });
}

// gh reads GH_TOKEN before it reads its own keyring, so handing it one account's
// token is how a project acts as that account without `gh auth switch` changing
// which account the person's own terminal uses. No token means the ambient
// behaviour: whichever account gh has active.
function ghEnv(token?: string | null): NodeJS.ProcessEnv | undefined {
  return token ? { GH_TOKEN: token, GITHUB_TOKEN: token, GH_HOST: 'github.com' } : undefined;
}

// The open PR for a branch, if one exists; reruns and follow-ups push to the
// same branch, so the original PR simply gains commits instead of a failed
// duplicate create.
export async function prUrlForBranch(cwd: string, branch: string, token?: string | null): Promise<string | null> {
  try {
    const { stdout } = await runCmd(
      'gh',
      ['pr', 'view', branch, '--json', 'url,state', '-q', '[.url, .state] | @tsv'],
      { cwd, env: ghEnv(token) },
    );
    const [url, state] = stdout.trim().split('\t');
    return url && state === 'OPEN' ? url : url && state === 'MERGED' ? url : url || null;
  } catch {
    return null;
  }
}

export async function prState(
  cwd: string,
  url: string,
  token?: string | null,
): Promise<{ state: string; mergedAt: string | null } | null> {
  try {
    const { stdout } = await runCmd('gh', ['pr', 'view', url, '--json', 'state,mergedAt'], { cwd, env: ghEnv(token) });
    const j = JSON.parse(stdout) as { state?: string; mergedAt?: string | null };
    return { state: String(j.state ?? ''), mergedAt: j.mergedAt ?? null };
  } catch {
    return null;
  }
}

// Whether GitHub thinks a PR can be merged right now, straight from its own
// mergeability computation rather than inferred from a failed merge attempt -
// 'CONFLICTING' is unambiguous where a failed `gh pr merge` could equally mean
// a blocked check or a merge queue.
export async function prMergeable(
  cwd: string,
  url: string,
  token?: string | null,
): Promise<{ mergeable: string; mergeStateStatus: string } | null> {
  try {
    const { stdout } = await runCmd('gh', ['pr', 'view', url, '--json', 'mergeable,mergeStateStatus'], {
      cwd,
      env: ghEnv(token),
    });
    const j = JSON.parse(stdout) as { mergeable?: string; mergeStateStatus?: string };
    return { mergeable: String(j.mergeable ?? ''), mergeStateStatus: String(j.mergeStateStatus ?? '') };
  } catch {
    return null;
  }
}

// Merges a PR on GitHub itself (as opposed to mergeBranch, which merges locally
// between worktrees). The project's merge method picks the flag; a squash may
// carry the subject and body of the one commit it lands as (GitHub's default,
// the PR title and commit list, is used for whichever is left out).
export interface MergePrOptions {
  method: MergeMethod;
  subject?: string;
  body?: string;
}

// The `gh pr merge` arguments for a method, split out so the mapping is testable
// without a GitHub. The body goes in on stdin (--body-file -), never as an
// argument, so a long run summary cannot hit an argument-length limit.
export function mergePrArgs(url: string, opts: MergePrOptions): { args: string[]; input?: string } {
  const args = ['pr', 'merge', url, `--${opts.method}`];
  if (opts.method !== 'squash') return { args };
  if (opts.subject?.trim()) args.push('--subject', opts.subject.trim());
  if (opts.body?.trim()) {
    args.push('--body-file', '-');
    return { args, input: opts.body.trim() };
  }
  return { args };
}

export async function mergePr(
  cwd: string,
  url: string,
  token: string | null | undefined,
  opts: MergePrOptions,
): Promise<{ ok: boolean; error?: string }> {
  try {
    const { args, input } = mergePrArgs(url, opts);
    await runCmd('gh', args, { cwd, env: ghEnv(token), input });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: errorMessage(err) };
  }
}

export async function createPr(
  wtPath: string,
  o: { title: string; body: string; base: string; head: string },
  token?: string | null,
): Promise<string> {
  const { stdout } = await runCmd(
    'gh',
    ['pr', 'create', '--title', o.title, '--base', o.base, '--head', o.head, '--body-file', '-'],
    { cwd: wtPath, input: o.body, env: ghEnv(token) },
  );
  const url = stdout
    .trim()
    .split(/\r?\n/)
    .reverse()
    .find(l => l.startsWith('http'));
  return url || stdout.trim();
}

// The current body of an open PR - read before folding in an updated
// cross-repository section (finalize.ts, Phase 4c of the product tasks plan),
// since `gh pr edit --body-file` replaces the whole body and the rest of it
// (the run summary, the evidence section) has to survive the edit intact.
// Null, rather than a thrown error, on any failure - the caller's job here is
// "leave the PR alone" whenever gh cannot say what it currently holds.
export async function prBody(cwd: string, url: string, token?: string | null): Promise<string | null> {
  try {
    const { stdout } = await runCmd('gh', ['pr', 'view', url, '--json', 'body', '-q', '.body'], {
      cwd,
      env: ghEnv(token),
    });
    return stdout.replace(/\r?\n$/, '');
  } catch {
    return null;
  }
}

// Rewrites an already-open PR's body. Every caller treats a rejected promise
// as a note on whichever run asked for the edit, never a failed finalize - a
// PR closed out from under Friday, or a `gh` that cannot reach GitHub right
// now, must not stop the branch, the commit, or this run's own PR from
// standing.
export async function editPrBody(cwd: string, url: string, body: string, token?: string | null): Promise<void> {
  await runCmd('gh', ['pr', 'edit', url, '--body-file', '-'], { cwd, input: body, env: ghEnv(token) });
}

// Which account a token actually belongs to, straight from gh, so the UI can show
// "pushes as X" rather than the login somebody typed. Null when gh cannot say.
export async function whoami(token?: string | null): Promise<string | null> {
  try {
    const { stdout } = await runCmd('gh', ['api', 'user', '-q', '.login'], { env: ghEnv(token) });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function clone(url: string, destDir: string): Promise<void> {
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  await runCmd('git', ['clone', url, destDir]);
}

export async function remoteUrl(repoPath: string): Promise<string | null> {
  return git(['remote', 'get-url', 'origin'], repoPath).then(
    r => r.stdout.trim(),
    () => null,
  );
}

// A user's GitHub token as a per-command HTTP header rather than part of the
// remote URL: it never reaches .git/config, so it cannot leak to the next person
// who opens the folder, and the header is scoped to github.com so a redirect
// elsewhere does not carry it along.
function tokenArgs(token: string | null | undefined): string[] {
  if (!token) return [];
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return ['-c', `http.https://github.com/.extraheader=Authorization: Basic ${basic}`];
}

export async function cloneWithToken(url: string, destDir: string, token?: string | null): Promise<void> {
  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  await runCmd('git', [...tokenArgs(token), 'clone', url, destDir]);
}

// Fast-forward the clone's checked-out branch. Local work is never discarded:
// a pull that would need a merge or rebase fails and the caller reports it.
export async function pullWithToken(repoPath: string, token?: string | null): Promise<void> {
  await runCmd('git', [...tokenArgs(token), 'pull', '--ff-only'], { cwd: repoPath });
}

// Fast-forward the repo's local `base` branch to match origin, whatever branch
// the clone's own working copy happens to be sitting on - a clone left checked
// out on some other branch (or one with no upstream to pull) still needs the
// base branch itself refreshed. `git fetch origin base:base` updates a local
// ref directly and stays fast-forward-only on its own, but git refuses to do
// that when the branch is the one currently checked out, so that one case
// still goes through a plain pull instead.
export async function refreshBaseBranch(repoPath: string, base: string, token?: string | null): Promise<void> {
  const current = await git(['rev-parse', '--abbrev-ref', 'HEAD'], repoPath).then(
    r => r.stdout.trim(),
    () => null,
  );
  if (current === base) {
    await pullWithToken(repoPath, token);
  } else {
    await runCmd('git', [...tokenArgs(token), 'fetch', 'origin', `${base}:${base}`], { cwd: repoPath });
  }
}

export async function fetchOrigin(repoPath: string, token?: string | null): Promise<void> {
  await runCmd('git', [...tokenArgs(token), 'fetch', 'origin'], { cwd: repoPath });
}
