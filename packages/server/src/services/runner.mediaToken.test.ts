import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { one, setSetting } from '../db.js';
import type { ClaudeResult } from './claude.js';
import { SEED_WORKFLOWS_DIR } from '../env.js';
import { workflowFromYaml } from '../workflow-schema.js';
import * as runner from './runner.js';
import { startTask } from './startTask.js';
import { TOOLS, shimDir } from './toolShims.js';
import {
  cleanupProject,
  makeOwner,
  makeProject,
  makeRepo,
  makeTask,
  makeWorkflow,
  mockClaude,
} from '../test/fixtures.js';

// The run token's life through the real runner (docs/video-plan.md,
// Sub-project 4, "The shim and the run token"): minted when a video run
// starts, handed to every stage as FRIDAY_RUN_TOKEN beside FRIDAY_API_URL and
// the shim directory on PATH, the same token across a gate, and gone once the
// run ends. A provider key never reaches the stage. Claude, git and the
// workspace scaffold are stubbed as in runner.video.test.ts.

vi.setConfig({ testTimeout: 30_000 });

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

vi.mock('./gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async () => 'main',
  ensureWorktree: async (_repo: string, wt: string) => {
    fs.mkdirSync(wt, { recursive: true });
    return 'created';
  },
  branchExists: async () => true,
  workingDiffVsBase: async () => ({ diff: '', untracked: [] }),
}));

const ensureVideoRepo = vi.fn();
vi.mock('./videoRepo.js', async () => {
  const actual = await vi.importActual<typeof import('./videoRepo.js')>('./videoRepo.js');
  return { ...actual, ensureVideoRepo: (projectId: number) => ensureVideoRepo(projectId) };
});

const KEY = 'AIzaSyRUNNER-TEST-KEY-000111';
const reply = (text: string) => () => ({
  pid: 11,
  outFile: 'x',
  cancel: vi.fn(),
  promise: Promise.resolve({ ok: true, sessionId: 'sess', costUsd: 0.1, resultText: text } as ClaudeResult),
});

let projectId = 0;
let ownerId = 0;
let workflowId = 0;
let repoDir = '';

beforeEach(() => {
  runClaude.mockReset();
  setSetting('gemini_api_key', KEY);
  ownerId = makeOwner().id;
  projectId = makeProject({ owner: ownerId }).id;
  const video = workflowFromYaml(fs.readFileSync(path.join(SEED_WORKFLOWS_DIR, 'video.yaml'), 'utf8'));
  workflowId = makeWorkflow(projectId, { name: 'Video', definition: video }).id;
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-token-'));
  fs.mkdirSync(path.join(repoDir, 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.git', 'info'), { recursive: true });
  ensureVideoRepo.mockReset().mockImplementation(async (pid: number) => {
    const id = makeRepo(pid, { name: 'Video workspace', path: repoDir, role: 'video', roleSource: 'set' }).id;
    return one('SELECT * FROM repos WHERE id = ?', id);
  });
});

afterEach(() => {
  setSetting('gemini_api_key', '');
  cleanupProject(projectId);
  fs.rmSync(repoDir, { recursive: true, force: true });
});

const runOf = (id: number) => one<any>('SELECT * FROM runs WHERE id = ?', id)!;

test('a video stage gets the run token, the API address and the shims, never a key, and the token dies with the run', async () => {
  runClaude.mockImplementationOnce(
    reply('```overview\nHeadline: Hi\n```\nFRIDAY_STAGE_RESULT {"status":"done","summary":"A storyboard."}'),
  );
  const task = makeTask(projectId, { title: 'Launch video', workflowId, createdBy: ownerId });
  const [started] = await startTask(task.id, ownerId, {});
  await vi.waitFor(() => assert.equal(runOf(started.id).status, 'waiting'));

  const env = runClaude.mock.calls[0][0].env as Record<string, string>;
  const pathKey = Object.keys(env).find(k => k.toUpperCase() === 'PATH')!;
  const atGate = runOf(started.id).token as string;

  runner.cancelRun(started.id);
  const ended = runOf(started.id);

  assert.deepEqual(
    {
      token: [typeof atGate, atGate.length > 30, env.FRIDAY_RUN_TOKEN === atGate],
      api: /^http:\/\/127\.0\.0\.1:\d+$/.test(env.FRIDAY_API_URL),
      stage: env.FRIDAY_STAGE_ID,
      shims: env[pathKey].split(path.delimiter)[0] === shimDir(),
      mediaShim: fs.existsSync(path.join(shimDir(), 'friday-media.cmd')) && fs.existsSync(TOOLS['friday-media']),
      noKey: !JSON.stringify(env).includes(KEY),
      afterEnd: [ended.status, ended.token],
    },
    {
      token: ['string', true, true],
      api: true,
      stage: 'plan',
      shims: true,
      mediaShim: true,
      noKey: true,
      afterEnd: ['canceled', null],
    },
  );
});
