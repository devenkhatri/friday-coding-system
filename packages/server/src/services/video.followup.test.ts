import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { one, run as exec } from '../db.js';
import type { ClaudeResult } from './claude.js';
import { SEED_WORKFLOWS_DIR } from '../env.js';
import { workflowFromYaml, type WorkflowDef } from '../workflow-schema.js';
import * as runner from './runner.js';
import * as taskChat from './taskChat.js';
import * as docs from './docs.js';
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
} from '../test/fixtures.js';

// After the cut (docs/video-plan.md, Sub-project 2, "Follow-ups"): a change on a
// finished video task is a follow-up that keeps the video target, re-renders,
// and ends with the cut as evidence; and the task box says so, without offering
// the flow re-record a video has nothing for.

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));
vi.mock('./gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: async () => 'existing',
  branchExists: async () => true,
  hasRemote: async () => false,
}));

const VIDEO = workflowFromYaml(fs.readFileSync(path.join(SEED_WORKFLOWS_DIR, 'video.yaml'), 'utf8'));
const scratch: string[] = [];
let projectId = 0;
let ownerId = 0;

function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  scratch.push(d);
  return d;
}

// A task whose last run finished: a video one in the video workspace, or a
// code one, each with its worktree still on disk.
function finishedTask(def: WorkflowDef, role: 'video' | null) {
  const repo = makeRepo(projectId, { name: role ? 'Video workspace' : 'web', path: tmp('repo-'), role });
  const wf = makeWorkflow(projectId, { name: def.name, definition: def });
  const task = makeTask(projectId, { title: 'Launch video', workflowId: wf.id, status: 'review', createdBy: ownerId });
  const run = makeRun(task.id, projectId, repo.id, {
    workflowId: wf.id,
    workflowName: def.name,
    workflowDef: def,
    status: 'done',
    worktree: tmp('wt-'),
    finishedAt: new Date().toISOString(),
  });
  return { task, run };
}

function deferred<T>(): Promise<T> {
  return new Promise<T>(() => {});
}

beforeEach(() => {
  runClaude.mockReset();
  runClaude.mockReturnValue({ promise: deferred<ClaudeResult>(), cancel: vi.fn() });
  ownerId = makeOwner({ name: 'Jwal' }).id;
  projectId = makeProject({ owner: ownerId }).id;
});

afterEach(() => {
  docs.removeAllForProject(projectId);
  cleanupProject(projectId);
  for (const d of scratch.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const followUpDef = (taskId: number): WorkflowDef =>
  JSON.parse(
    one<{ workflow_def: string }>(
      `SELECT workflow_def FROM runs WHERE task_id = ? AND workflow_name = 'Follow-up'`,
      taskId,
    )!.workflow_def,
  );

test('a follow-up on a video keeps the target, gets Produce budget, re-renders, and reads the kit and the storyboard', async () => {
  docs.createBrandNotes(projectId, null);
  const { task, run } = finishedTask(VIDEO, 'video');
  makeQuestion(task.id, run.id, { fullText: 'Headline: Meet Friday', answer: 'Approve and continue' });

  await runner.requestFollowUp(task.id, ownerId, 'Swap the music for something brighter');
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));

  const def = followUpDef(task.id);
  const revise = def.stages[0];
  const prompt = String(runClaude.mock.calls[0][0].prompt);
  assert.deepEqual(
    {
      target: def.target,
      pr: def.finalize.pr,
      budget: [revise.maxTurns, revise.timeoutMin, revise.rung],
      rerenders:
        /npm run render/.test(revise.prompt) && /"dir": "out", "manifest": "manifest.json"/.test(revise.prompt),
      asked: /Swap the music for something brighter/.test(revise.prompt),
      brandKit: /## Brand kit/.test(prompt),
      storyboard: /## Approved storyboard\nHeadline: Meet Friday/.test(prompt),
      cutFolder: /never render into another folder/i.test(revise.prompt) && /## The cut/.test(prompt),
    },
    {
      target: 'video',
      pr: 'skip',
      budget: [120, 60, 'build'],
      rerenders: true,
      asked: true,
      brandKit: true,
      storyboard: true,
      cutFolder: true,
    },
  );
});

test('a follow-up on a code task is unchanged: no target, no render, the usual budget', async () => {
  const { task } = finishedTask(defaultWorkflowDef('Feature'), null);

  await runner.requestFollowUp(task.id, ownerId, 'Rename the CSV column');
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));

  const def = followUpDef(task.id);
  assert.deepEqual(
    {
      target: def.target,
      budget: [def.stages[0].maxTurns, def.stages[0].timeoutMin],
      render: /npm run render/.test(def.stages[0].prompt),
      brandKit: /## Brand kit/.test(String(runClaude.mock.calls[0][0].prompt)),
    },
    { target: undefined, budget: [60, 20], render: false, brandKit: false },
  );
});

test('the box on a finished video task says a new cut is rendered, and never offers the flow re-record', () => {
  const { task, run } = finishedTask(VIDEO, 'video');
  exec(
    `INSERT INTO evidence_sets (task_id, run_id, stage_id, round, status, flow, target, video_attachment_id, manifest, summary, started_at, finished_at, created_at)
     VALUES (?, ?, 'produce', NULL, 'passed', 'Meet Friday', NULL, NULL, '{}', NULL, NULL, NULL, datetime('now'))`,
    task.id,
    run.id,
  );

  const state = taskChat.composerState(task.id);
  assert.deepEqual(
    { action: state.action, target: state.target, reverify: state.reverify, helper: state.helper },
    {
      action: 'change',
      target: 'video',
      reverify: false,
      helper: 'A new cut on the same branch. Re-rendered once the change lands.',
    },
  );
});

test('every box state names its target: code for a code task, and before any run from the workflow alone', () => {
  const { task } = finishedTask(defaultWorkflowDef('Feature'), null);
  assert.equal(taskChat.composerState(task.id).target, 'code');

  const wf = makeWorkflow(projectId, { name: 'Video', definition: VIDEO });
  const fresh = makeTask(projectId, { title: 'Next video', workflowId: wf.id });
  const state = taskChat.composerState(fresh.id);
  assert.deepEqual({ action: state.action, target: state.target }, { action: 'spec', target: 'video' });
});

test('a follow-up echoes what the person typed into the revise stage chat, once, under their name', async () => {
  const { task } = finishedTask(VIDEO, 'video');

  await runner.requestFollowUp(task.id, ownerId, 'Swap the music for something brighter');
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));

  const runId = one<{ id: number }>(
    `SELECT id FROM runs WHERE task_id = ? AND workflow_name = 'Follow-up'`,
    task.id,
  )!.id;
  const said = runner.readRunEvents(runId).filter(e => e.type === 'human');
  assert.equal(said.length, 1);
  assert.deepEqual(
    { text: said[0].text, who: said[0].who, stage: said[0].stage },
    { text: 'Swap the music for something brighter', who: 'Jwal', stage: 'revise' },
  );
});
