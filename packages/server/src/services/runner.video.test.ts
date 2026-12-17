import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { many, one } from '../db.js';
import type { ClaudeResult } from './claude.js';
import { SEED_WORKFLOWS_DIR } from '../env.js';
import { workflowFromYaml } from '../workflow-schema.js';
import * as runner from './runner.js';
import * as docs from './docs.js';
import { startPreconditions, startTask } from './startTask.js';
import {
  cleanupProject,
  makeOwner,
  makeProject,
  makeRepo,
  makeTask,
  makeWorkflow,
  mockClaude,
} from '../test/fixtures.js';

// The Video workflow end to end through the runner (docs/video-plan.md,
// Sub-project 2): a video task starts in the project's video workspace, whose
// worktree gets the dependency junction, the staged kit and the theme before
// the storyboard is written; the storyboard parks on a person; Produce reads
// the approved storyboard, and its render becomes an evidence set before its
// own gate. Claude, git and the workspace scaffold are stubbed, and the
// "render" is the stubbed Produce agent writing out/ by hand, so no Remotion
// install ever runs. The check command is the seed's own npm run check, which
// the stubbed worktree answers with a no-op script.

vi.setConfig({ testTimeout: 30_000 });

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

const CHECK_PACKAGE = JSON.stringify({ name: 'video', private: true, scripts: { check: 'node -e "0"' } });
const ensureWorktree = vi.fn(async (_repo: string, wt: string) => {
  fs.mkdirSync(wt, { recursive: true });
  fs.writeFileSync(path.join(wt, 'package.json'), CHECK_PACKAGE);
  return 'created';
});
vi.mock('./gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: (...args: [string, string]) => ensureWorktree(...args),
  branchExists: async () => true,
  workingDiffVsBase: async () => ({ diff: '+++ b/src/cut.json\n+{}\n', untracked: [] }),
}));

// The scaffold itself (copy, git init, npm install) is videoRepo.test.ts's
// business; here it registers a repository whose node_modules already exists.
const ensureVideoRepo = vi.fn();
vi.mock('./videoRepo.js', async () => {
  const actual = await vi.importActual<typeof import('./videoRepo.js')>('./videoRepo.js');
  return { ...actual, ensureVideoRepo: (projectId: number) => ensureVideoRepo(projectId) };
});

const STORYBOARD = [
  '```overview',
  'Headline: Meet Friday',
  'Length: 12 seconds',
  'Format: 16:9',
  'Effort: standard - two scenes from the kit',
  '```',
  '## 01 Opening title',
  'Duration: 3 s. Kind: title. Visual: the logo from the kit.',
].join('\n');

const reply = (text: string) => () => ({
  pid: 11,
  outFile: 'x',
  cancel: vi.fn(),
  promise: Promise.resolve({ ok: true, sessionId: 'sess', costUsd: 0.1, resultText: text } as ClaudeResult),
});

// What npm run render leaves behind, written by the stubbed Produce agent.
function renderCut(worktree: string): void {
  const out = path.join(worktree, 'out');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'video.mp4'), Buffer.from('not really an mp4'));
  fs.writeFileSync(path.join(out, 'scene-01.png'), Buffer.from('not really a png'));
  fs.writeFileSync(
    path.join(out, 'manifest.json'),
    JSON.stringify({
      flow: 'Meet Friday',
      video: 'video.mp4',
      status: 'passed',
      summary: '1 scene, 3 s at 1920x1080.',
      steps: [{ name: '01 Opening title', screenshot: 'scene-01.png', at: 0, status: 'passed' }],
    }),
  );
}

const scratch: string[] = [];
let projectId = 0;
let ownerId = 0;
let workflowId = 0;
let repoDir = '';

beforeEach(() => {
  runClaude.mockReset();
  ensureWorktree.mockClear();
  ownerId = makeOwner({ name: 'Jwal' }).id;
  projectId = makeProject({ owner: ownerId }).id;
  const video = workflowFromYaml(fs.readFileSync(path.join(SEED_WORKFLOWS_DIR, 'video.yaml'), 'utf8'));
  workflowId = makeWorkflow(projectId, { name: 'Video', definition: video }).id;
  repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'video-ws-'));
  scratch.push(repoDir);
  fs.mkdirSync(path.join(repoDir, 'node_modules', 'remotion'), { recursive: true });
  fs.mkdirSync(path.join(repoDir, '.git', 'info'), { recursive: true });
  ensureVideoRepo.mockReset().mockImplementation(async (pid: number) => {
    const id = makeRepo(pid, { name: 'Video workspace', path: repoDir, role: 'video', roleSource: 'set' }).id;
    return one('SELECT * FROM repos WHERE id = ?', id);
  });
  docs.createBrandNotes(projectId, null);
  docs.create(projectId, {
    title: 'Logo mark',
    data: Buffer.from('logo bytes'),
    filename: 'logo-mark.png',
    mediaType: 'image/png',
    userId: null,
    kind: 'brand',
    part: 'logo',
  });
});

