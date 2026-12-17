import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { git } from '../gitops.js';
import { parseHeader, type MapFile } from './format.js';
import { headSha } from './stale.js';
import { bootstrapPrompt, confine, diffSummary, dirtyPaths, refreshPrompt, stamp } from './agent.js';

// The two prompts the code_map agent is given, and the two things the server
// does around it: confine it to docs/map/ and stamp the headers itself.

vi.setConfig({ testTimeout: 60_000 });

const made: string[] = [];
let dir = '';

function write(root: string, rel: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
}

async function commit(root: string, message: string): Promise<string> {
  await git(['add', '-A'], root);
  await git(['commit', '-q', '-m', message], root);
  return headSha(root);
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-agent-'));
  made.push(dir);
  await git(['init', '-q', '-b', 'main'], dir);
  for (const [k, v] of [
    ['user.email', 't@t'],
    ['user.name', 't'],
    ['commit.gpgsign', 'false'],
    ['core.autocrlf', 'false'],
  ])
    await git(['config', k, v], dir);
  write(dir, 'src/runner/lifecycle.ts', 'the real code\n');
  write(dir, 'docs/map/README.md', '<!-- friday-map index synced=pending -->\n# Repo\n');
  write(dir, 'docs/map/runner.md', '<!-- friday-map covers=src/runner/ synced=pending -->\n# Runner\n');
  await commit(dir, 'initial');
});
afterEach(() => {
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const area = (file: string, covers: string[], title: string): MapFile => ({
  file,
  title,
  description: '',
  covers,
  synced: null,
  body: '',
});

test('the bootstrap prompt states both header forms, the file count and the read-first list', () => {
  const prompt = bootstrapPrompt('friday');
  for (const needle of [
    'friday',
    '<!-- friday-map index synced=pending -->',
    'covers=path/one/,path/two.ts synced=pending',
    'docs/map/README.md',
    'between 4 and 12 area files',
    'CLAUDE.md',
    'AGENTS.md',
    'docs/architecture.md',
    'Never invent a file',
    'Before you finish',
  ])
    assert.ok(prompt.includes(needle), `bootstrap prompt is missing "${needle}"`);
});

test('the bootstrap prompt ends with a four-line coverage self-check', () => {
  const prompt = bootstrapPrompt('friday');
  const section = /## Before you finish\n([\s\S]*?)(?:\n\n|$)/.exec(prompt);
  assert.ok(section, 'the prompt has a "Before you finish" section');
  const lines = section[0].trim().split('\n');
  assert.equal(lines.length, 4, `expected 4 lines, got:\n${section[0]}`);
  assert.match(lines[1], /Glob/);
  assert.match(section[0], /covers/);
});

test('the refresh prompt names the stale files, the uncovered paths and the diff, and nothing else', () => {
  const prompt = refreshPrompt(
    [area('docs/map/runner.md', ['src/runner/'], 'The runner')],
    ['src/brandnew/thing.ts'],
    true,
    ' src/runner/lifecycle.ts | 2 +-',
  );
  assert.ok(prompt.includes('docs/map/runner.md'));
  assert.ok(prompt.includes('The runner'));
  assert.ok(prompt.includes('src/runner/'));
  assert.ok(prompt.includes('src/brandnew/thing.ts'));
  assert.ok(prompt.includes('src/runner/lifecycle.ts | 2 +-'));
  assert.ok(prompt.includes('the index: its folder list'), 'a stale index is asked for by name');
  assert.ok(!prompt.includes('docs/map/other.md'));

  const quiet = refreshPrompt([area('docs/map/runner.md', ['src/runner/'], 'The runner')], [], false, 'x');
  assert.ok(!quiet.includes('the index: its folder list'), 'a current index is not asked for');
  assert.ok(!quiet.includes('Paths no area file covers'));
});

test('confine reverts a tracked edit outside docs/map, deletes a stray untracked file, and returns the map files', async () => {
  // What a careless agent leaves behind: a real map edit, an edit to the code,
  // a brand new file outside the map, and a deleted source file.
  write(dir, 'docs/map/runner.md', '<!-- friday-map covers=src/runner/ synced=pending -->\n# Runner, rewritten\n');
  write(dir, 'src/runner/lifecycle.ts', 'the agent rewrote this\n');
  write(dir, 'stray.txt', 'not mine to write\n');
  fs.mkdirSync(path.join(dir, 'scratch'), { recursive: true });
  write(dir, 'scratch/notes.md', 'nor this\n');

  const changed = await confine(dir);

  assert.deepEqual(changed, ['docs/map/runner.md']);
  assert.match(fs.readFileSync(path.join(dir, 'docs/map/runner.md'), 'utf8'), /Runner, rewritten/);
  assert.equal(fs.readFileSync(path.join(dir, 'src/runner/lifecycle.ts'), 'utf8'), 'the real code\n');
  assert.equal(fs.existsSync(path.join(dir, 'stray.txt')), false);
  assert.equal(fs.existsSync(path.join(dir, 'scratch')), false);
  assert.equal((await git(['status', '--porcelain'], dir)).stdout.trim(), 'M docs/map/runner.md');
});

test('confine restores a file the agent deleted and drops one it staged', async () => {
  fs.rmSync(path.join(dir, 'src/runner/lifecycle.ts'));
  write(dir, 'src/extra.ts', 'staged by a tool that ran git add\n');
  await git(['add', '-A'], dir);

  await confine(dir);

  assert.equal(fs.readFileSync(path.join(dir, 'src/runner/lifecycle.ts'), 'utf8'), 'the real code\n');
  assert.equal(fs.existsSync(path.join(dir, 'src/extra.ts')), false);
  assert.equal((await git(['status', '--porcelain'], dir)).stdout.trim(), '');
});

test('confine leaves the paths a caller asked to keep alone', async () => {
  write(dir, 'src/runner/lifecycle.ts', 'the run had uncommitted work here\n');
  write(dir, 'src/runner/new.ts', 'and an uncommitted new file\n');
  const keep = await dirtyPaths(dir);

  write(dir, 'docs/map/runner.md', '<!-- friday-map covers=src/runner/ synced=pending -->\n# Runner\nrewritten\n');
  write(dir, 'stray.txt', 'the agent, though, gets no such mercy\n');
  const changed = await confine(dir, keep);

  assert.deepEqual(changed, ['docs/map/runner.md']);
  assert.equal(
    fs.readFileSync(path.join(dir, 'src/runner/lifecycle.ts'), 'utf8'),
    'the run had uncommitted work here\n',
  );
  assert.equal(fs.existsSync(path.join(dir, 'src/runner/new.ts')), true);
  assert.equal(fs.existsSync(path.join(dir, 'stray.txt')), false);
});

test('stamp writes the given commit into each header, in the index form for README.md', async () => {
  const sha = await headSha(dir);
  stamp(dir, ['docs/map/README.md', 'docs/map/runner.md', 'docs/map/deleted.md'], sha);

  const index = parseHeader(fs.readFileSync(path.join(dir, 'docs/map/README.md'), 'utf8'));
  const runner = parseHeader(fs.readFileSync(path.join(dir, 'docs/map/runner.md'), 'utf8'));
  assert.deepEqual(index, { index: true, covers: [], synced: sha });
  assert.deepEqual(runner, { index: false, covers: ['src/runner/'], synced: sha });
  assert.equal(
    fs.existsSync(path.join(dir, 'docs/map/deleted.md')),
    false,
    'a file the agent deleted is not recreated',
  );
});

test('diffSummary carries both the commits since the ref and the working tree', async () => {
  const base = await headSha(dir);
  write(dir, 'src/runner/lifecycle.ts', 'committed change\n');
  await commit(dir, 'a commit after base');
  write(dir, 'src/runner/other.ts', 'uncommitted change\n');
  await git(['add', '-A'], dir);

  const summary = await diffSummary(dir, base);
  assert.match(summary, /src\/runner\/lifecycle\.ts/);
  assert.match(summary, /src\/runner\/other\.ts/);
  assert.ok(summary.length < 4_100);
});
