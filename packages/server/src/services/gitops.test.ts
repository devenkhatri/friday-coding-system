import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  git,
  commitAll,
  mergeBranch,
  conflictedFiles,
  mergeInProgress,
  concludeMerge,
  abortMerge,
  deleteBranch,
  branchExists,
  remoteUrl,
  cloneWithToken,
  pullWithToken,
  refreshBaseBranch,
  mergePrArgs,
  listBranches,
  resolveBaseBranch,
  ensureWorktree,
  removeWorktree,
  excludeStagedFiles,
  STAGED_EXCLUDES,
} from './gitops.js';

// These wrap `git merge`/`git branch` directly, so real temp repos catch real
// conflict behavior a mock would just assert back at itself.
//
// Each test spawns a dozen real git processes, and on a busy machine (the full
// suite runs files in parallel) that has taken over vitest's 5 s default, so
// the timeout here is about process start-up, not about the code under test.
vi.setConfig({ testTimeout: 30_000 });

async function initRepo(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitops-test-'));
  await git(['init', '-q', '-b', 'main'], dir);
  await git(['config', 'user.email', 'test@example.com'], dir);
  await git(['config', 'user.name', 'Test'], dir);
  await git(['config', 'core.autocrlf', 'false'], dir);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'base\n');
  await git(['add', '-A'], dir);
  await git(['commit', '-q', '-m', 'initial'], dir);
  return dir;
}

test('mergeBranch merges a clean side branch and reports no conflicts', async () => {
  const dir = await initRepo();
  await git(['checkout', '-q', '-b', 'side'], dir);
  fs.writeFileSync(path.join(dir, 'other.txt'), 'from side\n');
  await git(['add', '-A'], dir);
  await git(['commit', '-q', '-m', 'side change'], dir);
  await git(['checkout', '-q', 'main'], dir);

  const result = await mergeBranch(dir, 'side', 'merge side');
  assert.equal(result.ok, true);
  assert.deepEqual(result.conflicts, []);
  assert.equal(fs.readFileSync(path.join(dir, 'other.txt'), 'utf8'), 'from side\n');
});

test('mergeBranch reports conflicts and leaves the merge in progress for a resolver', async () => {
  const dir = await initRepo();
  await git(['checkout', '-q', '-b', 'side'], dir);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'side change\n');
  await git(['add', '-A'], dir);
  await git(['commit', '-q', '-m', 'side change'], dir);
  await git(['checkout', '-q', 'main'], dir);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'main change\n');
  await git(['add', '-A'], dir);
  await git(['commit', '-q', '-m', 'main change'], dir);

  const result = await mergeBranch(dir, 'side', 'merge side');
  assert.equal(result.ok, false);
  assert.deepEqual(result.conflicts, ['file.txt']);
  assert.equal(await mergeInProgress(dir), true);
  assert.deepEqual(await conflictedFiles(dir), ['file.txt']);
});

test('abortMerge clears a conflicted merge in progress', async () => {
  const dir = await initRepo();
  await git(['checkout', '-q', '-b', 'side'], dir);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'side change\n');
  await git(['add', '-A'], dir);
  await git(['commit', '-q', '-m', 'side change'], dir);
  await git(['checkout', '-q', 'main'], dir);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'main change\n');
  await git(['add', '-A'], dir);
  await git(['commit', '-q', '-m', 'main change'], dir);
  await mergeBranch(dir, 'side', 'merge side');
  assert.equal(await mergeInProgress(dir), true);

  await abortMerge(dir);
  assert.equal(await mergeInProgress(dir), false);
  assert.deepEqual(await conflictedFiles(dir), []);
  assert.equal(fs.readFileSync(path.join(dir, 'file.txt'), 'utf8'), 'main change\n');
});

test('abortMerge is a no-op when there is nothing to abort', async () => {
  const dir = await initRepo();
  await assert.doesNotReject(abortMerge(dir));
});

