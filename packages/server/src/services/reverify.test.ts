import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { insert, one, many, run as dbRun } from '../db.js';
import { ROOT } from '../env.js';
import { nowIso, HttpError } from '../util.js';
import { bus } from '../sse.js';

// Re-verify records the branch's own flows again without an agent: the product
// is started from the recipe, friday-e2e runs the flows this branch committed,
// and each one lands as a new evidence set beside the old ones.
//
// Which flows count is decided by git against the run's base branch, so every
// worktree here is a real git repository with the branch shape a task has.

vi.mock('./claude.js', () => ({
  runClaude: vi.fn(),
  killTree: vi.fn(),
  pidAlive: () => false,
  resolveClaudeBin: () => 'claude',
  claudeVersion: () => '1',
}));
vi.mock('./gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async () => 'main',
  ensureWorktree: async () => 'existing',
  branchExists: async () => true,
  workingDiffVsBase: async () => ({ diff: '', untracked: [] }),
}));
const stop = vi.fn(async () => {});
const start = vi.fn();
vi.mock('./appUnderTest.js', async () => {
  const actual = await vi.importActual<typeof import('./appUnderTest.js')>('./appUnderTest.js');
  return { ...actual, start: (...args: unknown[]) => start(...args) };
});

const reverify = await import('./reverify.js');
const evidence = await import('./evidence.js');
const claude = await import('./claude.js');
const runClaude = claude.runClaude as unknown as import('vitest').Mock;

// Several tests here spawn real git processes and a child e2e process, and on
// a busy machine (the full suite runs files in parallel) that has taken over
// vitest's 5 s default, so the timeout below is about process start-up, not
// about the code under test - see gitops.test.ts for the same reasoning.
vi.setConfig({ testTimeout: 30_000 });

const RECIPE = {
  kind: 'web',
  start: 'npm start',
  build: null,
  ready: '/',
  env: {},
  login: { user: 'u', password: 'p' },
  timeoutSec: 30,
};
const made: string[] = [];

const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });

function initRepo(dir: string): void {
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'user.email', 'test@example.com']);
  git(dir, ['config', 'user.name', 'Test']);
  git(dir, ['config', 'core.autocrlf', 'false']);
}

