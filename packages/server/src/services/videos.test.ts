import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { insert, one, run as exec } from '../db.js';
import type { ClaudeResult } from './claude.js';
import type { WorkflowDef } from '../workflow-schema.js';
import type { BoardData, VideoCard } from '@friday/shared';
import {
  cleanupProject,
  defaultWorkflowDef,
  makeOwner,
  makeProject,
  makeQuestion,
  makeRepo,
  makeRun,
  makeTask,
  makeWorkflow,
  mockClaude,
  withApp,
} from '../test/fixtures.js';
import { nowIso } from '../util.js';
import * as attachments from './attachments.js';
import { getDashboard } from './dashboard.js';
import { videosRouter } from '../routes/videos.js';
import { tasksRouter } from '../routes/tasks.js';
import { applyPlanTitle, headlineFrom, titleFromAsk } from './runner/planTitle.js';
import { statusWord } from './videos.js';
import type { RunRow } from './runner/state.js';

// The Videos tab's server side (docs/video-plan.md, Sub-project 3): starting a
// video from one ask, the title rules, the status word on each card, and video
// tasks staying off the board while the dashboard keeps them.

// getDashboard only reads the doctor's cache; the real one shells out to CLIs.
vi.mock('./doctor.js', () => ({ getCachedDoctor: () => ({ ok: true, checked_at: '', checks: [] }) }));

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));
vi.mock('./gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async () => 'main',
  ensureWorktree: async () => 'created',
  branchExists: async () => true,
}));
vi.mock('./videoRepo.js', async () => {
  const actual = await vi.importActual<typeof import('./videoRepo.js')>('./videoRepo.js');
  return {
    ...actual,
    ensureVideoRepo: async (projectId: number) => {
      const id = makeRepo(projectId, {
        name: 'Video workspace',
        path: '/tmp/video',
        role: 'video',
        roleSource: 'set',
      }).id;
      return one('SELECT * FROM repos WHERE id = ?', id);
    },
  };
});

const VIDEO: WorkflowDef = { ...defaultWorkflowDef('Video'), target: 'video' };
const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
let projectId = 0;
let ownerId = 0;
let videoWorkflow = 0;

beforeEach(() => {
  runClaude.mockReset().mockReturnValue({ promise: new Promise<ClaudeResult>(() => {}), cancel: vi.fn() });
  ownerId = makeOwner().id;
  projectId = makeProject({ owner: ownerId }).id;
  videoWorkflow = makeWorkflow(projectId, { name: 'Video', definition: VIDEO }).id;
});

afterEach(() => {
  cleanupProject(projectId);
});

test('Generate creates a Video task with the ask, its attachments and Autopilot off, and starts it', async () => {
  const bucket = 'bucket-video-1';
  const file = attachments.save({
    filename: 'logo.png',
    mediaType: 'image/png',
    data: Buffer.from('png'),
    ownerKind: 'bucket',
    bucket,
    userId: ownerId,
  });
  await withApp(ownerId, videosRouter, async base => {
    const ask = 'Make a launch video for our app. Keep it upbeat.\nFormat: 9:16.';
    const res = await fetch(`${base}/api/projects/${projectId}/videos`, json({ text: ask, attachment_bucket: bucket }));
    assert.equal(res.status, 200);
    const created = (await res.json()) as { task_id: number; run_ids: number[] };
    const task = one<{ title: string; description: string; autopilot: number; workflow_id: number }>(
      'SELECT title, description, autopilot, workflow_id FROM tasks WHERE id = ?',
      created.task_id,
    )!;
    assert.deepEqual(
      { ...task },
      {
        title: 'Make a launch video for our app.',
        description: ask,
        autopilot: 0,
        workflow_id: videoWorkflow,
      },
    );
    assert.equal(created.run_ids.length, 1);
    assert.equal(
      one<{ owner_kind: string }>('SELECT owner_kind FROM attachments WHERE id = ?', file.id)?.owner_kind,
      'task',
    );
  });
});

test('Generate refuses an empty ask, and a project with no Video workflow', async () => {
  await withApp(ownerId, videosRouter, async base => {
    assert.equal((await fetch(`${base}/api/projects/${projectId}/videos`, json({ text: '  ' }))).status, 400);
    exec('DELETE FROM workflows WHERE id = ?', videoWorkflow);
    assert.equal((await fetch(`${base}/api/projects/${projectId}/videos`, json({ text: 'A video' }))).status, 400);
  });
});

test('the title is the first sentence of the ask, cut at 80 characters', () => {
  assert.equal(titleFromAsk('  Show the new dashboard! Then the pricing page.'), 'Show the new dashboard!');
  assert.equal(titleFromAsk('A product tour\nwith many lines'), 'A product tour');
  assert.equal(titleFromAsk('x'.repeat(200)).length, 80);
  const long = titleFromAsk(`${'word '.repeat(30)}end`);
  assert.ok(long.length <= 80 && long.endsWith('word…'), long);
  assert.equal(titleFromAsk('Short one'), 'Short one');
  assert.equal(titleFromAsk('Version 2.0 is out'), 'Version 2.0 is out');
});

