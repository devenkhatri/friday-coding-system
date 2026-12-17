import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { many, one, run as dbRun } from '../../db.js';
import { git } from '../gitops.js';
import { makeProject, makeRepo, makeRun, makeTask, mockClaude } from '../../test/fixtures.js';
import { parseHeader } from '../codeMap/format.js';
import { headSha } from '../codeMap/stale.js';
import { finalize, codeMapSection } from './finalize.js';

// Decision 4 (docs/code-map-plan.md): the PR refreshes its own map. finalize()
// is exercised for real against a real git worktree - only the code_map
// agent's own Claude session is faked, the same way sync.test.ts fakes it - so
// confinement, stamping and the branch's own commit are all exercised for
// real, and the PR/push step is turned off (finalize.pr: 'skip') so nothing
// here needs a GitHub account or a network call.

const runClaude = mockClaude();
vi.mock('../claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...(args as [])),
  killTree: () => {},
}));

// No GitHub account is signed in during a test: the run acts as nobody, which
// keeps the finalize path on its normal, ambient-gh course.
vi.mock('../githubIdentity.js', () => ({
  writeIdentity: async () => ({ token: null, login: null, source: 'none' }),
  authorFor: async () => null,
  unresolvedNote: () => null,
}));

// Round two, step 3: one test below exercises the PR body itself, which needs
// a PR to actually get created - everything else here runs with `pr: 'skip'`
// and never reaches gitops.createPr. Only the network-facing calls are faked;
// everything else (git, commitAll, aheadCount, defaultBranch, refExists, ...)
// stays real, the same as the rest of this file.
const createPr = vi.fn(async (..._args: unknown[]) => 'https://github.com/acme/repo/pull/1');
vi.mock('../gitops.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../gitops.js')>();
  return {
    ...actual,
    hasRemote: async () => true,
    push: async () => {},
    prUrlForBranch: async () => null,
    createPr: (...args: unknown[]) => createPr(...(args as [])),
  };
});

vi.setConfig({ testTimeout: 30_000 });

const made: string[] = [];

