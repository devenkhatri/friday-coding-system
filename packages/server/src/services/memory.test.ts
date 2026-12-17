import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PROJECTS_DIR } from '../env.js';
import type { ClaudeResult } from './claude.js';
import * as memory from './memory.js';
import { mockClaude } from '../test/fixtures.js';

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args) }));

function mockOptimizeReply(result: Partial<ClaudeResult>) {
  runClaude.mockReturnValueOnce({ promise: Promise.resolve({ ok: true, ...result }), cancel: vi.fn() });
}

beforeEach(() => {
  runClaude.mockReset();
});

// Each test gets its own project folder, so the project tier is a clean slate.
function makeProject(): { dir: string } {
  const dir = `mem-${crypto.randomUUID()}`;
  fs.mkdirSync(path.join(PROJECTS_DIR, dir), { recursive: true });
  return { dir };
}

test('a fresh project tier is seeded with a single lessons.md', () => {
  const project = makeProject();
  memory.ensureProjectMemory(project);
  const files = memory.listFiles('project', project);
  assert.equal(files.length, 1);
  assert.equal(files[0].name, 'lessons.md');
  assert.match(files[0].content, /project tier/);
});

test('a legacy single-file tier migrates into lessons.md on first touch', () => {
  const project = makeProject();
  const legacy = path.join(PROJECTS_DIR, project.dir, '.friday', 'memory.md');
  fs.mkdirSync(path.dirname(legacy), { recursive: true });
  fs.writeFileSync(legacy, '# old memory\n- (2026-01-01, task #1) keep me\n');

  const files = memory.listFiles('project', project);
  assert.deepEqual(
    files.map(f => f.name),
    ['lessons.md'],
  );
  assert.match(files[0].content, /keep me/);
  assert.equal(fs.existsSync(legacy), false);
});

test('files are created, renamed, and deleted within the tier', () => {
  const project = makeProject();
  memory.ensureProjectMemory(project);
  memory.createFile('project', project, 'code style');
  assert.deepEqual(
    memory.listFiles('project', project).map(f => f.name),
    ['lessons.md', 'code style.md'],
  );

  assert.throws(() => memory.createFile('project', project, 'code style'), /already exists/);

  const renamed = memory.renameFile('project', project, 'code style.md', 'conventions');
  assert.equal(renamed.name, 'conventions.md');

  memory.writeFile('project', project, 'conventions', '# Conventions\n- tabs are fine');
  assert.match(memory.readTier('project', project), /tabs are fine/);

  memory.deleteFile('project', project, 'conventions.md');
  assert.deepEqual(
    memory.listFiles('project', project).map(f => f.name),
    ['lessons.md'],
  );
  assert.throws(() => memory.deleteFile('project', project, 'conventions.md'), /not found/);
});

test('file names cannot escape the tier folder', () => {
  const project = makeProject();
  for (const bad of ['../escape', 'nested/file', 'a\\b', '..', '', '  ']) {
    assert.throws(() => memory.createFile('project', project, bad), /file name must be/);
  }
});

test('readTier labels each file once a tier holds more than one', () => {
  const project = makeProject();
  memory.writeFile('project', project, 'lessons', '# Friday memory\n- one');
  assert.equal(memory.readTier('project', project), '# Friday memory\n- one');

  memory.writeFile('project', project, 'testing', '# Testing\n- two');
  const text = memory.readTier('project', project);
  assert.match(text, /<!-- lessons\.md -->/);
  assert.match(text, /<!-- testing\.md -->/);
});

test('reflection lessons append to lessons.md and dedup across the whole tier', () => {
  const project = makeProject();
  memory.ensureProjectMemory(project);
  memory.writeFile('project', project, 'testing', '# Testing\n- (2026-01-01, task #1) always run the typechecker\n');

  const applied = memory.appendLessons(project, 'task #2', [
    { tier: 'project', lesson: 'always run the typechecker' },
    { tier: 'project', lesson: 'the SPA must be rebuilt for UI changes' },
  ]);

  assert.deepEqual(
    applied.map(l => l.lesson),
    ['the SPA must be rebuilt for UI changes'],
  );
  const lessons = memory.listFiles('project', project).find(f => f.name === 'lessons.md')!;
  assert.match(lessons.content, /the SPA must be rebuilt/);
});

