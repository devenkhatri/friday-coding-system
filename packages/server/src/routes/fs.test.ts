import { test, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findRepos } from './fs.js';

// What "import the repos inside this folder" actually means is decided here, so
// the shapes worth pinning down are: a folder of checkouts, a single checkout, and
// the piles of directories that must never be walked into.

const made: string[] = [];

function tree(spec: Record<string, 'repo' | 'dir'>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-scan-'));
  made.push(root);
  for (const [rel, kind] of Object.entries(spec)) {
    const dir = path.join(root, rel);
    fs.mkdirSync(dir, { recursive: true });
    if (kind === 'repo') fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
  }
  return root;
}

afterEach(() => {
  for (const dir of made.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test('finds every checkout in a folder of checkouts', () => {
  const root = tree({ web: 'repo', api: 'repo', docs: 'dir' });
  const found = findRepos(root)
    .map(p => path.basename(p))
    .sort();
  assert.deepEqual(found, ['api', 'web']);
});

test('a folder that is itself a checkout is the one repo, not a place to look inside', () => {
  const root = tree({ '.': 'repo', 'packages/server': 'dir' });
  assert.deepEqual(findRepos(root), [root]);
});

test('a repo is never descended into, so submodules are not offered as repos of their own', () => {
  const root = tree({ app: 'repo', 'app/vendor/lib': 'repo' });
  assert.deepEqual(
    findRepos(root).map(p => path.basename(p)),
    ['app'],
  );
});

test('nested checkouts a couple of folders down are still found', () => {
  const root = tree({ 'clients/acme/site': 'repo' });
  assert.deepEqual(
    findRepos(root).map(p => path.basename(p)),
    ['site'],
  );
});

test('dependency and build trees are skipped, however many repos they hide', () => {
  const root = tree({
    'node_modules/some-package': 'repo',
    'dist/bundled': 'repo',
    '.cache/thing': 'repo',
    real: 'repo',
  });
  assert.deepEqual(
    findRepos(root).map(p => path.basename(p)),
    ['real'],
  );
});

test('a folder with nothing in it finds nothing rather than failing', () => {
  assert.deepEqual(findRepos(tree({ empty: 'dir' })), []);
});
