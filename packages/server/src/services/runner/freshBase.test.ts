import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git, cloneWithToken, ensureWorktree } from '../gitops.js';
import { refreshBaseForWorktree } from './freshBase.js';
import { log } from '../../log.js';

vi.setConfig({ testTimeout: 30_000 });
vi.mock('../githubIdentity.js', () => ({
  writeIdentity: async () => ({ token: null, login: null, source: 'none' }),
}));

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'freshbase-'));

async function initOrigin(): Promise<string> {
  const dir = tmp();
  await git(['init', '-q', '-b', 'main'], dir);
  await git(['config', 'user.email', 't@example.com'], dir);
  await git(['config', 'user.name', 'Test'], dir);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'base\n');
  await git(['add', '-A'], dir);
  await git(['commit', '-q', '-m', 'initial'], dir);
  return dir;
}

test('a base that gained a commit on origin is fetched, so the new worktree contains it', async () => {
  const origin = await initOrigin();
  const clone = path.join(tmp(), 'clone');
  await cloneWithToken(origin, clone, null);
  await git(['checkout', '-q', '-b', 'wip'], clone);
  fs.writeFileSync(path.join(origin, 'later.txt'), 'pushed after the task was created\n');
  await git(['add', '-A'], origin);
  await git(['commit', '-q', '-m', 'later'], origin);

  const note = await refreshBaseForWorktree(clone, 'main', 1, null);
  assert.match(note ?? '', /moved on origin/);

  const wt = path.join(tmp(), 'wt');
  await ensureWorktree(clone, wt, 'friday/1-x', 'main');
  assert.equal(fs.existsSync(path.join(wt, 'later.txt')), true);
});

test('a base that did not move is fetched silently', async () => {
  const origin = await initOrigin();
  const clone = path.join(tmp(), 'clone');
  await cloneWithToken(origin, clone, null);
  await git(['checkout', '-q', '-b', 'wip'], clone);
  assert.equal(await refreshBaseForWorktree(clone, 'main', 1, null), null);
});

test('a repository with no origin is left alone without a note', async () => {
  const repo = await initOrigin();
  assert.equal(await refreshBaseForWorktree(repo, 'main', 1, null), null);
});

test('a failing fetch is a note, never a thrown error, and the local base stays usable', async () => {
  const origin = await initOrigin();
  const clone = path.join(tmp(), 'clone');
  await cloneWithToken(origin, clone, null);
  await git(['checkout', '-q', '-b', 'wip'], clone);
  fs.rmSync(origin, { recursive: true, force: true });
  const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});

  const note = await refreshBaseForWorktree(clone, 'main', 1, null);
  assert.match(note ?? '', /Could not refresh base branch main/);
  assert.equal(warn.mock.calls.length, 1);
  warn.mockRestore();

  const wt = path.join(tmp(), 'wt');
  assert.equal(await ensureWorktree(clone, wt, 'friday/2-y', 'main'), 'created');
});
