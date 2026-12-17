import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { HttpError } from '../../util.js';
import { startStep, getJob, sendInput, cancelJob, _resetForTests } from './jobs.js';

// jobs.ts spawns a real child process per step; these tests stand a fake one in
// for it so a run of this suite never actually installs anything or opens a
// browser. steps.ts (the real module, not mocked) resolves sign-in-github and
// sign-in-claude as available against these same fakes: `gh --version` and
// `winget`-style detection go through the mocked spawnSync below, and Claude's
// own resolution/version check goes through the mocked claude.js.

interface FakeEmitter {
  on(event: string, cb: (...args: unknown[]) => void): FakeEmitter;
  emit(event: string, ...args: unknown[]): void;
}

interface FakeChild extends FakeEmitter {
  stdout: FakeEmitter;
  stderr: FakeEmitter;
  stdin: { write: (...args: unknown[]) => void; on: (...args: unknown[]) => void };
  pid: number;
  kill: (...args: unknown[]) => void;
}

const testState = vi.hoisted(() => {
  function makeEmitterInner(): any {
    const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    const emitter: any = {
      on(event: string, cb: (...args: unknown[]) => void) {
        if (!handlers.has(event)) handlers.set(event, []);
        handlers.get(event)!.push(cb);
        return emitter;
      },
      emit(event: string, ...args: unknown[]) {
        for (const cb of handlers.get(event) ?? []) cb(...args);
      },
    };
    return emitter;
  }
  function makeChild(): any {
    const child = makeEmitterInner();
    child.stdout = makeEmitterInner();
    child.stderr = makeEmitterInner();
    child.stdin = { write: vi.fn(), on: vi.fn() };
    child.pid = 4242;
    child.kill = vi.fn();
    return child;
  }
  const holder: { lastChild: any } = { lastChild: null };
  const spawn = vi.fn(() => {
    holder.lastChild = makeChild();
    return holder.lastChild;
  });
  const spawnSync = vi.fn(() => ({ status: 0, stdout: 'ok', stderr: '' }));
  return { holder, spawn, spawnSync };
});

vi.mock('node:child_process', () => ({ spawn: testState.spawn, spawnSync: testState.spawnSync }));

const claudeMocks = vi.hoisted(() => ({
  resolveClaudeBin: vi.fn(() => 'claude-test'),
  resetClaudeBin: vi.fn(),
  killTree: vi.fn(),
  claudeVersion: vi.fn(() => '2.1.241 (test)'),
}));
vi.mock('../claude.js', () => claudeMocks);

const doctorMocks = vi.hoisted(() => ({ refreshDoctor: vi.fn() }));
vi.mock('../doctor.js', () => doctorMocks);

const ghcliMocks = vi.hoisted(() => ({
  refreshAccounts: vi.fn(() => Promise.resolve({ available: true, accounts: [] })),
}));
vi.mock('../ghcli.js', () => ghcliMocks);

function lastChild(): FakeChild {
  const child = testState.holder.lastChild as FakeChild | null;
  assert.ok(child, 'a child should have been spawned');
  return child;
}

beforeEach(() => {
  testState.spawn.mockClear();
  testState.spawnSync.mockClear();
  testState.holder.lastChild = null;
  claudeMocks.resolveClaudeBin.mockClear();
  claudeMocks.resetClaudeBin.mockClear();
  claudeMocks.killTree.mockClear();
  claudeMocks.claudeVersion.mockClear();
  doctorMocks.refreshDoctor.mockClear();
  ghcliMocks.refreshAccounts.mockClear();
  _resetForTests();
});

test('parses the GitHub device code and URL from gh auth login output', () => {
  const job = startStep('sign-in-github');
  const child = lastChild();
  child.stdout.emit('data', Buffer.from('! First copy your one-time code: A404-D78E\n'));
  child.stdout.emit(
    'data',
    Buffer.from('Open this URL to continue in your web browser: https://github.com/login/device\n'),
  );

  const updated = getJob(job.id)!;
  assert.equal(updated.prompt?.code, 'A404-D78E');
  assert.equal(updated.prompt?.url, 'https://github.com/login/device');
  assert.equal(updated.prompt?.wants_input, false);
});

