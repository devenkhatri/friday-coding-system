import { test, vi } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from '../gitops.js';
import { covered, staleness, changesSince, headSha, uncoveredFiles } from './stale.js';
import type { MapFile } from './format.js';

// changesSince spawns real git processes; on a busy machine that can outrun
// vitest's 5s default the way gitops.test.ts's own git-backed tests do.
vi.setConfig({ testTimeout: 30_000 });

function area(file: string, covers: string[]): MapFile {
  return { file, title: file, description: '', covers, synced: null, body: '' };
}

test('covered: a folder prefix matches descendants, a file prefix matches only itself', () => {
  assert.equal(covered(['a/'], 'a/b.ts'), true);
  assert.equal(covered(['a/'], 'a/nested/c.ts'), true);
  assert.equal(covered(['a/'], 'ax/b.ts'), false);
  assert.equal(covered(['b.ts'], 'b.ts'), true);
  assert.equal(covered(['b.ts'], 'b.ts2'), false);
  assert.equal(covered(['b.ts'], 'x/b.ts'), false);
});

test('staleness: a deleted file under a covered prefix makes its area stale, and the index follows', () => {
  const map = { index: null, areas: [area('docs/map/runner.md', ['services/runner/'])] };
  const result = staleness(map, [{ path: 'services/runner/lifecycle.ts', added: false, deleted: true }]);
  assert.deepEqual(
    result.stale.map(a => a.file),
    ['docs/map/runner.md'],
  );
  assert.deepEqual(result.uncovered, []);
  assert.equal(result.indexStale, true);
});

test('staleness: an added file nobody covers makes only the index stale', () => {
  const map = { index: null, areas: [area('docs/map/runner.md', ['services/runner/'])] };
  const result = staleness(map, [{ path: 'services/other/new.ts', added: true, deleted: false }]);
  assert.deepEqual(result.stale, []);
  assert.deepEqual(result.uncovered, ['services/other/new.ts']);
  assert.equal(result.indexStale, true);
});

test('staleness: a modified but uncovered file leaves the index current', () => {
  const map = { index: null, areas: [area('docs/map/runner.md', ['services/runner/'])] };
  const result = staleness(map, [{ path: 'services/other/mod.ts', added: false, deleted: false }]);
  assert.deepEqual(result.stale, []);
  assert.deepEqual(result.uncovered, ['services/other/mod.ts']);
  assert.equal(result.indexStale, false);
});

test('staleness ignores changes under docs/map/ itself', () => {
  const map = { index: null, areas: [] as MapFile[] };
  const result = staleness(map, [{ path: 'docs/map/runner.md', added: true, deleted: false }]);
  assert.deepEqual(result.uncovered, []);
  assert.equal(result.indexStale, false);
});

test('staleness lists a covering area once even when several of its changes match', () => {
  const map = { index: null, areas: [area('docs/map/runner.md', ['services/runner/'])] };
  const result = staleness(map, [
    { path: 'services/runner/a.ts', added: false, deleted: true },
    { path: 'services/runner/b.ts', added: true, deleted: false },
  ]);
  assert.equal(result.stale.length, 1);
});

// ---------- changesSince and headSha, on real temp git repos ----------

async function initRepo(): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-stale-'));
  await git(['init', '-q', '-b', 'main'], dir);
  await git(['config', 'user.email', 't@t'], dir);
  await git(['config', 'user.name', 't'], dir);
  await git(['config', 'commit.gpgsign', 'false'], dir);
  await git(['config', 'core.autocrlf', 'false'], dir);
  return dir;
}

async function commit(dir: string, message: string): Promise<string> {
  await git(['add', '-A'], dir);
  await git(['commit', '-q', '-m', message], dir);
  return headSha(dir);
}

test('changesSince returns null for a synced commit this repo does not know', async () => {
  const dir = await initRepo();
  fs.writeFileSync(path.join(dir, 'a.ts'), 'one\n');
  await commit(dir, 'initial');

  assert.equal(await changesSince(dir, '0000000000000000000000000000000000abcd'), null);
});

test('changesSince merges committed history and the working tree, tracked and untracked', async () => {
  const dir = await initRepo();
  fs.mkdirSync(path.join(dir, 'services', 'runner'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'services', 'runner', 'lifecycle.ts'), 'one\n');
  const base = await commit(dir, 'initial');

  fs.writeFileSync(path.join(dir, 'services', 'runner', 'new.ts'), 'two\n');
  await commit(dir, 'add a file committed after base');

  fs.writeFileSync(path.join(dir, 'services', 'runner', 'lifecycle.ts'), 'changed on disk\n');
  fs.writeFileSync(path.join(dir, 'untracked.ts'), 'three\n');

  const changes = await changesSince(dir, base);
  assert.ok(changes);
  const byPath = new Map(changes.map(c => [c.path, c]));

  assert.deepEqual(byPath.get('services/runner/new.ts'), {
    path: 'services/runner/new.ts',
    added: true,
    deleted: false,
  });
  assert.deepEqual(byPath.get('services/runner/lifecycle.ts'), {
    path: 'services/runner/lifecycle.ts',
    added: false,
    deleted: false,
  });
  assert.deepEqual(byPath.get('untracked.ts'), { path: 'untracked.ts', added: true, deleted: false });
});

