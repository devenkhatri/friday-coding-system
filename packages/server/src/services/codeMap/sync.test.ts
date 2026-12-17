import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { one, run as dbRun } from '../../db.js';
import type { CodeMapRow, RepoRow } from '../../db/rows.js';
import { git } from '../gitops.js';
import { makeProject, makeRepo, makeRun, makeTask, mockClaude } from '../../test/fixtures.js';
import { parseHeader } from './format.js';
import { headSha } from './stale.js';

// The code map kept up to date: inside the pull request that made it stale, and
// on the base branch afterwards. The agent is faked the way repoContext.test.ts
// fakes it - the fake performs the edit a real map agent would, so confinement,
// stamping, committing and pushing are all exercised for real.

const runClaude = mockClaude();
vi.mock('../claude.js', () => ({ runClaude: (...args: unknown[]) => runClaude(...args), killTree: () => {} }));
const sync = await import('./sync.js');
const status = await import('./status.js');

vi.setConfig({ testTimeout: 90_000 });

const made: string[] = [];
const extraProjects: number[] = [];
let projectId = 0;
let repoId = 0;
let clone = '';
let bare = '';
let firstSha = '';

function write(root: string, rel: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
}
const read = (root: string, rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

async function commit(root: string, message: string): Promise<string> {
  await git(['add', '-A'], root);
  await git(['commit', '-q', '-m', message], root);
  return headSha(root);
}

const indexBody = (sha: string) => `<!-- friday-map index synced=${sha} -->\n# Repo\n\nWhat it is.\n`;
const areaBody = (covers: string, sha: string, title: string) =>
  `<!-- friday-map covers=${covers} synced=${sha} -->\n# ${title}\n\nWhat it does.\n`;

// A repository with a bare remote, a map whose headers are stamped with the
// commit that introduced the code, and two areas so a refresh can be seen to
// touch only one of them.
async function makeRepoOnDisk(opts: { map?: boolean } = {}): Promise<void> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-sync-'));
  made.push(root);
  bare = path.join(root, 'remote.git');
  clone = path.join(root, 'clone');
  await git(['init', '-q', '--bare', '-b', 'main', bare], root);
  fs.mkdirSync(clone, { recursive: true });
  await git(['init', '-q', '-b', 'main'], clone);
  for (const [k, v] of [
    ['user.email', 't@t'],
    ['user.name', 't'],
    ['commit.gpgsign', 'false'],
    ['core.autocrlf', 'false'],
  ])
    await git(['config', k, v], clone);

  write(clone, 'src/runner/lifecycle.ts', 'the runner\n');
  write(clone, 'src/board/board.ts', 'the board\n');
  write(clone, 'README.md', 'a file no area covers\n');
  if (opts.map !== false) {
    write(clone, 'docs/map/README.md', indexBody('pending'));
    write(clone, 'docs/map/runner.md', areaBody('src/runner/', 'pending', 'The runner'));
    write(clone, 'docs/map/board.md', areaBody('src/board/', 'pending', 'The board'));
  }
  firstSha = await commit(clone, 'the code and its map');
  if (opts.map !== false) {
    // Stamping is a second, docs-only commit, exactly as a real sync makes it:
    // changes under docs/map/ never make the map stale, so this leaves the map
    // current against the code it describes.
    write(clone, 'docs/map/README.md', indexBody(firstSha));
    write(clone, 'docs/map/runner.md', areaBody('src/runner/', firstSha, 'The runner'));
    write(clone, 'docs/map/board.md', areaBody('src/board/', firstSha, 'The board'));
    await commit(clone, 'stamp the map');
  }
  await git(['remote', 'add', 'origin', bare], clone);
  await git(['push', '-q', '-u', 'origin', 'main'], clone);

  projectId = makeProject({ dir: 'x' }).id;
  repoId = makeRepo(projectId, { name: 'app', path: clone, hasRemote: true, defaultBranch: 'main' }).id;
}

const repoRow = () => one<RepoRow>('SELECT * FROM repos WHERE id = ?', repoId)!;
const mapRow = () => one<CodeMapRow>('SELECT * FROM code_map WHERE repo_id = ?', repoId);

/** The fake agent: writes exactly what `files` says into the session's cwd, plus
 * whatever mischief the test asked for, and reports a cost. */
