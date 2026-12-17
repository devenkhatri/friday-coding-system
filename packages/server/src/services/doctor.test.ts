import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';

// runDoctor shells out to git, node, the Claude CLI, gh, the e2e flow helper and
// adb, and reads MCP config from disk. Mocking node:child_process here keeps the
// cache tests fast, deterministic, and independent of what happens to be
// installed on the machine running them - the point of these tests is the
// caching in doctor.ts, not the checks themselves.
interface FakeSpawnResult {
  status: number | null;
  error?: Error;
  stdout: string;
  stderr: string;
}
const spawnSyncMock = vi.fn((_cmd: string, _args?: string[], _opts?: unknown): FakeSpawnResult => ({
  status: 0,
  stdout: 'ok',
  stderr: '',
}));
const execFileMock = vi.fn((...args: unknown[]) => {
  const cb = args[args.length - 1];
  if (typeof cb === 'function') (cb as (err: null, stdout: string, stderr: string) => void)(null, '', '');
});
vi.mock('node:child_process', () => ({ spawnSync: spawnSyncMock, execFile: execFileMock }));

beforeEach(() => {
  spawnSyncMock.mockClear();
  execFileMock.mockClear();
  vi.resetModules();
});

afterEach(() => {
  vi.useRealTimers();
});

test('getCachedDoctor computes once and returns the same report until refreshDoctor runs', async () => {
  const { getCachedDoctor, refreshDoctor } = await import('./doctor.js');

  const first = getCachedDoctor();
  assert.ok(spawnSyncMock.mock.calls.length > 0, 'the first read computes the checks');
  assert.ok(first.checked_at, 'the report carries when it was checked');
  const callsAfterFirst = spawnSyncMock.mock.calls.length;

  const second = getCachedDoctor();
  assert.equal(second, first, 'a second read is served from the cache, not recomputed');
  assert.equal(spawnSyncMock.mock.calls.length, callsAfterFirst, 'no new checks ran');

  const refreshed = refreshDoctor();
  assert.notEqual(refreshed, first, 'refreshDoctor replaces the cached report');
  assert.ok(spawnSyncMock.mock.calls.length > callsAfterFirst, 'refreshDoctor actually re-ran the checks');

  assert.equal(getCachedDoctor(), refreshed, 'the cache now serves the refreshed report');
});

test('startDoctorTimer refreshes on a timer and stopDoctorTimer stops it', async () => {
  vi.useFakeTimers();
  const { getCachedDoctor, startDoctorTimer, stopDoctorTimer } = await import('./doctor.js');

  getCachedDoctor();
  const callsAfterFirst = spawnSyncMock.mock.calls.length;

  startDoctorTimer();
  assert.equal(spawnSyncMock.mock.calls.length, callsAfterFirst, 'starting the timer alone does not refresh');

  await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
  assert.ok(spawnSyncMock.mock.calls.length > callsAfterFirst, 'the 10 minute tick refreshed the cache');
  const callsAfterOneTick = spawnSyncMock.mock.calls.length;

  stopDoctorTimer();
  await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
  assert.equal(spawnSyncMock.mock.calls.length, callsAfterOneTick, 'stopDoctorTimer stops further refreshes');
});

// ---------- plain-language copy, and the auth-aware Claude row ----------
//
// The doctor is written for someone who does not know what a CLI is, and the
// Claude row now distinguishes "not installed" from "installed but signed
// out" by reading `claude auth status` instead of just checking the binary
// runs - the whole point of this rewrite (docs/health-setup-plan.md).

