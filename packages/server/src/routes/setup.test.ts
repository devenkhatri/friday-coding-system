import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { setupRouter } from './setup.js';
import { makeOwner, makeUser, withApp } from '../test/fixtures.js';
import type { SetupJob, SetupOverview, SetupStepInfo } from '@friday/shared';

// setup.ts calls into services/setup (which spawns real installers and CLIs) and
// services/gitIdentity (which writes the machine's real global git config);
// neither belongs anywhere near a route test, so both are stood in for here.
// These tests are about the route - auth, request validation, wiring - not the
// steps or the job runner themselves; see services/setup/jobs.test.ts for those.

const FIXED_STEPS: SetupStepInfo[] = [
  { id: 'install-git', available: true, reason: '', terminal: 'winget install --id Git.Git -e' },
  { id: 'install-claude', available: true, reason: '', terminal: 'powershell -Command "irm ... | iex"' },
  { id: 'install-gh', available: true, reason: '', terminal: 'winget install --id GitHub.cli -e' },
  { id: 'install-browser', available: true, reason: '', terminal: 'node cli.js install chromium' },
  { id: 'sign-in-claude', available: true, reason: '', terminal: 'claude auth login' },
  { id: 'sign-in-github', available: true, reason: '', terminal: 'gh auth login --web' },
  { id: 'update-claude', available: true, reason: '', terminal: 'claude update' },
];

const setupMocks = vi.hoisted(() => ({
  stepInfos: vi.fn(),
  activeJob: vi.fn(),
  currentPlatform: vi.fn(),
  startStep: vi.fn(),
  getJob: vi.fn(),
  sendInput: vi.fn(),
  cancelJob: vi.fn(),
}));
vi.mock('../services/setup/index.js', () => setupMocks);

const doctorMocks = vi.hoisted(() => ({
  refreshDoctor: vi.fn(),
}));
vi.mock('../services/doctor.js', () => doctorMocks);

const gitIdentityMocks = vi.hoisted(() => ({
  readIdentity: vi.fn(() => ({ name: 'Ada Lovelace', email: 'ada@example.com' })),
  writeIdentity: vi.fn((identity: { name: string; email: string }) => {
    if (!identity.name.trim()) throw new Error('a name is needed');
    if (!identity.email.trim() || !identity.email.includes('@')) throw new Error('an email address is needed');
    return identity;
  }),
}));
vi.mock('../services/gitIdentity.js', () => gitIdentityMocks);

beforeEach(() => {
  setupMocks.stepInfos.mockReset().mockReturnValue(FIXED_STEPS);
  setupMocks.activeJob.mockReset().mockReturnValue(null);
  setupMocks.currentPlatform.mockReset().mockReturnValue('win32');
  setupMocks.startStep.mockReset();
  setupMocks.getJob.mockReset();
  setupMocks.sendInput.mockReset();
  setupMocks.cancelJob.mockReset();
  doctorMocks.refreshDoctor.mockClear();
  gitIdentityMocks.readIdentity.mockClear();
  gitIdentityMocks.writeIdentity.mockClear();
});

test('the setup overview is admin-only', async () => {
  const member = makeUser({ role: 'member', name: 'Member' });
  await withApp(member.id, setupRouter, async base => {
    const res = await fetch(`${base}/api/setup`);
    assert.equal(res.status, 403);
  });
});

test('an admin gets the setup overview: platform, every step, no active job, and the git identity', async () => {
  const owner = makeOwner({ name: 'Owner' });
  await withApp(owner.id, setupRouter, async base => {
    const res = await fetch(`${base}/api/setup`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as SetupOverview;
    assert.equal(body.platform, 'win32');
    assert.equal(body.steps.length, 7);
    assert.equal(body.active, null);
    assert.deepEqual(body.git_identity, { name: 'Ada Lovelace', email: 'ada@example.com' });
  });
});

test('PUT git-identity rejects an empty name with a 400, and never reaches the real git config', async () => {
  const owner = makeOwner({ name: 'Owner' });
  await withApp(owner.id, setupRouter, async base => {
    const res = await fetch(`${base}/api/setup/git-identity`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '', email: 'ada@example.com' }),
    });
    assert.equal(res.status, 400);
    assert.equal(doctorMocks.refreshDoctor.mock.calls.length, 0);
  });
});