function agentWrites(files: Record<string, string>, mischief?: (cwd: string) => void) {
  runClaude.mockImplementation((opts: { cwd: string }) => {
    for (const [rel, body] of Object.entries(files)) write(opts.cwd, rel, body);
    mischief?.(opts.cwd);
    return {
      pid: 1,
      outFile: 'x',
      cancel: vi.fn(),
      promise: Promise.resolve({ ok: true, sessionId: 's', costUsd: 0.01, resultText: '' }),
    };
  });
}

async function branchWorktree(change: () => void): Promise<string> {
  const wt = path.join(path.dirname(clone), `wt-${Date.now()}`);
  await git(['worktree', 'add', '-q', '-b', 'friday/task', wt, 'main'], clone);
  change();
  return wt;
}

beforeEach(() => {
  runClaude.mockReset();
});
afterEach(() => {
  dbRun('DELETE FROM projects WHERE id = ?', projectId);
  for (const pid of extraProjects.splice(0)) dbRun('DELETE FROM projects WHERE id = ?', pid);
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

// ---------- refreshForRun ----------

test('refreshForRun refreshes only the area the branch made stale and stamps it with HEAD', async () => {
  await makeRepoOnDisk();
  const wt = await branchWorktree(() => {});
  write(wt, 'src/runner/lifecycle.ts', 'the runner, changed by the run\n');
  await commit(wt, "the run's own work");
  agentWrites({ 'docs/map/runner.md': areaBody('src/runner/', 'pending', 'The runner, refreshed') });

  const runId = makeRun(makeTask(projectId).id, projectId, repoId, { worktree: wt, baseBranch: 'main' }).id;
  const notes: string[] = [];
  await sync.refreshForRun(
    { id: runId, worktree: wt, base_branch: 'main', repo_id: repoId, project_id: projectId },
    notes,
  );

  const prompt = String(runClaude.mock.calls[0][0].prompt);
  assert.ok(prompt.includes('docs/map/runner.md'), 'the stale area is named');
  assert.ok(!prompt.includes('docs/map/board.md'), 'the current area is left alone');
  // Round three, decision 7: any stale area also makes the index stale
  // (decision 3), so the index is handed to the agent alongside runner.md and
  // gets restamped too, even though the fake agent only rewrote runner.md.
  assert.deepEqual(notes, ['Code map refreshed: docs/map/README.md, docs/map/runner.md']);
  const headNow = await headSha(wt);
  assert.equal(parseHeader(read(wt, 'docs/map/runner.md'))?.synced, headNow);
  assert.equal(
    parseHeader(read(wt, 'docs/map/README.md'))?.synced,
    headNow,
    'the index is restamped even though the agent left its text alone',
  );
  assert.equal(
    parseHeader(read(wt, 'docs/map/board.md'))?.synced,
    firstSha,
    'a file never handed to the agent keeps its old commit',
  );
  assert.equal(one<{ cost_usd: number }>('SELECT cost_usd FROM runs WHERE id = ?', runId)?.cost_usd, 0.01);
});

test("refreshForRun reverts what the agent wrote outside docs/map and keeps the run's own uncommitted work", async () => {
  await makeRepoOnDisk();
  const wt = await branchWorktree(() => {});
  write(wt, 'src/runner/lifecycle.ts', 'the runner, changed by the run\n');
  await commit(wt, "the run's own work");
  write(wt, 'src/board/board.ts', 'uncommitted work the run has not finished\n');
  agentWrites({ 'docs/map/runner.md': areaBody('src/runner/', 'pending', 'The runner, refreshed') }, cwd => {
    write(cwd, 'src/runner/lifecycle.ts', 'the agent had opinions about the code\n');
    write(cwd, 'notes.txt', 'and left this behind\n');
  });

  const notes: string[] = [];
  await sync.refreshForRun(
    {
      id: makeRun(makeTask(projectId).id, projectId, repoId, {}).id,
      worktree: wt,
      base_branch: 'main',
      repo_id: repoId,
      project_id: projectId,
    },
    notes,
  );

  assert.equal(read(wt, 'src/runner/lifecycle.ts'), 'the runner, changed by the run\n');
  assert.equal(read(wt, 'src/board/board.ts'), 'uncommitted work the run has not finished\n');
  assert.equal(fs.existsSync(path.join(wt, 'notes.txt')), false);
  assert.match(read(wt, 'docs/map/runner.md'), /The runner, refreshed/);
  // The uncommitted board.ts edit is itself a real change under a covered
  // prefix, so board.md is stale and handed to the agent too - which the fake
  // agent leaves alone. Round three: it is restamped anyway, the same as the
  // index, since it was in the list the agent was asked to look at.
  assert.deepEqual(notes, ['Code map refreshed: docs/map/README.md, docs/map/board.md, docs/map/runner.md']);
});

test('refreshForRun skips a refresh whose changes are all tests or docs (round two, step 5)', async () => {
  await makeRepoOnDisk();
  const wt = await branchWorktree(() => {});
  write(wt, 'src/runner/lifecycle.test.ts', 'a test-only change, in a folder the map does cover\n');
  write(wt, 'docs/some-plan.md', 'a plan document, not the code the map describes\n');
  await commit(wt, 'touch only a test and a doc');

  const notes: string[] = [];
  await sync.refreshForRun(
    {
      id: makeRun(makeTask(projectId).id, projectId, repoId, {}).id,
      worktree: wt,
      base_branch: 'main',
      repo_id: repoId,
      project_id: projectId,
    },
    notes,
  );

  assert.equal(runClaude.mock.calls.length, 0, 'a test-only, docs-only change starts no agent');
  assert.deepEqual(notes, []);
});

test('refreshForRun still refreshes when the same branch also touches real code', async () => {
  await makeRepoOnDisk();
  const wt = await branchWorktree(() => {});
  write(wt, 'src/runner/lifecycle.test.ts', 'a test change\n');
  write(wt, 'src/runner/lifecycle.ts', 'and a real change alongside it\n');
  await commit(wt, "the run's own work, code and its test together");
  agentWrites({ 'docs/map/runner.md': areaBody('src/runner/', 'pending', 'The runner, refreshed') });

  const notes: string[] = [];
  await sync.refreshForRun(
    {
      id: makeRun(makeTask(projectId).id, projectId, repoId, {}).id,
      worktree: wt,
      base_branch: 'main',
      repo_id: repoId,
      project_id: projectId,
    },
    notes,
  );

  assert.equal(runClaude.mock.calls.length, 1, 'the real change still starts the agent');
  assert.deepEqual(notes, ['Code map refreshed: docs/map/README.md, docs/map/runner.md']);
});

test('refreshForRun starts no agent when the branch touched nothing the map covers', async () => {
  await makeRepoOnDisk();
  const wt = await branchWorktree(() => {});
  write(wt, 'README.md', 'a change nobody maps, to a file that already existed\n');
  await commit(wt, 'edit an uncovered file');

  const notes: string[] = [];
  await sync.refreshForRun(
    {
      id: makeRun(makeTask(projectId).id, projectId, repoId, {}).id,
      worktree: wt,
      base_branch: 'main',
      repo_id: repoId,
      project_id: projectId,
    },
    notes,
  );

  assert.equal(runClaude.mock.calls.length, 0);
  assert.deepEqual(notes, []);
});

test('refreshForRun turns a failed agent into a note rather than a failed run', async () => {
  await makeRepoOnDisk();
  const wt = await branchWorktree(() => {});
  write(wt, 'src/runner/lifecycle.ts', 'changed\n');
  await commit(wt, "the run's own work");
  runClaude.mockImplementation(() => ({
    pid: 1,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({ ok: false, error: 'the CLI fell over' }),
  }));

  const notes: string[] = [];
  const result = await sync.refreshForRun(
    {
      id: makeRun(makeTask(projectId).id, projectId, repoId, {}).id,
      worktree: wt,
      base_branch: 'main',
      repo_id: repoId,
      project_id: projectId,
    },
    notes,
  );

  assert.equal(notes.length, 1);
  assert.match(notes[0], /^Code map refresh skipped: .*the CLI fell over/);
  // Round three: `refreshed` means "files this refresh wrote" - a failed run
  // wrote nothing, so `stale` (only non-empty after a failure) carries the
  // honest list of what still needs a look, index included.
  assert.deepEqual(result.refreshed, []);
  assert.deepEqual(result.stale, ['docs/map/README.md', 'docs/map/runner.md']);
});

// ---------- syncBase ----------

test('syncBase pushes one docs-only commit to the base branch and leaves no worktree or branch behind', async () => {
  await makeRepoOnDisk();
  write(clone, 'src/runner/lifecycle.ts', 'the runner, changed by somebody else\n');
  await commit(clone, 'a merge Friday did not make');
  await git(['push', '-q', 'origin', 'main'], clone);
  agentWrites({ 'docs/map/runner.md': areaBody('src/runner/', 'pending', 'The runner, caught up') });

  const result = await sync.syncBase(repoRow(), { token: null, author: { name: 't', email: 't@t' } });

  assert.deepEqual(
    { refreshed: result.refreshed, pushed: result.pushed, error: result.error, cost: result.cost },
    // The index is stale too (any stale area makes it so - decision 3), so it
    // is handed to the agent and restamped alongside runner.md even though the
    // fake agent only rewrote runner.md (round three, decision 7).
    { refreshed: ['docs/map/README.md', 'docs/map/runner.md'], pushed: true, error: null, cost: 0.01 },
  );
  const log = (await git(['log', '--format=%s', 'main'], bare)).stdout.trim().split('\n');
  assert.equal(log[0], 'Refresh the code map');
  const touched = (await git(['show', '--name-only', '--format=', 'main'], bare)).stdout.trim().split('\n');
  assert.deepEqual(touched, ['docs/map/README.md', 'docs/map/runner.md'], 'exactly one docs-only commit');
  const checkedSha = (await git(['rev-parse', 'main~1'], bare)).stdout.trim();
  const pushed = (await git(['show', 'main:docs/map/runner.md'], bare)).stdout;
  assert.equal(parseHeader(pushed)?.synced, checkedSha);
  const pushedIndex = (await git(['show', 'main:docs/map/README.md'], bare)).stdout;
  assert.equal(parseHeader(pushedIndex)?.synced, checkedSha, 'the index is restamped with the same checked commit');
  // The clone the status is read from is brought forward to the pushed commit,
  // so the Repositories tab does not show the map as stale until a pull.
  assert.equal(
    (await git(['rev-parse', 'main'], clone)).stdout.trim(),
    (await git(['rev-parse', 'main'], bare)).stdout.trim(),
  );

  assert.equal((await git(['worktree', 'list'], clone)).stdout.trim().split('\n').length, 1);
  assert.equal((await git(['branch', '--list', 'friday/code-map-sync-*'], clone)).stdout.trim(), '');
  assert.deepEqual(
    { pushed: mapRow()?.pushed, error: mapRow()?.error, cost: mapRow()?.cost_usd },
    {
      pushed: 1,
      error: null,
      cost: 0.01,
    },
  );
});

test('syncBase records a refused push as pushed = 0 and an error, without throwing', async () => {
  await makeRepoOnDisk();
  write(clone, 'src/runner/lifecycle.ts', 'changed by somebody else\n');
  await commit(clone, 'a merge Friday did not make');
  await git(['push', '-q', 'origin', 'main'], clone);
  // The remote is gone from under the sync - the same shape as a push a server
  // refuses: nothing to do but record it and leave the map stale.
  await git(['remote', 'set-url', 'origin', path.join(path.dirname(clone), 'no-such-remote.git')], clone);
  agentWrites({ 'docs/map/runner.md': areaBody('src/runner/', 'pending', 'The runner, caught up') });

  const result = await sync.syncBase(repoRow(), { token: null, author: null });

  assert.equal(result.pushed, false);
  assert.ok(result.error, 'the refusal is reported');
  assert.deepEqual(result.refreshed, ['docs/map/README.md', 'docs/map/runner.md']);
  assert.equal(mapRow()?.pushed, 0);
  assert.ok(mapRow()?.error);
  assert.equal((await git(['branch', '--list', 'friday/code-map-sync-*'], clone)).stdout.trim(), '');
});

// ---------- landLocally: an untracked file must not block the fast-forward ----------

// A repository with no remote at all, so syncBase lands its commit straight
// in the clone via landLocally() rather than through a push - the direct way
// to exercise that function without also faking a push.
async function makeNoRemoteRepo(): Promise<{ clone: string; repoId: number }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codemap-noremote-'));
  made.push(root);
  const local = path.join(root, 'clone');
  fs.mkdirSync(local, { recursive: true });
  await git(['init', '-q', '-b', 'main'], local);
  for (const [k, v] of [
    ['user.email', 't@t'],
    ['user.name', 't'],
    ['commit.gpgsign', 'false'],
    ['core.autocrlf', 'false'],
  ])
    await git(['config', k, v], local);

  write(local, 'src/runner/lifecycle.ts', 'the runner\n');
  write(local, 'docs/map/README.md', indexBody('pending'));
  write(local, 'docs/map/runner.md', areaBody('src/runner/', 'pending', 'The runner'));
  const first = await commit(local, 'the code and its map');
  write(local, 'docs/map/README.md', indexBody(first));
  write(local, 'docs/map/runner.md', areaBody('src/runner/', first, 'The runner'));
  await commit(local, 'stamp the map');

  const pid = makeProject({ dir: `noremote-${Date.now()}` }).id;
  const rid = makeRepo(pid, { name: 'app', path: local, hasRemote: false, defaultBranch: 'main' }).id;
  extraProjects.push(pid);
  return { clone: local, repoId: rid };
}

test('syncBase (no remote) still fast-forwards the clone past an untracked file sitting in it', async () => {
  const { clone: local, repoId } = await makeNoRemoteRepo();
  write(local, 'src/runner/lifecycle.ts', 'changed on the base branch\n');
  await commit(local, 'a change nobody mapped yet');
  write(local, 'scratch.tmp', 'an untracked file nobody committed\n');
  agentWrites({ 'docs/map/runner.md': areaBody('src/runner/', 'pending', 'The runner, caught up') });

  const result = await sync.syncBase(one<RepoRow>('SELECT * FROM repos WHERE id = ?', repoId)!, {
    token: null,
    author: null,
  });

  assert.equal(result.error, null, 'an untracked file must not block the fast-forward');
  assert.equal(
    read(local, 'scratch.tmp'),
    'an untracked file nobody committed\n',
    'the untracked file is left exactly as it was',
  );
  assert.equal(
    (await git(['log', '-1', '--format=%s', 'main'], local)).stdout.trim(),
    'Refresh the code map',
    'the clone itself landed the docs-only commit',
  );
});

test('syncBase (no remote) still refuses the fast-forward when a tracked file is modified', async () => {
  const { clone: local, repoId } = await makeNoRemoteRepo();
  write(local, 'src/runner/lifecycle.ts', 'changed on the base branch\n');
  await commit(local, 'a change nobody mapped yet');
  write(local, 'src/runner/lifecycle.ts', 'a local edit nobody committed\n');
  agentWrites({ 'docs/map/runner.md': areaBody('src/runner/', 'pending', 'The runner, caught up') });

  const result = await sync.syncBase(one<RepoRow>('SELECT * FROM repos WHERE id = ?', repoId)!, {
    token: null,
    author: null,
  });

  assert.ok(result.error, 'a modified tracked file still blocks the fast-forward');
  assert.notEqual(
    (await git(['log', '-1', '--format=%s', 'main'], local)).stdout.trim(),
    'Refresh the code map',
    'the clone was left exactly where it was',
  );
});

test('syncBase does nothing when only a test file changed since the map was stamped (round two, step 5)', async () => {
  await makeRepoOnDisk();
  write(clone, 'src/runner/lifecycle.test.ts', 'a test-only change on the base branch\n');
  await commit(clone, 'a test-only merge Friday did not make');
  await git(['push', '-q', 'origin', 'main'], clone);
  agentWrites({});

  const result = await sync.syncBase(repoRow(), { token: null, author: null });

  assert.equal(runClaude.mock.calls.length, 0);
  assert.deepEqual(
    { refreshed: result.refreshed, pushed: result.pushed, error: result.error },
    { refreshed: [], pushed: false, error: null },
  );
});

test('syncBase does nothing on a repository whose map is current', async () => {
  await makeRepoOnDisk();
  agentWrites({});

  const result = await sync.syncBase(repoRow(), { token: null, author: null });

  assert.equal(runClaude.mock.calls.length, 0);
  assert.deepEqual(
    { refreshed: result.refreshed, pushed: result.pushed, error: result.error },
    {
      refreshed: [],
      pushed: false,
      error: null,
    },
  );
});

test('a repository with no map is bootstrapped only when the caller allows it', async () => {
  await makeRepoOnDisk({ map: false });
  agentWrites({
    'docs/map/README.md': indexBody('pending'),
    'docs/map/runner.md': areaBody('src/runner/', 'pending', 'The runner'),
  });

  const refused = await sync.syncBase(repoRow(), { token: null, author: null, allowBootstrap: false });
  assert.deepEqual(refused.refreshed, []);
  assert.equal(runClaude.mock.calls.length, 0);
  assert.equal(mapRow(), null, 'a repository that never asked for a map gets no row either');

  const allowed = await sync.syncBase(repoRow(), { token: null, author: null, allowBootstrap: true });
  assert.deepEqual(allowed.refreshed, ['docs/map/README.md', 'docs/map/runner.md']);
  assert.equal(allowed.pushed, true);
  const pushed = (await git(['show', 'main:docs/map/README.md'], bare)).stdout;
  assert.deepEqual(parseHeader(pushed), { index: true, covers: [], synced: firstSha });
});

// ---------- afterMerge and status ----------

test('afterMerge catches up the base branch of every repository the task opened a pull request against', async () => {
  await makeRepoOnDisk();
  write(clone, 'src/runner/lifecycle.ts', 'changed by the merged pull request\n');
  await commit(clone, 'the merged work');
  await git(['push', '-q', 'origin', 'main'], clone);
  agentWrites({ 'docs/map/runner.md': areaBody('src/runner/', 'pending', 'The runner, caught up') });

  const taskId = makeTask(projectId).id;
  makeRun(taskId, projectId, repoId, { prUrl: 'https://github.com/x/y/pull/1' });
  sync.afterMerge(taskId);

  await vi.waitFor(() => assert.equal(mapRow()?.pushed, 1), { timeout: 30_000 });
  assert.equal((await git(['log', '--format=%s', '-1', 'main'], bare)).stdout.trim(), 'Refresh the code map');
});

test('status reads present, areas and stale live from the repository', async () => {
  await makeRepoOnDisk();
  const current = await status.status(projectId);
  assert.deepEqual(
    current.repos.map(r => [r.name, r.present, r.areas, r.stale]),
    [['app', true, 2, 0]],
  );

  write(clone, 'src/runner/lifecycle.ts', 'changed since the map was stamped\n');
  await commit(clone, 'work nobody mapped yet');
  const stale = await status.status(projectId);
  assert.deepEqual(
    stale.repos.map(r => [r.present, r.areas, r.stale]),
    [[true, 2, 2]],
    'the runner area and the index',
  );

  fs.rmSync(path.join(clone, 'docs/map'), { recursive: true, force: true });
  const gone = await status.status(projectId);
  assert.deepEqual(
    gone.repos.map(r => [r.present, r.areas, r.stale]),
    [[false, 0, 0]],
  );
});

test('status never turns a clone’s own untracked or uncommitted work into staleness (round two, step 1)', async () => {
  await makeRepoOnDisk();
  write(clone, 'src/runner/scratch.ts', 'a file nobody has committed yet\n');

  const untracked = await status.status(projectId);
  assert.deepEqual(
    untracked.repos.map(r => r.stale),
    [0],
    'an untracked file under a covered folder leaves status current',
  );

  await commit(clone, 'commit the scratch file');
  const committed = await status.status(projectId);
  assert.deepEqual(
    committed.repos.map(r => r.stale),
    [2],
    'once committed, the same file makes the runner area and the index stale',
  );
});

// Round three: status() used to run staleness() over the raw change list, so
// an area whose only committed change was a test file read as stale forever -
// refreshForRun and syncBase both drop test-only and docs-only changes before
// judging staleness, so no refresh would ever agree there was anything stale
// and clear it. status() now applies the same dropTestsAndDocs() filter.
test('status leaves the map current when the only committed change is a test file (round three)', async () => {
  await makeRepoOnDisk();
  write(clone, 'src/runner/lifecycle.test.ts', 'a test of the runner, not the runner itself\n');
  await commit(clone, 'add a test for the runner');

  const result = await status.status(projectId);
  assert.deepEqual(
    result.repos.map(r => [r.present, r.areas, r.stale]),
    [[true, 2, 0]],
    'a test-only change never makes the map read stale',
  );
});

test('status counts tracked source files no area covers', async () => {
  await makeRepoOnDisk();
  write(clone, 'src/loose.ts', 'nobody covers this\n');
  write(clone, 'src/loose.test.ts', 'nor does its test count against it\n');
  await commit(clone, 'add a file no area claims');

  const result = await status.status(projectId);
  assert.deepEqual(
    result.repos.map(r => r.uncovered),
    [1],
  );
});