test('concludeMerge commits a merge once the conflict is resolved by hand', async () => {
  const dir = await initRepo();
  await git(['checkout', '-q', '-b', 'side'], dir);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'side change\n');
  await git(['add', '-A'], dir);
  await git(['commit', '-q', '-m', 'side change'], dir);
  await git(['checkout', '-q', 'main'], dir);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'main change\n');
  await git(['add', '-A'], dir);
  await git(['commit', '-q', '-m', 'main change'], dir);
  await mergeBranch(dir, 'side', 'merge side');

  // Resolve the conflict the way reconcileMerge's agent would: write the
  // reconciled content, stage it, then conclude the in-progress merge.
  fs.writeFileSync(path.join(dir, 'file.txt'), 'reconciled\n');
  await git(['add', '-A'], dir);
  await concludeMerge(dir);

  assert.equal(await mergeInProgress(dir), false);
  const { stdout } = await git(['log', '-1', '--pretty=%P'], dir);
  assert.equal(stdout.trim().split(' ').length, 2); // a merge commit has two parents
});

test('deleteBranch removes a local branch', async () => {
  const dir = await initRepo();
  await git(['branch', 'throwaway'], dir);
  assert.equal(await branchExists(dir, 'throwaway'), true);

  await deleteBranch(dir, 'throwaway');
  assert.equal(await branchExists(dir, 'throwaway'), false);
});

test('deleteBranch does not throw for a branch that does not exist', async () => {
  const dir = await initRepo();
  await assert.doesNotReject(deleteBranch(dir, 'never-existed'));
});

// ---------- remote-aware helpers used by the GitHub connection ----------

test('remoteUrl is null with no origin and the url once one is set', async () => {
  const dir = await initRepo();
  assert.equal(await remoteUrl(dir), null);
  await git(['remote', 'add', 'origin', 'https://example.invalid/acme/web.git'], dir);
  assert.equal(await remoteUrl(dir), 'https://example.invalid/acme/web.git');
});

test('cloneWithToken clones a real repo and never writes the token to disk', async () => {
  const origin = await initRepo();
  const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gitops-test-')), 'clone');

  await cloneWithToken(origin, dest, 'super-secret-token');

  assert.equal(fs.readFileSync(path.join(dest, 'file.txt'), 'utf8').replace(/\r\n/g, '\n'), 'base\n');
  const config = fs.readFileSync(path.join(dest, '.git', 'config'), 'utf8');
  assert.equal(config.includes('super-secret-token'), false);
});

test('cloneWithToken works with no token at all', async () => {
  const origin = await initRepo();
  const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gitops-test-')), 'clone');

  await assert.doesNotReject(cloneWithToken(origin, dest, null));
  assert.equal(fs.existsSync(path.join(dest, 'file.txt')), true);
});

test('pullWithToken fast-forwards the clone from its origin without leaking the token', async () => {
  const origin = await initRepo();
  const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gitops-test-')), 'clone');
  await cloneWithToken(origin, dest, 'super-secret-token');

  fs.writeFileSync(path.join(origin, 'file.txt'), 'updated\n');
  await git(['add', '-A'], origin);
  await git(['commit', '-q', '-m', 'update'], origin);

  await pullWithToken(dest, 'super-secret-token');

  assert.equal(fs.readFileSync(path.join(dest, 'file.txt'), 'utf8').replace(/\r\n/g, '\n'), 'updated\n');
  const config = fs.readFileSync(path.join(dest, '.git', 'config'), 'utf8');
  assert.equal(config.includes('super-secret-token'), false);
});