test('PUT git-identity writes a valid identity and refreshes the doctor cache', async () => {
  const owner = makeOwner({ name: 'Owner' });
  await withApp(owner.id, setupRouter, async base => {
    const res = await fetch(`${base}/api/setup/git-identity`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Grace Hopper', email: 'grace@example.com' }),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { name: 'Grace Hopper', email: 'grace@example.com' });
    assert.ok(doctorMocks.refreshDoctor.mock.calls.length > 0);
  });
});

test('starting an unknown step is rejected with a 400 before it ever reaches the job runner', async () => {
  const owner = makeOwner({ name: 'Owner' });
  await withApp(owner.id, setupRouter, async base => {
    const res = await fetch(`${base}/api/setup/steps/not-a-real-step`, { method: 'POST' });
    assert.equal(res.status, 400);
    assert.equal(setupMocks.startStep.mock.calls.length, 0);
  });
});

test('starting a known step returns the job the runner started', async () => {
  const owner = makeOwner({ name: 'Owner' });
  const job: SetupJob = {
    id: 'job-1',
    step: 'sign-in-github',
    status: 'running',
    lines: [],
    prompt: null,
    started_at: '2026-01-01T00:00:00.000Z',
    ended_at: null,
    exit_code: null,
  };
  setupMocks.startStep.mockReturnValue(job);
  await withApp(owner.id, setupRouter, async base => {
    const res = await fetch(`${base}/api/setup/steps/sign-in-github`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), job);
    assert.deepEqual(setupMocks.startStep.mock.calls[0], ['sign-in-github']);
  });
});

test('starting the update-claude step is accepted, not rejected as an unknown step', async () => {
  const owner = makeOwner({ name: 'Owner' });
  const job: SetupJob = {
    id: 'job-2',
    step: 'update-claude',
    status: 'running',
    lines: [],
    prompt: null,
    started_at: '2026-01-01T00:00:00.000Z',
    ended_at: null,
    exit_code: null,
  };
  setupMocks.startStep.mockReturnValue(job);
  await withApp(owner.id, setupRouter, async base => {
    const res = await fetch(`${base}/api/setup/steps/update-claude`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), job);
    assert.deepEqual(setupMocks.startStep.mock.calls[0], ['update-claude']);
  });
});

test('GET /setup/jobs/:id 404s for a job the runner does not know about', async () => {
  const owner = makeOwner({ name: 'Owner' });
  setupMocks.getJob.mockReturnValue(null);
  await withApp(owner.id, setupRouter, async base => {
    const res = await fetch(`${base}/api/setup/jobs/unknown-id`);
    assert.equal(res.status, 404);
  });
});

// Nothing on this server opens a console window any more: a step that cannot run
// here is handed over as text for the person to run, which is what the overview's
// `terminal` field is for. The route that used to spawn one is gone.
test('there is no route that opens a terminal on this machine', async () => {
  const owner = makeOwner({ name: 'Owner' });
  await withApp(owner.id, setupRouter, async base => {
    const res = await fetch(`${base}/api/setup/steps/sign-in-github/terminal`, { method: 'POST' });
    assert.equal(res.status, 404);
  });
});

test('a step this machine cannot run still reports the command to run by hand', async () => {
  const owner = makeOwner({ name: 'Owner' });
  setupMocks.stepInfos.mockReturnValue([
    { id: 'install-git', available: false, reason: 'no App Installer', terminal: 'sudo apt-get install -y git' },
  ]);
  await withApp(owner.id, setupRouter, async base => {
    const body = (await (await fetch(`${base}/api/setup`)).json()) as { steps: { terminal: string }[] };
    assert.equal(body.steps[0].terminal, 'sudo apt-get install -y git');
  });
});
