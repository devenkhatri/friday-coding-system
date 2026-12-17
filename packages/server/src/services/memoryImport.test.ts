import { test, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { many, run as dbRun, one } from '../db.js';
import type { ProjectRow, LessonRow } from '../db/rows.js';
import * as memory from './memory.js';
import * as learning from './learning.js';
import * as memoryImport from './memoryImport.js';
import { makeProject } from '../test/fixtures.js';

// Each test gets a clean lessons table and a clean projects table, since
// importAll (and findSimilar's dedup scan) reads across every project in the
// database. The memory folders themselves (project, global, system) are reset
// per test by overwriting lessons.md directly rather than relying on whatever
// an earlier test left behind.
beforeEach(() => {
  for (const t of ['lessons', 'projects']) dbRun(`DELETE FROM ${t}`);
});

function newProject(): ProjectRow {
  const fixture = makeProject({ onDisk: true });
  return one<ProjectRow>('SELECT * FROM projects WHERE id = ?', fixture.id)!;
}

function writeLessons(tier: memory.Tier, project: ProjectRow | null, lines: string[]): void {
  memory.writeFile(tier, project, 'lessons', lines.join('\n'));
}

test('dated task bullets become reflection lessons, split into situation and rule four different ways', () => {
  const project = newProject();
  memory.ensureProjectMemory(project);
  writeLessons('project', project, [
    '# Friday memory - project tier',
    '',
    '- (2026-08-01, task #10) The auth middleware never runs twice per request. It short-circuits on cached sessions.',
    '- (2026-08-02, task #11) When running the sync stage against a rebased branch: delete the lockfile and reinstall dependencies before continuing.',
    '- (2026-08-03, task #12) When the debounce timer fires, the mock clock races the assertion so tests flake under fast machines.',
    '- (2026-08-04, task #13) some tests are flaky under load',
    '',
  ]);

  const stats = memoryImport.importTier('project', project);
  assert.equal(stats.imported, 4);
  assert.equal(stats.folded, 0);

  const rows = many<LessonRow>('SELECT * FROM lessons ORDER BY id');
  assert.equal(rows.length, 4);
  for (const r of rows) {
    assert.equal(r.tier, 'project');
    assert.equal(r.project_id, project.id);
    assert.equal(r.provenance, 'reflection');
    assert.equal(r.confidence, 0.5);
  }

  // ". " split
  assert.equal(rows[0].situation, 'The auth middleware never runs twice per request');
  assert.equal(rows[0].rule, 'It short-circuits on cached sessions.');
  assert.equal(rows[0].created_at, '2026-08-01T00:00:00.000Z');

  // ": " split, with the leading "When " stripped
  assert.equal(rows[1].situation, 'running the sync stage against a rebased branch');
  assert.equal(rows[1].rule, 'delete the lockfile and reinstall dependencies before continuing.');
  assert.equal(rows[1].created_at, '2026-08-02T00:00:00.000Z');

  // leading-When, comma split
  assert.equal(rows[2].situation, 'the debounce timer fires');
  assert.equal(rows[2].rule, 'the mock clock races the assertion so tests flake under fast machines.');
  assert.equal(rows[2].created_at, '2026-08-03T00:00:00.000Z');

  // no split available: the tier default
  assert.equal(rows[3].situation, 'working in this codebase');
  assert.equal(rows[3].rule, 'some tests are flaky under load');
  assert.equal(rows[3].created_at, '2026-08-04T00:00:00.000Z');

  const scope = JSON.parse(rows[0].scope) as { keywords: string[] };
  assert.ok(scope.keywords.length > 0);
  assert.ok(scope.keywords.every(k => k.length > 3));
});

test('an imperative opening stays whole as the rule; separators inside parentheses and abbreviations do not split', () => {
  const project = newProject();
  memory.ensureProjectMemory(project);
  writeLessons('project', project, [
    '# Friday memory - project tier',
    '',
    '- (2026-08-05, task #14) Extract operation helpers when a business operation needs multiple entry points. This keeps the paths consistent.',
    '- (2026-08-06, task #15) Token-scoped SSE channels (pattern: mint, emit, close) keep authorization clean. Use them for live previews.',
    '- (2026-08-07, task #16) Abbreviations like e.g. this one must not split. The rule follows here.',
    '',
  ]);

  memoryImport.importTier('project', project);
  const rows = many<LessonRow>('SELECT * FROM lessons ORDER BY id');
  assert.equal(rows.length, 3);

  assert.equal(rows[0].situation, 'working in this codebase');
  assert.equal(
    rows[0].rule,
    'Extract operation helpers when a business operation needs multiple entry points. This keeps the paths consistent.',
  );

  assert.equal(rows[1].situation, 'Token-scoped SSE channels (pattern: mint, emit, close) keep authorization clean');
  assert.equal(rows[1].rule, 'Use them for live previews.');

  assert.equal(rows[2].situation, 'Abbreviations like e.g. this one must not split');
  assert.equal(rows[2].rule, 'The rule follows here.');
});

test('a human bullet and the header stay; the backup holds the original text and is invisible to listFiles', () => {
  const project = newProject();
  memory.ensureProjectMemory(project);
  const original = [
    '# Friday memory - project tier',
    '',
    'Lessons specific to this project and its codebases.',
    '',
    '- (2026-09-01, Jwal) never restart the live instance',
    '- (2026-08-15, task #7) When the runner retries a stage, the worktree keeps stale node_modules: run npm ci again.',
    '',
  ].join('\n');
  writeLessons('project', project, [original]);
  const dir = memory.memoryDir('project', project)!;
  const onDiskBefore = fs.readFileSync(path.join(dir, memory.LESSONS_FILE), 'utf8');

  const stats = memoryImport.importTier('project', project);
  assert.equal(stats.imported, 1);
  assert.equal(stats.folded, 0);
  assert.equal(stats.kept, 1);

  const after = fs.readFileSync(path.join(dir, memory.LESSONS_FILE), 'utf8');
  assert.match(after, /# Friday memory - project tier/);
  assert.match(after, /never restart the live instance/);
  assert.doesNotMatch(after, /task #7/);
  assert.doesNotMatch(after, /worktree keeps stale node_modules/);

  const backups = fs.readdirSync(dir).filter(n => n.startsWith(`${memory.LESSONS_FILE}.bak-`));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), 'utf8'), onDiskBefore);

  assert.deepEqual(
    memory.listFiles('project', project).map(f => f.name),
    ['lessons.md'],
  );
});

