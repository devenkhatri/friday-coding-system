import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';

// resolveClaudeBin and claudeAuthStatus shell out to `claude` (and, on
// Windows, `where.exe`) and check a fixed path on disk for the native
// installer's binary. Mocking node:child_process and node:fs here keeps these
// deterministic and independent of whether Claude Code happens to be
// installed on the machine running them - claude.test.ts covers runClaude
// itself against a real spawned process, so this file is only the two
// standalone lookups.
const spawnSyncMock = vi.fn();
vi.mock('node:child_process', () => ({ spawnSync: spawnSyncMock, spawn: vi.fn() }));

const existsSyncMock = vi.fn((_p: string) => false);
vi.mock('node:fs', () => ({ default: { existsSync: existsSyncMock } }));

beforeEach(() => {
  spawnSyncMock.mockReset();
  existsSyncMock.mockReset();
  existsSyncMock.mockReturnValue(false);
  vi.resetModules();
  delete process.env.FRIDAY_CLAUDE_BIN;
});

const installerPath = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');

test('resolveClaudeBin falls back to the native installer path in ~/.local/bin when the PATH lookup finds nothing', async () => {
  spawnSyncMock.mockReturnValue({ status: 1, stdout: '', stderr: '' });
  existsSyncMock.mockImplementation((p: string) => p === installerPath);

  const { resolveClaudeBin } = await import('./claude.js');
  assert.equal(resolveClaudeBin(), installerPath);
});

test('resolveClaudeBin falls back to the bare command when neither the PATH nor the installer path find it', async () => {
  spawnSyncMock.mockReturnValue({ status: 1, stdout: '', stderr: '' });
  existsSyncMock.mockReturnValue(false);

  const { resolveClaudeBin } = await import('./claude.js');
  assert.equal(resolveClaudeBin(), 'claude');
});

test('claudeAuthStatus reports not installed when the binary cannot run at all', async () => {
  spawnSyncMock.mockImplementation((_cmd: string, args: string[] = []) => {
    if (args[0] === 'auth') return { status: null, error: new Error('ENOENT'), stdout: '', stderr: '' };
    return { status: 1, stdout: '', stderr: '' };
  });

  const { claudeAuthStatus } = await import('./claude.js');
  assert.deepEqual(claudeAuthStatus(), { installed: false, loggedIn: false, email: '', method: '' });
});

test('claudeAuthStatus reports installed, signed out when the JSON says loggedIn: false', async () => {
  spawnSyncMock.mockImplementation((_cmd: string, args: string[] = []) => {
    if (args[0] === 'auth') return { status: 0, stdout: JSON.stringify({ loggedIn: false }), stderr: '' };
    return { status: 1, stdout: '', stderr: '' };
  });

  const { claudeAuthStatus } = await import('./claude.js');
  assert.deepEqual(claudeAuthStatus(), { installed: true, loggedIn: false, email: '', method: '' });
});

test('claudeAuthStatus reports installed, signed out when stdout is not parsable JSON', async () => {
  spawnSyncMock.mockImplementation((_cmd: string, args: string[] = []) => {
    if (args[0] === 'auth') return { status: 0, stdout: 'not json', stderr: '' };
    return { status: 1, stdout: '', stderr: '' };
  });

  const { claudeAuthStatus } = await import('./claude.js');
  assert.deepEqual(claudeAuthStatus(), { installed: true, loggedIn: false, email: '', method: '' });
});

test('claudeAuthStatus parses a real "claude auth status" line when signed in', async () => {
  // Captured verbatim from this machine, Claude Code 2.1.241.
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
    return { status: 1, stdout: '', stderr: '' };
  });

  const { claudeAuthStatus } = await import('./claude.js');
  assert.deepEqual(claudeAuthStatus(), {
    installed: true,
    loggedIn: true,
    email: 'ada@example.com',
    method: 'claude.ai',
  });
});