test('approving a storyboard renames a video task to its Headline, and leaves a code task alone', () => {
  const plan = '```overview\nHeadline: Ship faster with Friday\nLength: 30 s\nEffort: light - small\n```\n## Scenes';
  assert.equal(headlineFrom(plan), 'Ship faster with Friday');
  assert.equal(headlineFrom('no overview here'), null);

  const video = makeTask(projectId, { title: 'Make a video', workflowId: videoWorkflow });
  const code = makeTask(projectId, { title: 'Fix login', workflowId: makeWorkflow(projectId).id });
  for (const t of [video, code]) {
    const r = makeRun(t.id, projectId, null);
    applyPlanTitle(one<RunRow>('SELECT * FROM runs WHERE id = ?', r.id)!, plan);
  }
  const titleOf = (id: number) => one<{ title: string }>('SELECT title FROM tasks WHERE id = ?', id)!.title;
  assert.deepEqual([titleOf(video.id), titleOf(code.id)], ['Ship faster with Friday', 'Fix login']);
});

test('each status word comes from the task, its latest run and its open gate', () => {
  const t = (status: string) => ({ status });
  const gate = (stage_index: number) => ({ kind: 'gate', stage_index });
  assert.deepEqual(
    [
      statusWord(t('backlog'), null, null),
      statusWord(t('running'), { status: 'running', stage_index: 0 }, null),
      statusWord(t('running'), { status: 'waiting', stage_index: 0 }, gate(0)),
      statusWord(t('running'), { status: 'running', stage_index: 1 }, null),
      statusWord(t('running'), { status: 'waiting', stage_index: 1 }, gate(1)),
      statusWord(t('review'), { status: 'done', stage_index: 1 }, null),
      statusWord(t('done'), { status: 'done', stage_index: 1 }, null),
      statusWord(t('running'), { status: 'failed', stage_index: 1 }, null),
    ],
    ['storyboarding', 'storyboarding', 'storyboard_ready', 'producing', 'cut_ready', 'done', 'done', 'failed'],
  );
});

test('GET lists video tasks newest first with their word and the first still of the latest cut', async () => {
  const older = makeTask(projectId, { title: 'Older', workflowId: videoWorkflow });
  const newer = makeTask(projectId, { title: 'Newer', workflowId: videoWorkflow });
  makeTask(projectId, { title: 'Code task', workflowId: makeWorkflow(projectId).id });
  const run = makeRun(newer.id, projectId, null, { status: 'waiting', stageIndex: 1 });
  makeQuestion(newer.id, run.id, { stageId: 'produce', stageIndex: 1 });
  const still = attachments.save({
    filename: 's.png',
    mediaType: 'image/png',
    data: Buffer.from('still'),
    ownerKind: 'task',
    ownerId: newer.id,
    kind: 'evidence',
    userId: ownerId,
  });
  insert('evidence_sets', {
    task_id: newer.id,
    run_id: run.id,
    stage_id: 'produce',
    status: 'passed',
    flow: 'cut',
    manifest: JSON.stringify({
      steps: [{ name: 'scene 01', at: 0, status: 'passed', error: null, attachment_id: still.id }],
    }),
    created_at: nowIso(),
  });

  await withApp(ownerId, videosRouter, async base => {
    const cards = (await (await fetch(`${base}/api/projects/${projectId}/videos`)).json()) as VideoCard[];
    assert.deepEqual(
      cards.map(c => [c.task_id, c.title, c.status, c.status_label, c.still_attachment_id]),
      [
        [newer.id, 'Newer', 'cut_ready', 'Cut ready for you', still.id],
        [older.id, 'Older', 'storyboarding', 'Storyboarding', null],
      ],
    );
  });
});

test('video tasks are off the board but stay under Waiting on you on the dashboard', async () => {
  const video = makeTask(projectId, { title: 'A video', workflowId: videoWorkflow });
  const code = makeTask(projectId, { title: 'Code', workflowId: makeWorkflow(projectId).id });
  const run = makeRun(video.id, projectId, null, { status: 'waiting' });
  makeQuestion(video.id, run.id);

  await withApp(ownerId, tasksRouter, async base => {
    const board = (await (await fetch(`${base}/api/projects/${projectId}/board`)).json()) as BoardData;
    assert.deepEqual(
      board.tasks.map(t => t.id),
      [code.id],
    );
    assert.deepEqual(board.questions, []);
    assert.deepEqual(board.activeRuns, []);
  });
  const waiting = getDashboard({ id: ownerId, role: 'owner' }).waiting.filter(w => w.project_id === projectId);
  assert.deepEqual(
    waiting.map(w => w.task_id),
    [video.id],
  );
});