afterEach(() => {
  docs.removeAllForProject(projectId);
  cleanupProject(projectId);
  for (const d of scratch.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const runOf = (id: number) => one<any>('SELECT * FROM runs WHERE id = ?', id)!;
const openGate = (runId: number) =>
  one<any>(`SELECT * FROM questions WHERE run_id = ? AND kind = 'gate' AND answer IS NULL`, runId);

async function startToStoryboardGate() {
  runClaude.mockImplementationOnce(
    reply(`${STORYBOARD}\nFRIDAY_STAGE_RESULT {"status":"done","summary":"Meet Friday, 12 s, 16:9, 2 scenes."}`),
  );
  const task = makeTask(projectId, { title: 'Launch video', workflowId, createdBy: ownerId });
  const [run] = await startTask(task.id, ownerId, {});
  await vi.waitFor(() => assert.equal(runOf(run.id).status, 'waiting'));
  return { task, run: runOf(run.id) };
}

test('a video task in a project with no repository starts in the video workspace, with the kit staged and the brand kit in its prompt', async () => {
  assert.doesNotThrow(() => startPreconditions(projectId, workflowId), 'a video workflow needs no repository yet');

  const { run } = await startToStoryboardGate();

  const videoRepo = one<any>(`SELECT * FROM repos WHERE project_id = ? AND role = 'video'`, projectId)!;
  const prompt = String(runClaude.mock.calls[0][0].prompt);
  const kitLogo = path.join(run.worktree, 'public', 'brand', 'logo', 'logo-mark.png');
  assert.deepEqual(
    {
      scaffolded: ensureVideoRepo.mock.calls.length,
      repo: run.repo_id,
      junction: fs.realpathSync(path.join(run.worktree, 'node_modules')),
      excluded: fs.readFileSync(path.join(repoDir, '.git', 'info', 'exclude'), 'utf8').includes('/node_modules'),
      kitStaged: fs.existsSync(kitLogo),
      themeWritten: fs.existsSync(path.join(run.worktree, 'src', 'theme.ts')),
      brandKit: /## Brand kit/.test(prompt) && /### Brand notes/.test(prompt) && prompt.includes(`- logo: ${kitLogo}`),
      providers: /## Providers/.test(prompt),
      noStoryboardYet: !/## Approved storyboard/.test(prompt),
    },
    {
      scaffolded: 1,
      repo: videoRepo.id,
      junction: fs.realpathSync(path.join(repoDir, 'node_modules')),
      excluded: true,
      kitStaged: true,
      themeWritten: true,
      brandKit: true,
      providers: true,
      noStoryboardYet: true,
    },
  );
});

test('the storyboard parks on a person at the Plan gate, and Produce does not start before approval', async () => {
  const { run } = await startToStoryboardGate();

  const gate = openGate(run.id)!;
  assert.deepEqual(
    {
      stage: gate.stage_id,
      calls: runClaude.mock.calls.length,
      planText: gate.full_text.includes('Headline: Meet Friday'),
    },
    { stage: 'plan', calls: 1, planText: true },
  );
});

test('an approved storyboard reaches Produce in full, and the rendered cut becomes an evidence set before the Produce gate', async () => {
  const { run } = await startToStoryboardGate();
  runClaude
    .mockImplementationOnce(() => {
      renderCut(run.worktree);
      return reply(
        'Rendered.\nFRIDAY_STAGE_RESULT {"status":"done","summary":"Rendered the cut.","evidence":[{"dir":"out","manifest":"manifest.json","title":"Meet Friday"}]}',
      )();
    })
    .mockImplementationOnce(reply('FRIDAY_CHECK_RESULT {"verdict":"pass","summary":"Every scene matches."}'));

  runner.answerQuestion(openGate(run.id)!.id, 'Approve and continue', ownerId);
  await vi.waitFor(() => assert.equal(openGate(run.id)?.stage_id, 'produce'), { timeout: 20_000 });

  const producePrompt = String(runClaude.mock.calls[1][0].prompt);
  const sets = many<any>('SELECT * FROM evidence_sets WHERE run_id = ?', run.id);
  const produce = JSON.parse(runOf(run.id).stages).find((s: any) => s.id === 'produce');
  assert.deepEqual(
    {
      storyboard: /## Approved storyboard\n```overview\nHeadline: Meet Friday/.test(producePrompt),
      rounds: produce.rounds.map((r: any) => `${r.kind}:${r.verdict}`),
      calls: runClaude.mock.calls.length,
      sets: sets.map(s => [s.stage_id, s.flow, s.video_attachment_id != null]),
      status: runOf(run.id).status,
    },
    {
      storyboard: true,
      rounds: ['command:pass', 'judge:pass'],
      calls: 3,
      sets: [['produce', 'Meet Friday', true]],
      status: 'waiting',
    },
  );
});