test("addEntry refines a human note through Claude and appends it in the reflection agent's format", async () => {
  const project = makeProject();
  memory.ensureProjectMemory(project);

  mockOptimizeReply({ resultText: 'FRIDAY_MEMORY_ENTRY {"lesson":"always run the typechecker before pushing"}' });

  const file = await memory.addEntry(
    'project',
    project,
    '  the typechecker should always run before you push  ',
    'Jwal',
  );
  assert.equal(file.name, 'lessons.md');
  assert.match(file.content, /- \(\d{4}-\d{2}-\d{2}, Jwal\) always run the typechecker before pushing/);

  const call = runClaude.mock.calls[0][0];
  assert.equal(call.allowedTools.length, 0);
  assert.equal(call.maxTurns, 1);
});

test('addEntry falls back to the raw note if Claude returns no usable marker', async () => {
  const project = makeProject();
  memory.ensureProjectMemory(project);
  mockOptimizeReply({ resultText: 'no marker here' });

  const file = await memory.addEntry('project', project, 'a raw note', 'Jwal');
  assert.match(file.content, /a raw note/);
});

test('addEntry rejects blank input without calling Claude', async () => {
  const project = makeProject();
  memory.ensureProjectMemory(project);
  await assert.rejects(() => memory.addEntry('project', project, '   ', 'Jwal'), /write something first/);
  assert.equal(runClaude.mock.calls.length, 0);
});

test('addEntry surfaces a claude failure without writing anything', async () => {
  const project = makeProject();
  memory.ensureProjectMemory(project);
  runClaude.mockReturnValueOnce({
    promise: Promise.resolve({ ok: false, error: 'boom' } as ClaudeResult),
    cancel: vi.fn(),
  });

  await assert.rejects(() => memory.addEntry('project', project, 'a note', 'Jwal'), /refining that note failed/);
  assert.doesNotMatch(memory.readTier('project', project), /a note/);
});

test('addEntry dedups against the whole tier like the reflection agent does', async () => {
  const project = makeProject();
  memory.ensureProjectMemory(project);
  memory.writeFile(
    'project',
    project,
    'lessons',
    '# Friday memory - project tier\n- (2026-01-01, task #1) always run the typechecker\n',
  );

  mockOptimizeReply({ resultText: 'FRIDAY_MEMORY_ENTRY {"lesson":"always run the typechecker"}' });
  await assert.rejects(
    () => memory.addEntry('project', project, 'run the typechecker always', 'Jwal'),
    /already in memory/,
  );
});

test('optimizeTier rewrites the tier with the files the optimizer returns and deletes the rest', async () => {
  const project = makeProject();
  memory.writeFile('project', project, 'lessons', '# Friday memory\n- one');
  memory.writeFile('project', project, 'scratch', '# Scratch\n- to be dropped');

  mockOptimizeReply({
    resultText: 'FRIDAY_MEMORY_FILES {"files":[{"name":"lessons","content":"# Friday memory\\n- one, merged"}]}',
    costUsd: 0.01,
  });

  const result = await memory.optimizeTier('project', project);
  assert.equal(result.before, 2);
  assert.equal(result.after, 1);
  assert.equal(result.cost_usd, 0.01);

  const files = memory.listFiles('project', project);
  assert.deepEqual(
    files.map(f => f.name),
    ['lessons.md'],
  );
  assert.match(files[0].content, /merged/);
});

test('optimizeTier refuses an empty tier and leaves it untouched', async () => {
  const project = makeProject();
  await assert.rejects(() => memory.optimizeTier('project', project), /nothing to optimize/);
  assert.equal(runClaude.mock.calls.length, 0);
});

test('optimizeTier surfaces a claude failure without touching any files on disk', async () => {
  const project = makeProject();
  memory.writeFile('project', project, 'lessons', '# Friday memory\n- keep me');
  runClaude.mockReturnValueOnce({
    promise: Promise.resolve({ ok: false, error: 'boom' } as ClaudeResult),
    cancel: vi.fn(),
  });

  await assert.rejects(() => memory.optimizeTier('project', project), /optimizer failed/);
  const files = memory.listFiles('project', project);
  assert.deepEqual(
    files.map(f => f.name),
    ['lessons.md'],
  );
  assert.match(files[0].content, /keep me/);
});

test('optimizeTier rejects a malformed file name from the optimizer without writing anything', async () => {
  const project = makeProject();
  memory.writeFile('project', project, 'lessons', '# Friday memory\n- keep me');
  mockOptimizeReply({
    resultText: 'FRIDAY_MEMORY_FILES {"files":[{"name":"../escape","content":"nope"}]}',
  });

  await assert.rejects(() => memory.optimizeTier('project', project), /file name must be/);
  const files = memory.listFiles('project', project);
  assert.deepEqual(
    files.map(f => f.name),
    ['lessons.md'],
  );
  assert.match(files[0].content, /keep me/);
});

