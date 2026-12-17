import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one } from '../db.js';
import type { ClaudeResult } from './claude.js';
import type { RunningApp } from './appUnderTest.js';
import * as verificationDiscovery from './verificationDiscovery.js';
import { makeProject, mockClaude } from '../test/fixtures.js';

// Discovery: a read-only agent proposes the recipe, the server test-starts it
// and saves only what started. The agent and the product are both stubbed -
// nothing here starts a real product or a real Claude process.

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

const start = vi.fn();
vi.mock('./appUnderTest.js', () => ({
  start: (...args: unknown[]) => start(...args),
  AppStartError: class AppStartError extends Error {
    constructor(
      message: string,
      public output: string,
    ) {
      super(message);
    }
  },
}));
vi.mock('./androidDevice.js', () => ({ listAvds: async () => ['Pixel_9_API_34'] }));

const stop = vi.fn(async () => {});
const fakeApp = (): RunningApp => ({
  kind: 'web',
  url: 'http://127.0.0.1:1',
  port: 1,
  scratch: '/tmp/scratch',
  pid: 1,
  env: {},
  output: () => '',
  stop,
});

async function startError(message: string, output: string): Promise<Error> {
  const { AppStartError } = await import('./appUnderTest.js');
  return new AppStartError(message, output);
}

const WEB = {
  kind: 'web',
  start: 'npm start',
  ready: '/api/health',
  env: { APP_PORT: '{port}', DATA_DIR: '{scratch}' },
  login: { user: 'admin@example.com', password: 'pw' },
  why: 'npm start reads APP_PORT and DATA_DIR',
};

// The agent's reply for one round.
function answers(json: unknown, sessionId = 'sess-1'): ClaudeResult {
  return { ok: true, resultText: `I read the repo.\nFRIDAY_VERIFICATION ${JSON.stringify(json)}`, sessionId };
}
function agentReplies(...results: ClaudeResult[]): void {
  for (const r of results) runClaude.mockReturnValueOnce({ promise: Promise.resolve(r), cancel: () => {} });
}

const column = (projectId: number): string | null =>
  one<{ verification: string | null }>('SELECT verification FROM projects WHERE id = ?', projectId)!.verification;
const saved = (projectId: number): Record<string, unknown> => JSON.parse(column(projectId)!) as Record<string, unknown>;

beforeEach(() => {
  runClaude.mockReset();
  start.mockReset();
  stop.mockClear();
});

test('a valid answer is test-started, saved, and its instance handed to a caller that holds the slot', async () => {
  const project = makeProject();
  agentReplies(answers(WEB));
  const app = fakeApp();
  start.mockResolvedValueOnce(app);
  const notes: string[] = [];

  const res = await verificationDiscovery.ensureRecipe(project.id, '/tmp/wt', {
    slot: 'held',
    label: 'run-1-verify',
    onNote: t => notes.push(t),
  });

  assert.ok(res.status === 'ready');
  assert.equal(res.source, 'discovered');
  assert.equal(res.app, app);
  assert.equal(stop.mock.calls.length, 0);
  assert.equal(start.mock.calls[0][1].worktree, '/tmp/wt');
  assert.equal(start.mock.calls[0][1].label, 'run-1-verify');
  assert.deepEqual(saved(project.id), res.settings);
  assert.deepEqual(saved(project.id).login, { user: 'admin@example.com', password: 'pw' });
  assert.ok(notes.includes('Working out how to start this product'));

  const opts = runClaude.mock.calls[0][0];
  assert.equal(opts.cwd, '/tmp/wt');
  assert.deepEqual(opts.allowedTools, ['Read', 'Glob', 'Grep']);
  assert.equal(opts.resume, null);
  assert.equal(opts.model, 'sonnet');
  assert.equal(opts.effort, 'medium');
  assert.match(opts.prompt, /\{port\}/);
  assert.match(opts.prompt, /\{scratch\}/);
  assert.match(opts.prompt, /\{cdpPort\}/);
  assert.match(opts.prompt, /"kind":"other"/);
  assert.match(opts.prompt, /Pixel_9_API_34/);
});

test('outside a run the instance is stopped again after the test start', async () => {
  const project = makeProject();
  agentReplies(answers(WEB));
  start.mockResolvedValueOnce(fakeApp());

  const res = await verificationDiscovery.ensureRecipe(project.id, '/tmp/wt', { slot: 'acquire' });

  assert.ok(res.status === 'ready');
  assert.equal(res.app, null);
  assert.equal(stop.mock.calls.length, 1);
  assert.ok(column(project.id));
});

test('a saved recipe is returned without asking the agent or starting anything', async () => {
  const project = makeProject({ verification: { kind: 'other' } });

  const res = await verificationDiscovery.ensureRecipe(project.id, '/tmp/wt', { slot: 'held' });

  assert.ok(res.status === 'ready');
  assert.equal(res.source, 'saved');
  assert.equal(res.settings.kind, 'other');
  assert.equal(runClaude.mock.calls.length, 0);
  assert.equal(start.mock.calls.length, 0);
});