test('the claude check tells apart not installed, installed-but-signed-out, and signed in', async () => {
  const { runDoctor } = await import('./doctor.js');

  // Not installed: the binary itself cannot run.
  spawnSyncMock.mockImplementation((_cmd: string, args: string[] = []) => {
    if (args[0] === 'auth') return { status: null, error: new Error('ENOENT'), stdout: '', stderr: '' };
    return { status: 0, stdout: 'ok', stderr: '' };
  });
  let claude = runDoctor().checks.find(c => c.id === 'claude')!;
  assert.equal(claude.ok, false);
  assert.equal(claude.detail, 'Not installed');
  assert.equal(claude.hint, 'Claude Code is the program that runs the agents. Press Install to add it.');
  assert.equal(claude.fix, 'install-claude');
  // Nothing to update when it is not even installed.
  assert.equal(claude.update, undefined);

  // Installed, but nobody has signed in: the JSON says loggedIn: false.
  spawnSyncMock.mockImplementation((_cmd: string, args: string[] = []) => {
    if (args[0] === 'auth') return { status: 0, stdout: JSON.stringify({ loggedIn: false }), stderr: '' };
    if (args[0] === '--version') return { status: 0, stdout: '2.1.241 (Claude Code)', stderr: '' };
    return { status: 0, stdout: 'ok', stderr: '' };
  });
  claude = runDoctor().checks.find(c => c.id === 'claude')!;
  assert.equal(claude.ok, false);
  assert.equal(claude.detail, 'Installed, not signed in (2.1.241 (Claude Code))');
  assert.equal(claude.hint, 'Agents run on this Claude account. Press Sign in to connect it.');
  assert.equal(claude.fix, 'sign-in-claude');
  // The version shows, and Update is offered, whether or not anyone is signed in.
  assert.equal(claude.update, 'update-claude');

  // Signed in: the JSON carries loggedIn: true and an email. The version still
  // shows here too - it used to only appear in the signed-out branches.
  spawnSyncMock.mockImplementation((_cmd: string, args: string[] = []) => {
    if (args[0] === 'auth')
      return {
        status: 0,
        stdout: JSON.stringify({
          loggedIn: true,
          authMethod: 'claude.ai',
          apiProvider: 'firstParty',
          email: 'ada@example.com',
        }),
        stderr: '',
      };
    if (args[0] === '--version') return { status: 0, stdout: '2.1.241 (Claude Code)', stderr: '' };
    return { status: 0, stdout: 'ok', stderr: '' };
  });
  claude = runDoctor().checks.find(c => c.id === 'claude')!;
  assert.equal(claude.ok, true);
  assert.equal(claude.detail, 'Signed in as ada@example.com (2.1.241 (Claude Code))');
  assert.equal(claude.hint, 'Agents run on this account. Sign in again to switch to another one.');
  assert.equal(claude.fix, 'sign-in-claude');
  assert.equal(claude.update, 'update-claude');
});

test('the gh check moves its fix from install to sign-in once the CLI is present', async () => {
  const { runDoctor } = await import('./doctor.js');

  // Not installed.
  spawnSyncMock.mockImplementation((cmd: string, args: string[] = []) => {
    if (cmd === 'gh' && args[0] === '--version') return { status: 1, stdout: '', stderr: '' };
    return { status: 0, stdout: 'ok', stderr: '' };
  });
  let gh = runDoctor().checks.find(c => c.id === 'gh')!;
  assert.equal(gh.ok, false);
  assert.equal(gh.detail, 'Not installed');
  assert.equal(gh.fix, 'install-gh');

  // Installed, not signed in.
  spawnSyncMock.mockImplementation((cmd: string, args: string[] = []) => {
    if (cmd === 'gh' && args[0] === '--version') return { status: 0, stdout: 'gh version 2.40.0', stderr: '' };
    if (cmd === 'gh' && args[0] === 'auth') return { status: 1, stdout: '', stderr: 'not logged in' };
    return { status: 0, stdout: 'ok', stderr: '' };
  });
  gh = runDoctor().checks.find(c => c.id === 'gh')!;
  assert.equal(gh.ok, false);
  assert.equal(gh.detail, 'Installed, not signed in');
  assert.equal(gh.fix, 'sign-in-github');

  // Signed in.
  spawnSyncMock.mockImplementation((cmd: string, args: string[] = []) => {
    if (cmd === 'gh' && args[0] === '--version') return { status: 0, stdout: 'gh version 2.40.0', stderr: '' };
    if (cmd === 'gh' && args[0] === 'auth')
      return {
        status: 0,
        stdout: '',
        stderr: 'Logged in to github.com account octocat (keyring)\n- Active account: true',
      };
    return { status: 0, stdout: 'ok', stderr: '' };
  });
  gh = runDoctor().checks.find(c => c.id === 'gh')!;
  assert.equal(gh.ok, true);
  assert.equal(gh.detail, 'Signed in as octocat');
  assert.equal(gh.fix, 'sign-in-github');
});

test('the browser check reports Not installed with an install fix, or Installed with none', async () => {
  const { runDoctor } = await import('./doctor.js');

  spawnSyncMock.mockImplementation((_cmd: string, args: string[] = []) => {
    if (args[args.length - 1] === 'doctor')
      return {
        status: 1,
        stdout: '',
        stderr: 'missing  chromium is not installed. Run: npx playwright install chromium',
      };
    return { status: 0, stdout: 'ok', stderr: '' };
  });
  let browser = runDoctor().checks.find(c => c.id === 'browser')!;
  assert.equal(browser.ok, false);
  assert.equal(browser.detail, 'Not installed');
  assert.equal(browser.fix, 'install-browser');

  spawnSyncMock.mockImplementation((_cmd: string, args: string[] = []) => {
    if (args[args.length - 1] === 'doctor')
      return { status: 0, stdout: 'ok  chromium at /path/to/chromium', stderr: '' };
    return { status: 0, stdout: 'ok', stderr: '' };
  });
  browser = runDoctor().checks.find(c => c.id === 'browser')!;
  assert.equal(browser.ok, true);
  assert.equal(browser.detail, 'Installed');
  assert.equal(browser.fix, undefined);
});