test('parses the Claude sign-in URL and flips wants_input once it waits for a code', () => {
  const job = startStep('sign-in-claude');
  const child = lastChild();
  child.stdout.emit('data', Buffer.from('Opening browser to sign in…\n'));
  child.stdout.emit(
    'data',
    Buffer.from("If the browser didn't open, visit: https://claude.com/cai/oauth/authorize?code=true&x=1\n"),
  );

  let updated = getJob(job.id)!;
  assert.equal(updated.prompt?.url, 'https://claude.com/cai/oauth/authorize?code=true&x=1');
  assert.equal(updated.prompt?.wants_input, false);

  child.stdout.emit('data', Buffer.from('Paste code here if prompted > '));
  updated = getJob(job.id)!;
  assert.equal(updated.prompt?.wants_input, true);
});

test("sendInput writes the pasted code, newline-terminated, to the job's stdin", () => {
  const job = startStep('sign-in-claude');
  const child = lastChild();
  sendInput(job.id, 'the-pasted-code');
  assert.ok(
    (child.stdin.write as ReturnType<typeof vi.fn>).mock.calls.some((c: unknown[]) => c[0] === 'the-pasted-code\n'),
  );
});

test('exit code 0 marks the job done, refreshes the doctor cache, and (for a GitHub sign-in) the account roster', () => {
  const job = startStep('sign-in-github');
  const child = lastChild();
  child.emit('exit', 0);

  const updated = getJob(job.id)!;
  assert.equal(updated.status, 'done');
  assert.equal(updated.exit_code, 0);
  assert.ok(updated.ended_at);
  assert.ok(doctorMocks.refreshDoctor.mock.calls.length > 0);
  assert.ok(claudeMocks.resetClaudeBin.mock.calls.length > 0);
  assert.ok(ghcliMocks.refreshAccounts.mock.calls.length > 0);
});

test("update-claude runs the CLI's own self-update command", () => {
  startStep('update-claude');
  const calls = (testState.spawn as ReturnType<typeof vi.fn>).mock.calls;
  assert.equal(calls[0][0], 'claude-test');
  assert.deepEqual(calls[0][1], ['update']);
});

test('a non-zero exit code marks the job failed', () => {
  const job = startStep('sign-in-claude');
  const child = lastChild();
  child.emit('exit', 1);

  const updated = getJob(job.id)!;
  assert.equal(updated.status, 'failed');
  assert.equal(updated.exit_code, 1);
});

test('starting a step while one is already running is refused with a 409', () => {
  startStep('sign-in-github');
  assert.throws(
    () => startStep('sign-in-claude'),
    (err: unknown) => err instanceof HttpError && err.status === 409,
  );
});

test('caps the kept output at 200 lines', () => {
  const job = startStep('sign-in-github');
  const child = lastChild();
  for (let i = 0; i < 250; i++) child.stdout.emit('data', Buffer.from(`line ${i}\n`));

  const updated = getJob(job.id)!;
  assert.equal(updated.lines.length, 200);
  assert.equal(updated.lines[0], 'line 50');
  assert.equal(updated.lines[199], 'line 249');
});

// Windows has no process groups, so the kill goes through killTree (taskkill /T)
// there; everywhere else a SIGTERM to the child is what jobs.ts sends.
test('cancel kills the process tree', () => {
  const job = startStep('sign-in-github');
  const child = testState.holder.lastChild as FakeChild;
  cancelJob(job.id);
  if (process.platform === 'win32') {
    assert.deepEqual(claudeMocks.killTree.mock.calls, [[4242]], 'killTree drives the kill on win32');
    assert.equal((child.kill as ReturnType<typeof vi.fn>).mock.calls.length, 0);
  } else {
    assert.deepEqual((child.kill as ReturnType<typeof vi.fn>).mock.calls, [['SIGTERM']], 'a SIGTERM elsewhere');
    assert.equal(claudeMocks.killTree.mock.calls.length, 0);
  }
});