test('pullWithToken fails rather than merge when the clone has local commits that would need one', async () => {
  const origin = await initRepo();
  const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gitops-test-')), 'clone');
  await cloneWithToken(origin, dest, null);
  await git(['config', 'user.email', 'test@example.com'], dest);
  await git(['config', 'user.name', 'Test'], dest);

  fs.writeFileSync(path.join(dest, 'file.txt'), 'local change\n');
  await git(['add', '-A'], dest);
  await git(['commit', '-q', '-m', 'local commit'], dest);
  fs.writeFileSync(path.join(origin, 'file.txt'), 'origin change\n');
  await git(['add', '-A'], origin);
  await git(['commit', '-q', '-m', 'origin commit'], origin);

  await assert.rejects(pullWithToken(dest, null));
  assert.equal(fs.readFileSync(path.join(dest, 'file.txt'), 'utf8'), 'local change\n');
});

// Task #97: a failing tokenised git command used to echo its full argv - the
// `-c http...extraheader=Authorization: Basic <token>` included - straight into
// the Error, which fix-conflicts then puts verbatim into a user-visible task
// comment. Every tokenArgs() caller runs through the same runCmd, so exercising
// refreshBaseBranch's own fetch (not checked out on the base branch, so it takes
// the `fetch origin base:base` path) is enough to pin the redaction down for all
// of them.
test('a failing tokenised git command never leaks the token or the raw extraheader flag', async () => {
  const origin = await initRepo();
  const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gitops-test-')), 'clone');
  await cloneWithToken(origin, dest, null);
  await git(['checkout', '-q', '-b', 'wip'], dest);
  fs.rmSync(origin, { recursive: true, force: true });

  await assert.rejects(refreshBaseBranch(dest, 'main', 'super-secret-token'), (err: any) => {
    assert.equal(err.message.includes('super-secret-token'), false);
    assert.equal(err.message.includes('extraheader'), false);
    return true;
  });
});

test('listBranches offers real branches without Friday task branches, and resolveBaseBranch honors a valid preference', async () => {
  const dir = await initRepo();
  await git(['branch', 'develop'], dir);
  await git(['branch', 'friday/9-something'], dir);
  const branches = await listBranches(dir);
  assert.ok(branches.includes('main'));
  assert.ok(branches.includes('develop'));
  assert.ok(!branches.some(b => b.startsWith('friday/')));
  assert.equal(await resolveBaseBranch(dir, 'develop'), 'develop');
  assert.equal(await resolveBaseBranch(dir, 'gone-branch'), 'main');
  assert.equal(await resolveBaseBranch(dir, null), 'main');
});

// Attached files and referenced docs are copied into the worktree for the agent
// to read; the repo's info/exclude is what keeps them out of the commit the
// agent makes - once, for every worktree of that repo.
test('ensureWorktree excludes staged Friday files from every worktree of the repo, once', async () => {
  const dir = await initRepo();
  const wt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gitops-wt-')), 'wt');
  assert.equal(await ensureWorktree(dir, wt, 'feat', 'main'), 'created');

  const exclude = fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
  for (const entry of STAGED_EXCLUDES) assert.ok(exclude.includes(entry), `${entry} is excluded`);

  fs.mkdirSync(path.join(wt, '.friday', 'attachments'), { recursive: true });
  fs.writeFileSync(path.join(wt, '.friday', 'attachments', 'shot.png'), 'not really a png');
  const { stdout } = await git(['status', '--porcelain', '--ignored'], wt);
  assert.match(stdout, /!! \.friday\//);
  assert.doesNotMatch(stdout, /\?\? \.friday\//);

  assert.equal(await ensureWorktree(dir, wt, 'feat', 'main'), 'existing');
  const again = fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8');
  assert.equal(again.split('.friday/docs/').length, 2, 'the entry is not repeated');
});

test('excludeStagedFiles keeps what a person already wrote in info/exclude', async () => {
  const dir = await initRepo();
  const file = path.join(dir, '.git', 'info', 'exclude');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'scratch.txt');
  await excludeStagedFiles(dir);
  const content = fs.readFileSync(file, 'utf8');
  assert.ok(content.startsWith('scratch.txt\n'));
  for (const entry of STAGED_EXCLUDES) assert.ok(content.includes(`${entry}\n`));
});

// The video workspace's worktree borrows the repository's node_modules through a
// junction. Git for Windows deletes a junction by walking into its target, so a
// plain `worktree remove` emptied the repository's own install and could stop
// half way, leaving the folder behind without its .git file.
test('removeWorktree removes a directory link as a link and never touches its target', async () => {
  const dir = await initRepo();
  const wt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gitops-wt-')), 'wt');
  await ensureWorktree(dir, wt, 'feat', 'main');
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'gitops-target-'));
  fs.writeFileSync(path.join(target, 'keep.txt'), 'the repository install\n');
  fs.symlinkSync(target, path.join(wt, 'node_modules'), 'junction');
  fs.mkdirSync(path.join(wt, 'out'));
  fs.writeFileSync(path.join(wt, 'out', 'video.mp4'), 'x');

  await removeWorktree(dir, wt);

  assert.equal(fs.existsSync(wt), false, 'the worktree folder is gone');
  assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'the repository install\n');
  const { stdout } = await git(['worktree', 'list', '--porcelain'], dir);
  assert.doesNotMatch(stdout, /gitops-wt-/);
});