test('global and system tiers import with project_id null', () => {
  writeLessons('global', null, [
    '# Friday memory - global tier',
    '',
    '- (2026-07-01, task #1) When a background sweep throws, the process keeps running silently: wrap every sweep in try/catch and log the error.',
    '',
  ]);
  writeLessons('system', null, [
    '# Friday memory - system tier',
    '',
    '- (2026-07-02, task #2) claude CLI on this machine ignores CLAUDE_CONFIG_DIR when a shell alias overrides it: always call the absolute binary path.',
    '',
  ]);

  const g = memoryImport.importTier('global', null);
  const s = memoryImport.importTier('system', null);
  assert.equal(g.imported, 1);
  assert.equal(s.imported, 1);

  const rows = many<LessonRow>('SELECT * FROM lessons ORDER BY id');
  assert.equal(rows.length, 2);
  assert.equal(rows[0].tier, 'global');
  assert.equal(rows[0].project_id, null);
  assert.equal(rows[1].tier, 'system');
  assert.equal(rows[1].project_id, null);
});

test('a bullet that duplicates an existing active lesson folds into it instead of inserting a new row', () => {
  const project = newProject();
  memory.ensureProjectMemory(project);

  const existing = learning.upsertLesson(project.id, {
    tier: 'project',
    situation: 'the mock clock races the debounce timer during a test',
    rule: 'call vi.useFakeTimers before the component mounts so the timer is deterministic',
    scope: {},
    confidence: 0.6,
    provenance: 'human',
    fingerprint: null,
    evidence: [],
  });
  assert.equal(existing.times_seen, 1);

  writeLessons('project', project, [
    '# Friday memory - project tier',
    '',
    '- (2026-08-20, task #22) When the mock clock races the debounce timer during a test, call vi.useFakeTimers before the component mounts so the timer is deterministic.',
    '',
  ]);

  const stats = memoryImport.importTier('project', project);
  assert.equal(stats.imported, 0);
  assert.equal(stats.folded, 1);

  const rows = many<LessonRow>('SELECT * FROM lessons WHERE project_id = ?', project.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, existing.id);
  assert.equal(rows[0].times_seen, 2);
});

test('running importTier twice changes nothing the second time and writes no second backup', () => {
  const project = newProject();
  memory.ensureProjectMemory(project);
  writeLessons('project', project, [
    '# Friday memory - project tier',
    '',
    '- (2026-08-05, task #30) When the export bundle exceeds 100MB, the request silently times out: raise MAX_EXPORT_BYTES or trim attachments first.',
    '',
  ]);

  const first = memoryImport.importTier('project', project);
  assert.equal(first.imported, 1);

  const dir = memory.memoryDir('project', project)!;
  const backupsAfterFirst = fs.readdirSync(dir).filter(n => n.startsWith(`${memory.LESSONS_FILE}.bak-`));
  assert.equal(backupsAfterFirst.length, 1);
  const contentAfterFirst = fs.readFileSync(path.join(dir, memory.LESSONS_FILE), 'utf8');

  const second = memoryImport.importTier('project', project);
  assert.deepEqual(second, { imported: 0, folded: 0, kept: 0 });

  const backupsAfterSecond = fs.readdirSync(dir).filter(n => n.startsWith(`${memory.LESSONS_FILE}.bak-`));
  assert.equal(backupsAfterSecond.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, memory.LESSONS_FILE), 'utf8'), contentAfterFirst);
});

test('importAll runs global, system, and every project tier', () => {
  writeLessons('global', null, [
    '# Friday memory - global tier',
    '',
    '- (2026-06-01, task #100) When a migration id is reused, the schema drift test fails at boot: never renumber a shipped migration id.',
    '',
  ]);
  writeLessons('system', null, [
    '# Friday memory - system tier',
    '',
    '- (2026-06-02, task #101) On this machine, port 4520 is sometimes already bound by a zombie node process: kill it by pid before starting the server.',
    '',
  ]);

  const projectA = newProject();
  memory.ensureProjectMemory(projectA);
  writeLessons('project', projectA, [
    '# Friday memory - project tier',
    '',
    '- (2026-06-03, task #102) When the board reorders a column, the drag preview lags behind the cursor: throttle the pointermove handler.',
    '',
  ]);

  const projectB = newProject();
  memory.ensureProjectMemory(projectB);
  writeLessons('project', projectB, [
    '# Friday memory - project tier',
    '',
    '- (2026-06-04, task #103) When a repo sync runs twice concurrently, the digest file is corrupted: lock sync per repo.',
    '',
  ]);

  const result = memoryImport.importAll();
  assert.equal(result.tiers, 4); // global + system + 2 projects
  assert.equal(result.imported, 4);
  assert.equal(result.folded, 0);
});
