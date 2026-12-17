import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { githubRouter } from './github.js';
import { reposRouter } from './repos.js';
import {
  makeUser,
  makeProject as makeProjectFixture,
  makeGithubConnection,
  makeRepo,
  joinProject,
  cleanupProject,
  withApp,
} from '../test/fixtures.js';

// The point of the feature is that nothing reaches GitHub except through the
// calling user's own connection, so these tests stub the API client and git and
// assert on who is allowed to do what, and with whose token.
const gh = vi.hoisted(() => ({ getRepo: vi.fn(), listRepos: vi.fn(), isConfigured: vi.fn(() => true) }));
const git = vi.hoisted(() => ({
  isGitRepo: vi.fn(async () => true),
  defaultBranch: vi.fn(async () => 'main'),
  hasRemote: vi.fn(async () => true),
  remoteUrl: vi.fn(async () => 'https://github.com/acme/web.git'),
  cloneWithToken: vi.fn(),
  pullWithToken: vi.fn(),
}));

vi.mock('../services/github.js', () => gh);
vi.mock('../services/gitops.js', () => git);

// Each test stands up a real HTTP server and a real SQLite project; on a busy
// machine (the suite runs files in parallel, and repos.test.ts next door drives
// real git) that start-up has outrun vitest's 5s default. Same trade as
// services/gitops.test.ts: the budget is about process start-up, not about the
// code under test.
vi.setConfig({ testTimeout: 30_000 });

// ---------- fixtures ----------
// Owners bypass project_members (see auth.projectRole), so a plain member is the
// one that proves the per-user gate: same project, no connection, no clone.

const tmpDirs: string[] = [];

function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `friday-${prefix}-`));
  tmpDirs.push(dir);
  return dir;
}

/** dir is set equal to `name` here (unlike fixtures' own '/tmp/x' default), so the
 * project's on-disk root matches root_path the way these tests expect. */
function makeProject(ownerId: number): { id: number; root: string } {
  const root = tmpDir('project');
  const name = `GH Project ${crypto.randomUUID()}`;
  const { id } = makeProjectFixture({ owner: ownerId, name, dir: name, rootPath: root });
  return { id, root };
}

function makeGithubRepo(projectId: number, root: string, fullName = 'acme/web'): number {
  const name = fullName.split('/')[1];
  return makeRepo(projectId, {
    name,
    root,
    fullName,
    cloneUrl: `https://github.com/${fullName}.git`,
    source: 'github',
    hasRemote: true,
  }).id;
}

const remoteRepo = (fullName: string) => ({
  full_name: fullName,
  name: fullName.split('/')[1],
  clone_url: `https://github.com/${fullName}.git`,
  default_branch: 'main',
  private: false,
  description: '',
  pushed_at: null,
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
  gh.listRepos.mockReset();
  git.cloneWithToken.mockReset();
  git.pullWithToken.mockReset();
  git.isGitRepo.mockReset().mockResolvedValue(true);
  git.remoteUrl.mockReset().mockResolvedValue('https://github.com/acme/web.git');
  git.defaultBranch.mockReset().mockResolvedValue('main');
  git.hasRemote.mockReset().mockResolvedValue(true);
});

// ---------- per-user gating ----------

// The same gate on the sync endpoint is covered in routes/repos.test.ts, where
// that endpoint now lives.
test('a member with no connection of their own cannot list or clone anything', async () => {
  const owner = makeUser({ role: 'owner' }).id;
  const project = makeProject(owner);
  const member = makeUser({ role: 'member' }).id;
  joinProject(project.id, member);
  makeGithubConnection(project.id, owner, 'owner-account');
  makeGithubRepo(project.id, project.root);

  await withApp(member, githubRouter, async base => {
    const picker = await call(base, 'GET', `/api/projects/${project.id}/github/repos`);
    assert.equal(picker.status, 403);
    // The owner's token was never reachable from the member's request.
    assert.equal(git.cloneWithToken.mock.calls.length, 0);

    // The panel still lists the repo, with access unknown rather than denied.
    const panel = await call(base, 'GET', `/api/projects/${project.id}/github`);
    assert.equal(panel.json.connection, null);
    assert.deepEqual(
      panel.json.repos.map((r: any) => r.access),
      [null],
    );
  });
  cleanupProject(project.id);
});

test('a repo the connected account cannot reach is never included', async () => {
  const owner = makeUser({ role: 'owner' }).id;
  const project = makeProject(owner);
  makeGithubConnection(project.id, owner, 'owner-account');
  gh.getRepo.mockResolvedValue(null);

  await withApp(owner, githubRouter, async base => {
    const res = await call(base, 'POST', `/api/projects/${project.id}/github/repos`, { full_name: 'acme/web' });
    assert.equal(res.status, 403);
    assert.match(res.json.error, /no access/);
    assert.equal(git.cloneWithToken.mock.calls.length, 0);
  });
  cleanupProject(project.id);
});