test('changesSince turns a committed rename into a delete of the old path and an add of the new one', async () => {
  const dir = await initRepo();
  fs.writeFileSync(path.join(dir, 'old.ts'), 'same content, so git detects the rename\n');
  const base = await commit(dir, 'initial');

  await git(['mv', 'old.ts', 'new.ts'], dir);
  await commit(dir, 'rename old.ts to new.ts');

  const changes = await changesSince(dir, base);
  assert.ok(changes);
  const byPath = new Map(changes.map(c => [c.path, c]));

  assert.equal(byPath.get('old.ts')?.deleted, true);
  assert.equal(byPath.get('old.ts')?.added, false);
  assert.equal(byPath.get('new.ts')?.added, true);
  assert.equal(byPath.get('new.ts')?.deleted, false);
});

test('headSha returns the full sha of HEAD', async () => {
  const dir = await initRepo();
  fs.writeFileSync(path.join(dir, 'a.ts'), 'one\n');
  const sha = await commit(dir, 'initial');

  assert.equal(await headSha(dir), sha);
  assert.match(sha, /^[0-9a-f]{40}$/);
});

test('a test file is covered by the exact prefix of the file it tests', () => {
  const covers = ['packages/server/src/services/runner.ts', 'packages/server/src/services/stage.ts'];
  assert.equal(covered(covers, 'packages/server/src/services/runner.test.ts'), true);
  assert.equal(covered(covers, 'packages/server/src/services/stage.stream.test.ts'), true);
  assert.equal(covered(covers, 'packages/server/src/services/other.test.ts'), false);
  assert.equal(covered(covers, 'packages/server/src/services/runner.tsx'), false);
});

// ---------- changesSince: the workingTree switch (round two, step 1) ----------

test('changesSince(..., { workingTree: false }) sees only what is committed, not an untracked or uncommitted file', async () => {
  const dir = await initRepo();
  fs.mkdirSync(path.join(dir, 'services', 'runner'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'services', 'runner', 'lifecycle.ts'), 'one\n');
  const base = await commit(dir, 'initial');

  fs.writeFileSync(path.join(dir, 'services', 'runner', 'untracked.ts'), 'two\n');

  const committedOnly = await changesSince(dir, base, { workingTree: false });
  assert.ok(committedOnly);
  assert.deepEqual(committedOnly, []);

  const withWorkingTree = await changesSince(dir, base);
  assert.ok(withWorkingTree);
  assert.ok(withWorkingTree.some(c => c.path === 'services/runner/untracked.ts'));

  await commit(dir, 'commit the file that was untracked');
  const afterCommit = await changesSince(dir, base, { workingTree: false });
  assert.ok(afterCommit);
  assert.ok(afterCommit.some(c => c.path === 'services/runner/untracked.ts'));
});

test('with the working tree excluded (how status() reads a clone), an untracked file under a covered folder never makes the map stale; the same file committed does', async () => {
  const dir = await initRepo();
  fs.mkdirSync(path.join(dir, 'docs', 'map'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'services', 'runner'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'services', 'runner', 'lifecycle.ts'), 'one\n');
  const base = await commit(dir, 'initial');
  fs.writeFileSync(
    path.join(dir, 'docs', 'map', 'runner.md'),
    `<!-- friday-map covers=services/runner/ synced=${base} -->\n# The runner\n\nWhat it does.\n`,
  );
  fs.writeFileSync(
    path.join(dir, 'docs', 'map', 'README.md'),
    `<!-- friday-map index synced=${base} -->\n# Repo\n\nWhat it is.\n`,
  );
  await commit(dir, 'the map');

  const map = { index: null, areas: [area('docs/map/runner.md', ['services/runner/'])] };

  fs.writeFileSync(path.join(dir, 'services', 'runner', 'untracked.ts'), 'new, uncommitted\n');
  const staleWithWorkingTree = staleness(map, (await changesSince(dir, base))!);
  assert.equal(staleWithWorkingTree.stale.length, 1, 'the default still sees the uncommitted file as stale');
  const staleCommittedOnly = staleness(map, (await changesSince(dir, base, { workingTree: false }))!);
  assert.equal(staleCommittedOnly.stale.length, 0, 'read as status() would, the untracked file leaves it current');

  await commit(dir, 'commit the new file');
  const afterCommit = staleness(map, (await changesSince(dir, base, { workingTree: false }))!);
  assert.equal(afterCommit.stale.length, 1, 'once committed, the same read marks the area stale');
});

// ---------- uncoveredFiles ----------

test('uncoveredFiles lists tracked source files no area covers, dropping a test file among them', async () => {
  const dir = await initRepo();
  fs.mkdirSync(path.join(dir, 'services', 'runner'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'services', 'other'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs', 'map'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'services', 'runner', 'lifecycle.ts'), 'covered\n');
  fs.writeFileSync(path.join(dir, 'services', 'runner', 'lifecycle.test.ts'), 'a test of a covered file\n');
  fs.writeFileSync(path.join(dir, 'services', 'other', 'thing.ts'), 'uncovered\n');
  fs.writeFileSync(path.join(dir, 'services', 'other', 'thing.test.ts'), 'a test of an uncovered file\n');
  fs.writeFileSync(path.join(dir, 'docs', 'map', 'README.md'), '<!-- friday-map index synced=pending -->\n# Repo\n');
  fs.writeFileSync(path.join(dir, 'node_modules', 'x', 'vendored.ts'), 'not ours to cover\n');
  await commit(dir, 'initial');

  const map = { index: null, areas: [area('docs/map/runner.md', ['services/runner/'])] };
  const uncovered = await uncoveredFiles(dir, map);
  assert.deepEqual(uncovered, ['services/other/thing.ts']);
});
