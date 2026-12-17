import { test, vi, beforeAll, beforeEach, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { reposRouter } from './repos.js';
import { git } from '../services/gitops.js';
import { run as dbRun } from '../db.js';
import {
  makeUser,
  makeProject,
  makeRepo,
  makeGithubConnection,
  joinProject,
  cleanupProject,
  withApp,
} from '../test/fixtures.js';

// The sidebar's status row and Settings > Repositories both come through these
// endpoints, and what they answer is whatever git says about a real folder - so
// these run against real temp repositories rather than a mocked git that would
// only assert our own assumptions back at us. Only GitHub itself is stubbed; a
// test must never reach the network.
const gh = vi.hoisted(() => ({
  getRepo: vi.fn(),
  listRepos: vi.fn(),
  viewer: vi.fn(),
  isConfigured: vi.fn(() => true),
}));
vi.mock('../services/github.js', () => gh);

// Each test spawns a dozen real git processes; on a busy machine that outruns
// vitest's 5s default long before the code under test is at fault.
vi.setConfig({ testTimeout: 30_000 });

const tmpDirs: string[] = [];

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `friday-${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

// Two repositories are built with git exactly once, then handed to each test as
// a plain directory copy. A `git init` plus its commit is half a dozen processes
// on Windows, and this suite runs its files in parallel - paying that per test
// slowed every other file down enough to time some of them out.
let template = '';
let clonedTemplate = '';
let upstream = '';

async function initRepo(dir: string): Promise<string> {
  fs.mkdirSync(dir, { recursive: true });
  await git(['init', '-q', '-b', 'main'], dir);
  await git(['config', 'user.email', 'test@example.com'], dir);
  await git(['config', 'user.name', 'Test'], dir);
  await git(['config', 'core.autocrlf', 'false'], dir);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'base\n');
  await git(['add', '-A'], dir);
  await git(['commit', '-q', '-m', 'initial'], dir);
  return dir;
}

async function commit(dir: string, text: string): Promise<void> {
  fs.writeFileSync(path.join(dir, 'file.txt'), text);
  await git(['add', '-A'], dir);
  await git(['commit', '-q', '-m', text.trim()], dir);
}

/** A standalone repository on `main` with one commit and no remote. */
function repoAt(dir: string): string {
  fs.cpSync(template, dir, { recursive: true });
  return dir;
}

/** The same, but a clone: it has an origin to be pulled from. */
function cloneAt(dir: string): string {
  fs.cpSync(clonedTemplate, dir, { recursive: true });
  return dir;
}

beforeAll(async () => {
  template = await initRepo(path.join(tmpDir('template'), 'repo'));
  upstream = await initRepo(path.join(tmpDir('upstream'), 'origin'));
  const cloneRoot = tmpDir('clone-template');
  await git(['clone', '-q', upstream, path.join(cloneRoot, 'web')], cloneRoot);
  clonedTemplate = path.join(cloneRoot, 'web');
});

async function call(base: string, method: string, url: string, body?: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(base + url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, json: await res.json().catch(() => ({})) };
}

beforeEach(() => {
  gh.getRepo.mockReset();
});

afterAll(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});

// ---------- what each working copy is on ----------

test('the heads of a project read live from git, default repo first', async () => {
  const owner = makeUser({ role: 'owner' }).id;
  const root = tmpDir('heads');
  const project = makeProject({ owner, rootPath: root });
  const alpha = makeRepo(project.id, { name: 'alpha', root });
  const beta = makeRepo(project.id, { name: 'beta', root });
  repoAt(alpha.path);
  repoAt(beta.path);
  // alpha is mid-edit, and sitting on a branch nobody configured as its base.
  await git(['checkout', '-q', '-b', 'side'], alpha.path);
  fs.writeFileSync(path.join(alpha.path, 'file.txt'), 'edited\n');
  dbRun('UPDATE projects SET default_repo_id = ? WHERE id = ?', beta.id, project.id);

  await withApp(owner, reposRouter, async base => {
    const res = await call(base, 'GET', `/api/projects/${project.id}/repo-heads`);
    assert.equal(res.status, 200);
    assert.equal(res.json.admin, true);
    assert.deepEqual(
      res.json.repos.map((r: any) => r.name),
      ['beta', 'alpha'],
    );
    const [betaHead, alphaHead] = res.json.repos;
    assert.equal(betaHead.branch, 'main');
    assert.equal(betaHead.dirty, false);
    assert.equal(alphaHead.branch, 'side');
    assert.equal(alphaHead.dirty, true);
    assert.equal(alphaHead.cloned, true);
  });
  cleanupProject(project.id);
});

test('a repo whose folder is not a clone yet reads as not cloned rather than failing', async () => {
  const owner = makeUser({ role: 'owner' }).id;
  const root = tmpDir('heads-empty');
  const project = makeProject({ owner, rootPath: root });
  makeRepo(project.id, { name: 'web', root, source: 'github', fullName: 'acme/web', hasRemote: true });

  await withApp(owner, reposRouter, async base => {
    const res = await call(base, 'GET', `/api/projects/${project.id}/repo-heads`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.repos[0].cloned, false);
    assert.equal(res.json.repos[0].branch, null);
    assert.equal(res.json.repos[0].has_remote, true);
  });
  cleanupProject(project.id);
});

test('a member sees the heads but may not switch a working copy', async () => {
  const owner = makeUser({ role: 'owner' }).id;
  const member = makeUser({ role: 'member' }).id;
  const root = tmpDir('heads-member');
  const project = makeProject({ owner, rootPath: root });
  joinProject(project.id, member);
  const repo = makeRepo(project.id, { name: 'web', root });
  repoAt(repo.path);
  await git(['branch', 'release'], repo.path);

  await withApp(member, reposRouter, async base => {
    const heads = await call(base, 'GET', `/api/projects/${project.id}/repo-heads`);
    // admin:false is what hides the switcher in the sidebar; the refusal below
    // is what makes that more than a hint.
    assert.equal(heads.json.admin, false);
    assert.equal(heads.json.repos[0].branch, 'main');

    const res = await call(base, 'POST', `/api/projects/${project.id}/repos/${repo.id}/checkout`, {
      branch: 'release',
    });
    assert.equal(res.status, 403);
    const { stdout } = await git(['rev-parse', '--abbrev-ref', 'HEAD'], repo.path);
    assert.equal(stdout.trim(), 'main');
  });
  cleanupProject(project.id);
});

test('someone outside the project is told it does not exist', async () => {
  const owner = makeUser({ role: 'owner' }).id;
  const outsider = makeUser({ role: 'member' }).id;
  const project = makeProject({ owner });

  await withApp(outsider, reposRouter, async base => {
    const res = await call(base, 'GET', `/api/projects/${project.id}/repo-heads`);
    assert.equal(res.status, 404);
  });
  cleanupProject(project.id);
});

// ---------- switching the working copy ----------

test('checkout moves the working copy, and a branch that does not exist never gets that far', async () => {
  const owner = makeUser({ role: 'owner' }).id;
  const root = tmpDir('checkout');
  const project = makeProject({ owner, rootPath: root });
  const repo = makeRepo(project.id, { name: 'web', root });
  repoAt(repo.path);
  await git(['branch', 'release'], repo.path);

  await withApp(owner, reposRouter, async base => {
    const unknown = await call(base, 'POST', `/api/projects/${project.id}/repos/${repo.id}/checkout`, {
      branch: 'nope',
    });
    assert.equal(unknown.status, 400);
    assert.match(unknown.json.error, /not a branch of this repo/);

    const res = await call(base, 'POST', `/api/projects/${project.id}/repos/${repo.id}/checkout`, {
      branch: 'release',
    });
    assert.equal(res.status, 200);
    const { stdout } = await git(['rev-parse', '--abbrev-ref', 'HEAD'], repo.path);
    assert.equal(stdout.trim(), 'release');

    const heads = await call(base, 'GET', `/api/projects/${project.id}/repo-heads`);
    assert.equal(heads.json.repos[0].branch, 'release');
  });
  cleanupProject(project.id);
});

test('a branch a run worktree is holding is refused, with the reason git gave', async () => {
  const owner = makeUser({ role: 'owner' }).id;
  const root = tmpDir('checkout-worktree');
  const project = makeProject({ owner, rootPath: root });
  const repo = makeRepo(project.id, { name: 'web', root });
  repoAt(repo.path);
  // Stands in for a run's worktree: the branch is checked out somewhere else, so
  // the main clone must not be allowed to take it too.
  const held = path.join(tmpDir('worktree'), 'wt');
  await git(['worktree', 'add', '-q', '-b', 'release', held], repo.path);

  await withApp(owner, reposRouter, async base => {
    const res = await call(base, 'POST', `/api/projects/${project.id}/repos/${repo.id}/checkout`, {
      branch: 'release',
    });
    assert.equal(res.status, 400);
    assert.match(res.json.error, /could not switch web to release/);
    const { stdout } = await git(['rev-parse', '--abbrev-ref', 'HEAD'], repo.path);
    assert.equal(stdout.trim(), 'main');
  });
  await git(['worktree', 'remove', '--force', held], repo.path);
  cleanupProject(project.id);
});

// ---------- pulling ----------

test('sync fast-forwards a repo added by local path, not only one included from GitHub', async () => {
  const owner = makeUser({ role: 'owner' }).id;
  const root = tmpDir('sync-local');
  cloneAt(path.join(root, 'web'));
  await commit(upstream, 'moved on\n');

  const project = makeProject({ owner, rootPath: root });
  const repo = makeRepo(project.id, { name: 'web', root, hasRemote: true });

  await withApp(owner, reposRouter, async base => {
    const res = await call(base, 'POST', `/api/projects/${project.id}/repos/${repo.id}/sync`);
    assert.equal(res.status, 200);
    assert.equal(res.json.action, 'updated');
    assert.equal(fs.readFileSync(path.join(repo.path, 'file.txt'), 'utf8'), 'moved on\n');
    assert.ok(res.json.repo.last_synced_at);
  });
  cleanupProject(project.id);
});

test('a repo with no remote has nothing to sync', async () => {
  const owner = makeUser({ role: 'owner' }).id;
  const root = tmpDir('sync-no-remote');
  const project = makeProject({ owner, rootPath: root });
  // No folder is needed: a repo with no remote is refused before git is asked
  // anything at all.
  const repo = makeRepo(project.id, { name: 'web', root });

  await withApp(owner, reposRouter, async base => {
    const res = await call(base, 'POST', `/api/projects/${project.id}/repos/${repo.id}/sync`);
    assert.equal(res.status, 400);
    assert.match(res.json.error, /no remote to pull from/);
  });
  cleanupProject(project.id);
});

test('a GitHub repo is still pulled through the caller own access', async () => {
  const owner = makeUser({ role: 'owner' }).id;
  const root = tmpDir('sync-github');
  cloneAt(path.join(root, 'web'));
  const project = makeProject({ owner, rootPath: root });
  makeGithubConnection(project.id, owner, 'owner-account');
  const repo = makeRepo(project.id, {
    name: 'web',
    root,
    source: 'github',
    fullName: 'acme/web',
    cloneUrl: 'https://github.com/acme/web.git',
    hasRemote: true,
  });

  await withApp(owner, reposRouter, async base => {
    gh.getRepo.mockResolvedValue(null);
    const denied = await call(base, 'POST', `/api/projects/${project.id}/repos/${repo.id}/sync`);
    assert.equal(denied.status, 403);
    assert.match(denied.json.error, /no access/);

    gh.getRepo.mockResolvedValue({ full_name: 'acme/web' });
    const allowed = await call(base, 'POST', `/api/projects/${project.id}/repos/${repo.id}/sync`);
    assert.equal(allowed.status, 200);
    assert.equal(allowed.json.action, 'updated');
    // The pull went out as the caller's own connection, never a teammate's.
    assert.equal(gh.getRepo.mock.calls.at(-1)?.[0], 'token-for-owner-account');
  });
  cleanupProject(project.id);
});

test('a member with no GitHub connection of their own cannot pull a GitHub repo', async () => {
  const owner = makeUser({ role: 'owner' }).id;
  const member = makeUser({ role: 'member' }).id;
  const root = tmpDir('sync-member');
  const project = makeProject({ owner, rootPath: root });
  joinProject(project.id, member);
  makeGithubConnection(project.id, owner, 'owner-account');
  const repo = makeRepo(project.id, {
    name: 'web',
    root,
    source: 'github',
    fullName: 'acme/web',
    cloneUrl: 'https://github.com/acme/web.git',
    hasRemote: true,
  });

  await withApp(member, reposRouter, async base => {
    const res = await call(base, 'POST', `/api/projects/${project.id}/repos/${repo.id}/sync`);
    assert.equal(res.status, 403);
    assert.equal(gh.getRepo.mock.calls.length, 0);
  });
  cleanupProject(project.id);
});