test('two projects hold two different GitHub accounts for the same user', async () => {
  const owner = makeUser({ role: 'owner' }).id;
  const a = makeProject(owner);
  const b = makeProject(owner);
  makeGithubConnection(a.id, owner, 'work-account');
  makeGithubConnection(b.id, owner, 'personal-account');

  await withApp(owner, githubRouter, async base => {
    const panelA = await call(base, 'GET', `/api/projects/${a.id}/github`);
    const panelB = await call(base, 'GET', `/api/projects/${b.id}/github`);
    assert.equal(panelA.json.connection.login, 'work-account');
    assert.equal(panelB.json.connection.login, 'personal-account');
  });
  cleanupProject(a.id);
  cleanupProject(b.id);
});

// ---------- clone or update ----------

test('including a repo clones it into the project folder with the caller own token', async () => {
  const owner = makeUser({ role: 'owner' }).id;
  const project = makeProject(owner);
  makeGithubConnection(project.id, owner, 'owner-account');
  gh.getRepo.mockResolvedValue(remoteRepo('acme/web'));
  git.cloneWithToken.mockImplementation(async (_url: string, dest: string) => {
    fs.mkdirSync(path.join(dest, '.git'), { recursive: true });
  });

  // Both routers: including a repo clones it here, and the second pull below is
  // the sync endpoint in repos.ts, which shares the same syncRepo.
  await withApp(owner, [githubRouter, reposRouter], async base => {
    const res = await call(base, 'POST', `/api/projects/${project.id}/github/repos`, { full_name: 'acme/web' });
    assert.equal(res.status, 200);
    assert.equal(res.json.action, 'cloned');
    assert.equal(res.json.repo.path, path.join(project.root, 'web'));
    assert.deepEqual(git.cloneWithToken.mock.calls[0].slice(0, 3), [
      'https://github.com/acme/web.git',
      path.join(project.root, 'web'),
      'token-for-owner-account',
    ]);

    // A second sync finds the clone already there and updates it instead.
    const again = await call(base, 'POST', `/api/projects/${project.id}/repos/${res.json.repo.id}/sync`);
    assert.equal(again.json.action, 'updated');
    assert.equal(git.cloneWithToken.mock.calls.length, 1);
    assert.equal(git.pullWithToken.mock.calls.length, 1);
  });
  cleanupProject(project.id);
});

// ---------- reference path ----------

test('a reference path is updated where it lives and never cloned into the project folder', async () => {
  const owner = makeUser({ role: 'owner' }).id;
  const project = makeProject(owner);
  makeGithubConnection(project.id, owner, 'owner-account');
  const repoId = makeGithubRepo(project.id, project.root);
  const external = tmpDir('external');
  fs.mkdirSync(path.join(external, '.git'), { recursive: true });
  gh.getRepo.mockResolvedValue(remoteRepo('acme/web'));

  await withApp(owner, [githubRouter, reposRouter], async base => {
    const set = await call(base, 'PUT', `/api/projects/${project.id}/repos/${repoId}/reference`, { path: external });
    assert.equal(set.status, 200);
    assert.equal(set.json.warning, null);
    assert.equal(set.json.repo.is_reference, 1);
    assert.equal(set.json.repo.path, external);

    const sync = await call(base, 'POST', `/api/projects/${project.id}/repos/${repoId}/sync`);
    assert.equal(sync.json.action, 'updated');
    assert.equal(git.cloneWithToken.mock.calls.length, 0);
    assert.equal(git.pullWithToken.mock.calls[0][0], external);

    // Clearing it hands the repo back to the folder Friday manages.
    const cleared = await call(base, 'PUT', `/api/projects/${project.id}/repos/${repoId}/reference`, { path: '' });
    assert.equal(cleared.json.repo.is_reference, 0);
    assert.equal(cleared.json.repo.path, path.join(project.root, 'web'));
  });
  cleanupProject(project.id);
});

test('a reference path that is not a git repo is refused, and one tracking another repo warns', async () => {
  const owner = makeUser({ role: 'owner' }).id;
  const project = makeProject(owner);
  makeGithubConnection(project.id, owner, 'owner-account');
  const repoId = makeGithubRepo(project.id, project.root);
  const external = tmpDir('external');

  await withApp(owner, githubRouter, async base => {
    git.isGitRepo.mockResolvedValue(false);
    const bad = await call(base, 'PUT', `/api/projects/${project.id}/repos/${repoId}/reference`, { path: external });
    assert.equal(bad.status, 400);
    assert.match(bad.json.error, /not a git repository/);

    // A real clone of the wrong repo is accepted but says so rather than pulling silently.
    git.isGitRepo.mockResolvedValue(true);
    git.remoteUrl.mockResolvedValue('git@github.com:acme/other.git');
    const mismatched = await call(base, 'PUT', `/api/projects/${project.id}/repos/${repoId}/reference`, {
      path: external,
    });
    assert.equal(mismatched.status, 200);
    assert.match(mismatched.json.warning, /acme\/other/);
  });
  cleanupProject(project.id);
});