test('optimizeTier keeps an existing always.md on disk even when the optimizer drops it', async () => {
  const project = makeProject();
  memory.writeFile('project', project, 'lessons', '# Friday memory\n- one');
  memory.writeFile('project', project, 'always', '# Always\n- never skip the linter');

  mockOptimizeReply({
    resultText: 'FRIDAY_MEMORY_FILES {"files":[{"name":"lessons","content":"# Friday memory\\n- one, merged"}]}',
  });

  await memory.optimizeTier('project', project);
  const files = memory.listFiles('project', project);
  const always = files.find(f => f.name === 'always.md');
  assert.ok(always, 'always.md must survive an optimizer reply that omits it');
  assert.match(always.content, /never skip the linter/);
});

// ---------- categories ----------

test('categoryFile maps a category-named file to its category, case-insensitively, and everything else to null', () => {
  assert.equal(memory.categoryFile('git.md'), 'git');
  assert.equal(memory.categoryFile('Git.md'), 'git');
  assert.equal(memory.categoryFile('TESTING.md'), 'testing');
  assert.equal(memory.categoryFile('lessons.md'), null);
  assert.equal(memory.categoryFile('always.md'), null);
  assert.equal(memory.categoryFile('code style.md'), null);
});

test('addEntry with a category lands in <category>.md, creating it with a heading once', async () => {
  const project = makeProject();
  memory.ensureProjectMemory(project);

  mockOptimizeReply({ resultText: 'FRIDAY_MEMORY_ENTRY {"lesson":"rebase onto main before opening a PR"}' });
  const first = await memory.addEntry('project', project, 'rebase before opening a PR', 'Jwal', 'git');
  assert.equal(first.name, 'git.md');
  assert.match(first.content, /^# Git/);
  assert.match(first.content, /- \(\d{4}-\d{2}-\d{2}, Jwal\) rebase onto main before opening a PR/);

  mockOptimizeReply({ resultText: 'FRIDAY_MEMORY_ENTRY {"lesson":"never force-push to main"}' });
  const second = await memory.addEntry('project', project, 'never force-push to main', 'Jwal', 'git');
  assert.equal(second.name, 'git.md');
  const headingCount = (second.content.match(/^# Git/gm) ?? []).length;
  assert.equal(headingCount, 1, 'a second entry to the same category must not add a second heading');
  assert.match(second.content, /never force-push to main/);

  // The uncategorized lessons.md is untouched by category entries.
  const lessons = memory.listFiles('project', project).find(f => f.name === 'lessons.md')!;
  assert.doesNotMatch(lessons.content, /force-push/);
});

test('addEntry without a category still lands in lessons.md', async () => {
  const project = makeProject();
  memory.ensureProjectMemory(project);
  mockOptimizeReply({ resultText: 'FRIDAY_MEMORY_ENTRY {"lesson":"a plain uncategorized lesson"}' });

  const file = await memory.addEntry('project', project, 'a plain uncategorized lesson', 'Jwal');
  assert.equal(file.name, 'lessons.md');
  assert.match(file.content, /a plain uncategorized lesson/);
});

test('addEntry rejects a category outside the closed vocabulary', async () => {
  const project = makeProject();
  memory.ensureProjectMemory(project);
  await assert.rejects(
    // @ts-expect-error deliberately passing a value outside the LessonCategory union
    () => memory.addEntry('project', project, 'a note', 'Jwal', 'not-a-real-category'),
    /unknown memory category/,
  );
  assert.equal(runClaude.mock.calls.length, 0);
});

test('addEntry dedups a category entry against a duplicate already sitting in lessons.md', async () => {
  const project = makeProject();
  memory.ensureProjectMemory(project);
  memory.writeFile(
    'project',
    project,
    'lessons',
    '# Friday memory - project tier\n- (2026-01-01, task #1) always run the typechecker\n',
  );

  mockOptimizeReply({ resultText: 'FRIDAY_MEMORY_ENTRY {"lesson":"always run the typechecker"}' });
  await assert.rejects(
    () => memory.addEntry('project', project, 'run the typechecker always', 'Jwal', 'tooling'),
    /already in memory/,
  );
  assert.equal(fs.existsSync(path.join(PROJECTS_DIR, project.dir, '.friday', 'memory', 'tooling.md')), false);
});