test('an invalid answer and a failed start go back to the same session with the output', async () => {
  const project = makeProject();
  agentReplies(
    answers({ kind: 'desktop', start: 'npm run desktop' }, 'sess-9'),
    answers(WEB, 'sess-9'),
    answers({ ...WEB, start: 'npm run dev' }, 'sess-9'),
  );
  start.mockRejectedValueOnce(await startError('the product exited', 'Error: EADDRINUSE 4520'));
  start.mockResolvedValueOnce(fakeApp());
  const notes: string[] = [];
  const evidence: Array<[string, string]> = [];

  const res = await verificationDiscovery.ensureRecipe(project.id, '/tmp/wt', {
    slot: 'held',
    onNote: t => notes.push(t),
    onEvidence: (title, text) => evidence.push([title, text]),
  });

  assert.ok(res.status === 'ready');
  assert.equal(saved(project.id).start, 'npm run dev');
  assert.equal(runClaude.mock.calls.length, 3);
  assert.equal(runClaude.mock.calls[1][0].resume, 'sess-9');
  assert.match(runClaude.mock.calls[1][0].prompt, /cdpPort/);
  assert.equal(runClaude.mock.calls[2][0].resume, 'sess-9');
  assert.match(runClaude.mock.calls[2][0].prompt, /EADDRINUSE 4520/);
  assert.deepEqual(evidence, [['Product start output', 'Error: EADDRINUSE 4520']]);
  assert.equal(notes.filter(t => t === 'That did not start; trying again with the output').length, 2);
});

test('three failed rounds end stuck with the last output and save nothing', async () => {
  const project = makeProject();
  agentReplies(answers(WEB), answers(WEB), answers(WEB));
  for (let i = 1; i <= 3; i++) start.mockRejectedValueOnce(await startError('exited', `boom ${i}`));

  const res = await verificationDiscovery.ensureRecipe(project.id, '/tmp/wt', { slot: 'held' });

  assert.ok(res.status === 'stuck');
  assert.equal(res.output, 'boom 3');
  assert.match(res.reason, /did not start/);
  assert.equal(runClaude.mock.calls.length, 3);
  assert.equal(column(project.id), null);
});

test('an android answer naming an emulator that is not installed is sent back', async () => {
  const project = makeProject();
  agentReplies(
    answers({ kind: 'android', avd: 'Nexus_5', appId: 'com.example.app' }),
    answers({ kind: 'android', avd: 'Pixel_9_API_34', appId: 'com.example.app' }),
  );
  start.mockResolvedValueOnce({ ...fakeApp(), kind: 'android' });

  const res = await verificationDiscovery.ensureRecipe(project.id, '/tmp/wt', { slot: 'held' });

  assert.ok(res.status === 'ready');
  assert.match(runClaude.mock.calls[1][0].prompt, /Nexus_5" is not installed/);
  assert.equal(saved(project.id).avd, 'Pixel_9_API_34');
});

test('other is saved without starting anything', async () => {
  const project = makeProject();
  agentReplies(answers({ kind: 'other', why: 'a library' }));

  const res = await verificationDiscovery.ensureRecipe(project.id, '/tmp/wt', { slot: 'acquire' });

  assert.ok(res.status === 'ready');
  assert.equal(res.app, null);
  assert.equal(start.mock.calls.length, 0);
  assert.equal(saved(project.id).kind, 'other');
});

test('concurrent calls for one project share a single discovery', async () => {
  const project = makeProject();
  agentReplies(answers(WEB));
  const app = fakeApp();
  start.mockResolvedValueOnce(app);

  const [a, b] = await Promise.all([
    verificationDiscovery.ensureRecipe(project.id, '/tmp/wt', { slot: 'held' }),
    verificationDiscovery.ensureRecipe(project.id, '/tmp/wt', { slot: 'held' }),
  ]);

  assert.equal(runClaude.mock.calls.length, 1);
  assert.equal(start.mock.calls.length, 1);
  assert.ok(a.status === 'ready' && b.status === 'ready');
  assert.equal(a.app, app);
  assert.equal(b.app, null);
  assert.deepEqual(a.settings, b.settings);
});

test('rediscover clears the saved recipe and hands the agent the failure output and the hint', async () => {
  const project = makeProject({ verification: { kind: 'web', start: 'npm run old', ready: '/' } });
  agentReplies(answers(WEB));
  start.mockResolvedValueOnce(fakeApp());

  const res = await verificationDiscovery.rediscover(project.id, '/tmp/wt', {
    slot: 'held',
    failure: 'Cannot find module old-server',
    hint: 'we moved to pnpm',
  });

  assert.ok(res.status === 'ready');
  assert.equal(res.source, 'discovered');
  const prompt = runClaude.mock.calls[0][0].prompt as string;
  assert.match(prompt, /Cannot find module old-server/);
  assert.match(prompt, /we moved to pnpm/);
  assert.equal(saved(project.id).start, 'npm start');
});

test('a stuck rediscovery leaves the recipe cleared', async () => {
  const project = makeProject({ verification: { kind: 'web', start: 'npm run old', ready: '/' } });
  agentReplies({ ok: false, error: 'boom' }, { ok: false, error: 'boom' }, { ok: false, error: 'boom' });

  const res = await verificationDiscovery.rediscover(project.id, '/tmp/wt', { slot: 'held' });

  assert.ok(res.status === 'stuck');
  assert.equal(column(project.id), null);
});

test('saveLogin merges a login into the saved recipe and does nothing without one', () => {
  const withRecipe = makeProject({ verification: { kind: 'web', start: 'npm start', ready: '/' } });
  const without = makeProject();

  verificationDiscovery.saveLogin(withRecipe.id, { user: 'me@example.com', password: 'secret' });
  verificationDiscovery.saveLogin(without.id, { user: 'me@example.com', password: 'secret' });

  assert.equal(saved(withRecipe.id).start, 'npm start');
  assert.deepEqual(saved(withRecipe.id).login, { user: 'me@example.com', password: 'secret' });
  assert.equal(column(without.id), null);
});