function write(root: string, rel: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
}
const read = (root: string, rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');

async function commit(root: string, message: string): Promise<string> {
  await git(['add', '-A'], root);
  await git(['commit', '-q', '-m', message], root);
  return headSha(root);
}

const indexBody = (sha: string) => `<!-- friday-map index synced=${sha} -->\n# App\n\nWhat it is.\n`;
const areaBody = (covers: string, sha: string, title: string) =>
  `<!-- friday-map covers=${covers} synced=${sha} -->\n# ${title}\n\nWhat it does.\n`;

/** A repository with an initial commit, checked out on `main`, and - unless
 * `opts.map === false` - a map whose headers are stamped to that commit. */
async function makeRepoOnDisk(opts: { map?: boolean } = {}): Promise<{ clone: string; baseSha: string }> {
  const clone = fs.mkdtempSync(path.join(os.tmpdir(), 'finalize-codemap-'));
  made.push(clone);
  await git(['init', '-q', '-b', 'main'], clone);
  for (const [k, v] of [
    ['user.email', 't@t'],
    ['user.name', 't'],
    ['commit.gpgsign', 'false'],
    ['core.autocrlf', 'false'],
  ])
    await git(['config', k, v], clone);

  write(clone, 'src/runner/lifecycle.ts', 'the runner\n');
  write(clone, 'README.md', 'a file no area covers\n');
  if (opts.map !== false) {
    write(clone, 'docs/map/README.md', indexBody('pending'));
    write(clone, 'docs/map/runner.md', areaBody('src/runner/', 'pending', 'The runner'));
  }
  const first = await commit(clone, 'the code and its map');
  let baseSha = first;
  if (opts.map !== false) {
    write(clone, 'docs/map/README.md', indexBody(first));
    write(clone, 'docs/map/runner.md', areaBody('src/runner/', first, 'The runner'));
    baseSha = await commit(clone, 'stamp the map');
  }
  return { clone, baseSha };
}

/** A worktree on its own task branch, off `main`. */
async function branchWorktree(clone: string): Promise<string> {
  const wt = path.join(path.dirname(clone), `wt-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  made.push(wt);
  await git(['worktree', 'add', '-q', '-b', `friday/task-${Date.now()}`, wt, 'main'], clone);
  return wt;
}

/** The fake code_map agent: writes exactly what `files` says into the session's cwd. */
function agentWrites(files: Record<string, string>): void {
  runClaude.mockImplementation((opts: { cwd: string; prompt: string }) => {
    for (const [rel, body] of Object.entries(files)) write(opts.cwd, rel, body);
    return {
      pid: 1,
      outFile: 'x',
      cancel: vi.fn(),
      promise: Promise.resolve({ ok: true, sessionId: 's', costUsd: 0.02, resultText: '' }),
    };
  });
}

function newRun(
  projectId: number,
  repoId: number,
  wt: string,
  opts: { taskId?: number; finalize?: Record<string, unknown> } = {},
): { runId: number; taskId: number } {
  const taskId = opts.taskId ?? makeTask(projectId, { title: 'Refresh the runner' }).id;
  const run = makeRun(taskId, projectId, repoId, {
    worktree: wt,
    branch: path.basename(wt),
    baseBranch: 'main',
    status: 'running',
    workflowDef: {
      name: 'Feature',
      description: '',
      stages: [],
      // No PR/push (nothing here needs a GitHub account or a network call) and
      // no base-branch sync stage (already proven in finalizeSync.test.ts /
      // finalize.test.ts; irrelevant to the code map hook under test here).
      finalize: { commit: true, pr: 'skip', sync: false, ...opts.finalize },
      reflection: false,
    },
  });
  return { runId: run.id, taskId };
}

function commentsFor(taskId: number): string[] {
  return many<{ body: string }>('SELECT body FROM comments WHERE task_id = ? ORDER BY id', taskId).map(c => c.body);
}

beforeEach(() => {
  runClaude.mockReset();
  createPr.mockClear();
});
afterEach(() => {
  for (const t of ['comments', 'task_activity', 'runs', 'tasks', 'repos', 'projects']) dbRun(`DELETE FROM ${t}`);
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

test('a run whose branch touches a covered folder reaches finalize with the refreshed area file in its commit', async () => {
  const projectId = makeProject({ dir: `x-${Date.now()}-${Math.random().toString(36).slice(2)}` }).id;
  const { clone } = await makeRepoOnDisk();
  const repoId = makeRepo(projectId, { name: 'app', path: clone, hasRemote: false, defaultBranch: 'main' }).id;
  const wt = await branchWorktree(clone);
  // The run's own work, left uncommitted the way a stage leaves it for
  // finalize's commit - a change under the folder the "runner" area covers.
  write(wt, 'src/runner/lifecycle.ts', 'the runner, changed by the run\n');
  agentWrites({ 'docs/map/runner.md': areaBody('src/runner/', 'pending', 'The runner, refreshed by the map agent') });

  const { runId, taskId } = newRun(projectId, repoId, wt);
  await finalize(runId);

  assert.equal(runClaude.mock.calls.length, 1, 'the code map agent ran exactly once');
  const prompt = String(runClaude.mock.calls[0][0].prompt);
  assert.match(prompt, /docs\/map\/runner\.md/, 'the prompt names the stale area file');

  // finalize() commits twice: the run's own work first (commitRun, before the
  // map is even looked at), then whatever the map agent left dirty, folded
  // into the existing commit publishBranch already makes to push the branch.
  // So HEAD carries the map refresh and HEAD^ is the commit `refreshForRun`
  // measured and stamped against - decision 7: the server stamps `synced`,
  // never the agent.
  const log = (await git(['log', '--format=%H', 'main..HEAD'], wt)).stdout.trim().split('\n').filter(Boolean);
  assert.equal(log.length, 2, "the run's own commit, then the map refresh folded into publishBranch's commit");
  const runCommit = (await git(['rev-parse', 'HEAD^'], wt)).stdout.trim();

  const rewritten = read(wt, 'docs/map/runner.md');
  assert.match(rewritten, /The runner, refreshed by the map agent/);
  assert.equal(parseHeader(rewritten)?.synced, runCommit);
  // Round three, decision 7: the stale area makes the index stale too
  // (decision 3), so the server hands it to the agent and restamps it with the
  // same checked commit even though the fake agent never touched its text.
  assert.equal(parseHeader(read(wt, 'docs/map/README.md'))?.synced, runCommit);

  const touchedByRun = (await git(['show', '--name-only', '--format=', 'HEAD^'], wt)).stdout.trim().split('\n');
  assert.deepEqual(touchedByRun, ['src/runner/lifecycle.ts']);
  const touchedByPublish = (await git(['show', '--name-only', '--format=', 'HEAD'], wt)).stdout.trim().split('\n');
  assert.deepEqual(
    touchedByPublish,
    ['docs/map/README.md', 'docs/map/runner.md'],
    'the map refresh is present in the final commit',
  );

  const status = one<{ status: string }>('SELECT status FROM tasks WHERE id = ?', taskId)!.status;
  assert.equal(status, 'review');
  const summary = commentsFor(taskId).join('\n');
  assert.match(summary, /Code map refreshed: docs\/map\/README\.md, docs\/map\/runner\.md/);
});

test('a run touching nothing the map covers starts no code map agent', async () => {
  const projectId = makeProject({ dir: `x-${Date.now()}-${Math.random().toString(36).slice(2)}` }).id;
  const { clone } = await makeRepoOnDisk();
  const repoId = makeRepo(projectId, { name: 'app', path: clone, hasRemote: false, defaultBranch: 'main' }).id;
  const wt = await branchWorktree(clone);
  // An edit to a file that already existed and that no area covers.
  write(wt, 'README.md', 'a change nobody maps, to a file that already existed\n');

  const { runId, taskId } = newRun(projectId, repoId, wt);
  await finalize(runId);

  assert.equal(runClaude.mock.calls.length, 0, 'no agent was started for an uncovered change');
  const summary = commentsFor(taskId).join('\n');
  assert.doesNotMatch(summary, /Code map refreshed/);
  assert.equal(one<{ status: string }>('SELECT status FROM tasks WHERE id = ?', taskId)!.status, 'review');
});

// Round two, step 3: codeMapSection is the pure builder behind the PR body's
// "## Code map" section - tested directly against the three shapes
// refreshForRun's result can take, without needing a run or a git worktree.
test('codeMapSection: no section when nothing was refreshed and nothing is stale', () => {
  assert.equal(codeMapSection({ refreshed: [], stale: [], error: null }), '');
});

test('codeMapSection: names what was refreshed', () => {
  assert.equal(
    codeMapSection({ refreshed: ['docs/map/runner.md', 'docs/map/db.md'], stale: [], error: null }),
    '## Code map\n\nRefreshed by this PR: docs/map/runner.md, docs/map/db.md',
  );
});

test('codeMapSection: names what is still stale, with the error on its own line', () => {
  assert.equal(
    codeMapSection({ refreshed: [], stale: ['docs/map/runner.md'], error: 'the map agent timed out' }),
    '## Code map\n\nStill stale, refresh it after merging: docs/map/runner.md\n\nthe map agent timed out',
  );
});

test('codeMapSection: both refreshed and still-stale files get their own line', () => {
  assert.equal(
    codeMapSection({ refreshed: ['docs/map/runner.md'], stale: ['docs/map/db.md'], error: null }),
    '## Code map\n\nRefreshed by this PR: docs/map/runner.md\n\nStill stale, refresh it after merging: docs/map/db.md',
  );
});

test('a run whose PR is actually opened carries the code map section in the PR body', async () => {
  const projectId = makeProject({ dir: `x-${Date.now()}-${Math.random().toString(36).slice(2)}` }).id;
  const { clone } = await makeRepoOnDisk();
  const repoId = makeRepo(projectId, { name: 'app', path: clone, hasRemote: true, defaultBranch: 'main' }).id;
  const wt = await branchWorktree(clone);
  write(wt, 'src/runner/lifecycle.ts', 'the runner, changed by the run\n');
  agentWrites({ 'docs/map/runner.md': areaBody('src/runner/', 'pending', 'The runner, refreshed by the map agent') });

  const { runId } = newRun(projectId, repoId, wt, { finalize: { pr: 'auto' } });
  await finalize(runId);

  assert.equal(createPr.mock.calls.length, 1, 'the PR was opened');
  const body = String((createPr.mock.calls[0][1] as { body: string }).body);
  assert.match(body, /## Code map\n\nRefreshed by this PR: docs\/map\/README\.md, docs\/map\/runner\.md/);
});

test('a run touching nothing the map covers opens a PR with no Code map section', async () => {
  const projectId = makeProject({ dir: `x-${Date.now()}-${Math.random().toString(36).slice(2)}` }).id;
  const { clone } = await makeRepoOnDisk();
  const repoId = makeRepo(projectId, { name: 'app', path: clone, hasRemote: true, defaultBranch: 'main' }).id;
  const wt = await branchWorktree(clone);
  write(wt, 'README.md', 'a change nobody maps, to a file that already existed\n');

  const { runId } = newRun(projectId, repoId, wt, { finalize: { pr: 'auto' } });
  await finalize(runId);

  assert.equal(createPr.mock.calls.length, 1, 'the PR was still opened');
  const body = String((createPr.mock.calls[0][1] as { body: string }).body);
  assert.doesNotMatch(body, /## Code map/);
});

test('a run whose worktree has no map starts no code map agent', async () => {
  const projectId = makeProject({ dir: `x-${Date.now()}-${Math.random().toString(36).slice(2)}` }).id;
  const { clone } = await makeRepoOnDisk({ map: false });
  const repoId = makeRepo(projectId, { name: 'app', path: clone, hasRemote: false, defaultBranch: 'main' }).id;
  const wt = await branchWorktree(clone);
  write(wt, 'src/runner/lifecycle.ts', 'changed, but there is no map to refresh\n');

  const { runId, taskId } = newRun(projectId, repoId, wt);
  await finalize(runId);

  assert.equal(runClaude.mock.calls.length, 0, 'a repository with no map is never touched (decision 10)');
  const summary = commentsFor(taskId).join('\n');
  assert.doesNotMatch(summary, /Code map refreshed/);
});