function commitSpecs(dir: string, names: string[], message: string): void {
  fs.mkdirSync(path.join(dir, 'e2e', 'friday'), { recursive: true });
  for (const n of names)
    fs.writeFileSync(path.join(dir, 'e2e', 'friday', `${n}.spec.mjs`), 'export default async () => {};\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '--allow-empty', '-m', message]);
}

let projectId = 0;
let taskId = 0;
let runId = 0;
let worktree = '';

// A stand-in for friday-e2e: writes a flow's evidence directory the way the
// real helper does and prints the same last line.
function fakeE2E(status: 'passed' | 'failed'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-fake-e2e-'));
  made.push(dir);
  const bin = path.join(dir, 'run.mjs');
  fs.writeFileSync(
    bin,
    `
    import fs from 'node:fs'; import path from 'node:path';
    const out = path.join(process.cwd(), 'e2e-evidence', 'menu-opens');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, '01.png'), 'png');
    fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ flow: 'Menu opens', target: { kind: 'web', url: process.env.FRIDAY_APP_URL },
      steps: [{ name: 'Open', screenshot: '01.png', at: 0 }, { name: 'Sign out is there', at: 1, status: '${status}', error: ${status === 'failed' ? '"not found"' : 'null'} }] }));
    console.log('seen url ' + process.env.FRIDAY_APP_URL + ' user ' + process.env.FRIDAY_APP_USER);
    console.log('[{"dir":"e2e-evidence/menu-opens","manifest":"manifest.json"}]');
    process.exit(${status === 'failed' ? 1 : 0});
  `,
  );
  return bin;
}

beforeEach(() => {
  start.mockReset();
  runClaude.mockReset();
  stop.mockClear();
  start.mockImplementation(async () => ({
    kind: 'web',
    url: 'http://127.0.0.1:4777',
    port: 4777,
    scratch: '/tmp/s',
    pid: 1,
    env: { FRIDAY_APP_KIND: 'web', FRIDAY_APP_URL: 'http://127.0.0.1:4777' },
    output: () => '',
    stop,
  }));
  for (const t of [
    'comments',
    'task_activity',
    'evidence_sets',
    'attachments',
    'followups',
    'runs',
    'tasks',
    'repos',
    'projects',
  ])
    dbRun(`DELETE FROM ${t}`);
  projectId = insert('projects', {
    name: `p-${Math.random().toString(36).slice(2)}`,
    dir: 'x',
    created_at: nowIso(),
    verification: JSON.stringify(RECIPE),
  });
  const repoId = insert('repos', {
    project_id: projectId,
    name: 'r',
    path: '/tmp/r',
    default_branch: 'main',
    has_remote: 0,
    created_at: nowIso(),
  });
  taskId = insert('tasks', {
    project_id: projectId,
    title: 'T',
    description: '',
    status: 'done',
    priority: 'P2',
    position: 0,
    created_at: nowIso(),
  });
  worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-rv-'));
  made.push(worktree);
  initRepo(worktree);
  commitSpecs(worktree, [], 'main, before this task');
  git(worktree, ['checkout', '-q', '-b', 'friday/t']);
  commitSpecs(worktree, ['menu'], 'the flow this task recorded');
  runId = insert('runs', {
    task_id: taskId,
    project_id: projectId,
    repo_id: repoId,
    workflow_id: null,
    workflow_name: 'Feature',
    workflow_def: '{}',
    status: 'done',
    stage_index: 0,
    stages: '[]',
    branch: 'friday/t',
    worktree,
    base_branch: 'main',
    pr_url: null,
    cost_usd: 0,
    error: null,
    started_by: null,
    started_at: nowIso(),
    finished_at: nowIso(),
  });
});

afterEach(() => {
  delete process.env.FRIDAY_E2E_BIN;
  for (const d of made.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const untilDone = () =>
  vi.waitFor(() => assert.equal(reverify.status(taskId).running, false, 'the re-verify has finished'), {
    timeout: 20_000,
  });

test('re-verify starts the product, runs the flows against it, records a set beside the old ones, and says so on the ticket', async () => {
  process.env.FRIDAY_E2E_BIN = fakeE2E('passed');
  const r = await reverify.request(taskId, 1);
  assert.equal(r.running, true);
  assert.equal(reverify.status(taskId).running, true);
  await untilDone();

  const sets = evidence.listSets(taskId);
  const comment = one<any>('SELECT body FROM comments WHERE task_id = ? ORDER BY id DESC', taskId);
  assert.deepEqual(
    {
      startedWith: [start.mock.calls[0][0], start.mock.calls[0][1].worktree],
      set: [sets[0].stage_id, sets[0].run_id, sets[0].round, sets[0].status, sets[0].steps.length],
      stopped: stop.mock.calls.length,
      comment: comment.body,
      activity: many<any>('SELECT type FROM task_activity WHERE task_id = ? ORDER BY id', taskId).map(a => a.type),
    },
    {
      startedWith: [RECIPE, worktree],
      set: ['reverify', runId, null, 'passed', 2],
      stopped: 1,
      comment: 'Re-verified against the current build: "Menu opens" passed. See the review on the task.',
      activity: ['reverify_started', 'reverified'],
    },
  );
}, 30_000);

test('a flow that fails on the current build names the failing step on the ticket', async () => {
  process.env.FRIDAY_E2E_BIN = fakeE2E('failed');
  await reverify.request(taskId, 1);
  await untilDone();
  assert.equal(evidence.listSets(taskId)[0].status, 'failed');
  assert.match(
    one<any>('SELECT body FROM comments WHERE task_id = ? ORDER BY id DESC', taskId).body,
    /"Menu opens" failed at "Sign out is there"/,
  );
}, 30_000);

test('re-verify refuses when there is nothing to run, and when the product will not start it says why on the ticket', async () => {
  fs.rmSync(path.join(worktree, 'e2e'), { recursive: true, force: true });
  await assert.rejects(
    reverify.request(taskId, 1),
    (e: any) => e instanceof HttpError && /no flows are recorded/.test(e.message),
  );

  fs.mkdirSync(path.join(worktree, 'e2e', 'friday'), { recursive: true });
  fs.writeFileSync(path.join(worktree, 'e2e', 'friday', 'menu.spec.mjs'), '');
  const { AppStartError } = await import('./appUnderTest.js');
  start.mockImplementation(async () => {
    throw new AppStartError('the build command failed (exit 2): npm run build', 'TS2322 somewhere');
  });
  await reverify.request(taskId, 1);
  await untilDone();
  assert.match(
    one<any>('SELECT body FROM comments WHERE task_id = ? ORDER BY id DESC', taskId).body,
    /Re-verify could not complete: the build command failed/,
  );
  assert.equal(
    many<any>(`SELECT title FROM attachments WHERE owner_id = ? AND kind = 'evidence'`, taskId)[0]?.title,
    'Re-verify: product start output',
  );
}, 30_000);

// A project no run has worked out yet is no longer refused: Re-verify runs
// discovery first (outside a run, taking the app slot for the test start), and
// reports it through the ticket's comments like the rest of the recording.
const agentSays = (text: string) =>
  runClaude.mockReturnValue({
    promise: Promise.resolve({ ok: true, resultText: text, sessionId: 's' }),
    cancel: () => {},
  });
const savedRecipe = () =>
  one<{ verification: string | null }>('SELECT verification FROM projects WHERE id = ?', projectId)!.verification;

test('a project with no recipe is worked out by discovery, then re-verified', async () => {
  process.env.FRIDAY_E2E_BIN = fakeE2E('passed');
  dbRun('UPDATE projects SET verification = NULL WHERE id = ?', projectId);
  agentSays('FRIDAY_VERIFICATION {"kind":"web","start":"npm start","ready":"/","why":"the scripts say so"}');

  await reverify.request(taskId, 1);
  await untilDone();

  assert.equal(runClaude.mock.calls.length, 1);
  // One test start by discovery, one by the recording itself.
  assert.equal(start.mock.calls.length, 2);
  assert.equal(JSON.parse(savedRecipe()!).start, 'npm start');
  assert.equal(evidence.listSets(taskId).length, 1);
  const bodies = many<any>('SELECT body FROM comments WHERE task_id = ? ORDER BY id', taskId).map(c => c.body);
  assert.ok(bodies.includes('Working out how to start this product'));
  assert.match(bodies.at(-1), /^Re-verified against the current build/);
}, 30_000);

test('a discovery that stays stuck leaves a comment that says what failed and that the next run will ask', async () => {
  dbRun('UPDATE projects SET verification = NULL WHERE id = ?', projectId);
  agentSays('I could not tell.');

  await reverify.request(taskId, 1);
  await untilDone();

  assert.equal(start.mock.calls.length, 0);
  assert.equal(savedRecipe(), null);
  assert.equal(evidence.listSets(taskId).length, 0);
  assert.match(
    one<any>('SELECT body FROM comments WHERE task_id = ? ORDER BY id DESC', taskId).body,
    /Re-verify could not work out how to start this product: .*The next run of a verify stage will ask./,
  );
}, 30_000);

test('a follow-up that asked for it re-verifies once the runner says it applied', async () => {
  process.env.FRIDAY_E2E_BIN = fakeE2E('passed');
  reverify.listen();
  bus.emit('followup_applied', { task_id: taskId, run_id: runId, user_id: 1, reverify: true });
  // The whole re-verify can finish between two polls on a fast machine, so
  // wait for what it leaves behind rather than for the moment it is running.
  await vi.waitFor(() => assert.equal(evidence.listSets(taskId).length, 1, 'the re-verify recorded a set'), {
    timeout: 20_000,
  });
  await untilDone();
  assert.deepEqual(
    many<any>('SELECT type FROM task_activity WHERE task_id = ? ORDER BY id', taskId).map(a => a.type),
    ['reverify_started', 'reverified'],
  );

  bus.emit('followup_applied', { task_id: taskId, run_id: runId, user_id: 1, reverify: false });
  await new Promise(r => setTimeout(r, 300));
  await untilDone();
  assert.equal(evidence.listSets(taskId).length, 1, 'a follow-up that did not ask for it does not re-verify');
}, 30_000);

// ---------- task #135: only this task's own flows ----------
//
// A repository accumulates a flow per task under e2e/friday/. Re-verify (and
// "Generate evidence", which goes through it) must record only the flow(s) this
// task's branch added or changed, the same selection the Verify stage's own
// `friday-e2e run --changed` makes - not the whole suite every past task left
// behind. These stand in only the browser: the worktree is a real git
// repository with the branch shape a task has, and the stand-in friday-e2e
// selects specs with the real selector (packages/e2e/src/changed.mjs) from the
// exact argv and environment re-verify hands it, so which flows land as sets
// is decided the way the real binary decides it.

// A repository whose base branch already carries `baseSpecs` from earlier
// tasks, and whose task branch adds `branchSpecs`. Returns its path; the
// task's run row is pointed at it.
function taskBranchRepo(opts: { base: string; baseSpecs: string[]; branchSpecs: string[]; via?: string[] }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-rv-repo-'));
  made.push(dir);
  initRepo(dir);
  commitSpecs(dir, opts.via ?? [], 'flows on main from earlier tasks');
  if (opts.base !== 'main') git(dir, ['checkout', '-q', '-b', opts.base]);
  commitSpecs(dir, opts.baseSpecs, `flows on ${opts.base} from earlier tasks`);
  git(dir, ['checkout', '-q', '-b', 'friday/t']);
  commitSpecs(dir, opts.branchSpecs, 'the flow this task adds');
  dbRun('UPDATE runs SET worktree = ?, base_branch = ? WHERE id = ?', dir, opts.base, runId);
  return dir;
}

// friday-e2e with the browser taken out: the real spec selection from the real
// argv and environment, then one evidence directory per selected spec, named
// after it, and the same last line the real binary prints.
function selectingFakeE2E(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-fake-e2e-'));
  made.push(dir);
  const bin = path.join(dir, 'run.mjs');
  const changed = pathToFileURL(path.join(ROOT, 'packages', 'e2e', 'src', 'changed.mjs')).href;
  fs.writeFileSync(
    bin,
    `
    import fs from 'node:fs'; import path from 'node:path';
    import { selectSpecs } from ${JSON.stringify(changed)};
    const { specs } = selectSpecs(process.argv.slice(3), { cwd: process.cwd(), specDir: path.join('e2e', 'friday') });
    const items = [];
    for (const spec of specs) {
      const name = path.basename(spec).replace(/\\.spec\\.mjs$/, '');
      const out = path.join(process.cwd(), 'e2e-evidence', name);
      fs.mkdirSync(out, { recursive: true });
      fs.writeFileSync(path.join(out, '01.png'), 'png');
      fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify({ flow: name, target: { kind: 'web', url: process.env.FRIDAY_APP_URL },
        steps: [{ name: 'Open', screenshot: '01.png', at: 0, status: 'passed' }] }));
      items.push({ dir: 'e2e-evidence/' + name, manifest: 'manifest.json' });
    }
    console.log('selected from argv ' + JSON.stringify(process.argv.slice(2)) + ' with FRIDAY_BASE_BRANCH=' + (process.env.FRIDAY_BASE_BRANCH ?? '(unset)') + ': ' + specs.join(', '));
    console.log(JSON.stringify(items));
    process.exit(items.length ? 0 : 2);
  `,
  );
  return bin;
}

const recordedFlows = () =>
  evidence
    .listSets(taskId)
    .map(s => s.flow)
    .sort();

test('re-verify records only the flow this branch added, not every flow earlier tasks left in the repository', async () => {
  process.env.FRIDAY_E2E_BIN = selectingFakeE2E();
  taskBranchRepo({
    base: 'main',
    baseSpecs: ['profile-dropdown', 'memory-preview-raw-toggle'],
    branchSpecs: ['start-another'],
  });

  await reverify.request(taskId, 1);
  await untilDone();

  assert.deepEqual(
    recordedFlows(),
    ['start-another'],
    `the sets on the task are this task's evidence, so only its own flow belongs there; the ticket said: ${
      one<{ body: string }>('SELECT body FROM comments WHERE task_id = ? ORDER BY id DESC', taskId)?.body
    }`,
  );
});

test('re-verify scopes "changed" to the run\'s own base branch, as the Verify stage does, not to main', async () => {
  process.env.FRIDAY_E2E_BIN = selectingFakeE2E();
  // The real product start hands the stage FRIDAY_BASE_BRANCH when it is given
  // a base branch (appUnderTest.test.ts); this stand-in does the same, so what
  // re-verify passes (or does not pass) is what friday-e2e sees.
  start.mockImplementation(async (_settings: unknown, opts: { baseBranch?: string }) => ({
    kind: 'web',
    url: 'http://127.0.0.1:4777',
    port: 4777,
    scratch: '/tmp/s',
    pid: 1,
    env: {
      FRIDAY_APP_KIND: 'web',
      FRIDAY_APP_URL: 'http://127.0.0.1:4777',
      ...(opts.baseBranch ? { FRIDAY_BASE_BRANCH: opts.baseBranch } : {}),
    },
    output: () => '',
    stop,
  }));
  // main has one flow; develop (this task's base) added another; the task adds its own.
  taskBranchRepo({
    base: 'develop',
    via: ['profile-dropdown'],
    baseSpecs: ['memory-preview-raw-toggle'],
    branchSpecs: ['start-another'],
  });

  await reverify.request(taskId, 1);
  await untilDone();

  assert.deepEqual(recordedFlows(), ['start-another'], "a flow that develop already had is not this task's change");
});

// What services/generateEvidence.ts reads to choose between this agent-free
// path and an agent that writes the branch's first flow: a repository full of
// other tasks' flows must not make that look like a branch with flows to
// re-record, or "Generate evidence" re-runs someone else's work instead.
test('a branch that added no flow of its own has nothing to re-verify, however many flows the repository already holds', async () => {
  taskBranchRepo({ base: 'main', baseSpecs: ['profile-dropdown', 'memory-preview-raw-toggle'], branchSpecs: [] });
  const last = one<{ worktree: string; base_branch: string }>(
    'SELECT worktree, base_branch FROM runs WHERE id = ?',
    runId,
  )!;

  assert.equal(reverify.hasFlows(last.worktree, last.base_branch), false);
  await assert.rejects(
    reverify.request(taskId, 1),
    (e: any) => e instanceof HttpError && /no flows are recorded on this branch yet/.test(e.message),
  );
});