test('ensureWorktree clears a folder a half-finished removal left without its .git file', async () => {
  const dir = await initRepo();
  const wt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gitops-wt-')), 'wt');
  await ensureWorktree(dir, wt, 'feat', 'main');
  const target = fs.mkdtempSync(path.join(os.tmpdir(), 'gitops-target-'));
  fs.writeFileSync(path.join(target, 'keep.txt'), 'the repository install\n');
  fs.symlinkSync(target, path.join(wt, 'node_modules'), 'junction');
  fs.rmSync(path.join(wt, '.git'));

  assert.equal(await ensureWorktree(dir, wt, 'feat', 'main'), 'reattached');
  assert.ok(fs.existsSync(path.join(wt, '.git')));
  assert.equal(fs.existsSync(path.join(wt, 'node_modules')), false);
  assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'the repository install\n');
});

test('mergePrArgs maps each merge method to its gh flag, and only a squash carries a message', () => {
  const url = 'https://github.com/x/y/pull/3';
  assert.deepEqual(mergePrArgs(url, { method: 'merge' }), { args: ['pr', 'merge', url, '--merge'] });
  assert.deepEqual(mergePrArgs(url, { method: 'rebase', subject: 'ignored', body: 'ignored' }), {
    args: ['pr', 'merge', url, '--rebase'],
  });
  assert.deepEqual(mergePrArgs(url, { method: 'squash' }), { args: ['pr', 'merge', url, '--squash'] });
  assert.deepEqual(mergePrArgs(url, { method: 'squash', subject: ' Add login ', body: '- Plan: done\n' }), {
    args: ['pr', 'merge', url, '--squash', '--subject', 'Add login', '--body-file', '-'],
    input: '- Plan: done',
  });
});

// The recorder writes e2e-evidence/ into the task worktree; commitAll's `git add -A`
// swept it into the product's repository (and failed on long file names).
test('commitAll never stages the recorder output folder e2e-evidence/', async () => {
  const dir = await initRepo();
  const wt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'gitops-wt-')), 'wt');
  await ensureWorktree(dir, wt, 'feat-evidence', 'main');
  fs.mkdirSync(path.join(wt, 'e2e-evidence', 'flow'), { recursive: true });
  fs.writeFileSync(path.join(wt, 'e2e-evidence', 'flow', 'shot.png'), 'not really a png');
  fs.writeFileSync(path.join(wt, 'real.txt'), 'product change');
  assert.equal(await commitAll(wt, 'change'), true);
  const { stdout } = await git(['ls-tree', '-r', '--name-only', 'HEAD'], wt);
  assert.match(stdout, /real\.txt/);
  assert.doesNotMatch(stdout, /e2e-evidence/);
});
