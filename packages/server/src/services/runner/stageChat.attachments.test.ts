import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, run as dbRun } from '../../db.js';
import type { ClaudeResult } from '../claude.js';
import * as attachments from '../attachments.js';
import * as runner from '../runner.js';
import type { WorkflowDef, StageDef } from '../../workflow-schema.js';
import { makeProject, makeRepo, makeTask, makeWorkflow, makeRun, mockClaude } from '../../test/fixtures.js';
import { readRunEvents } from './events.js';
import type { StageState } from './state.js';

// Task #141: a stage's box attaches files the way the pre-run composer does, and
// what it attaches has to reach the agent that stage is talking to - named after
// the words on stdin, or as part of a resumed session's turn - and then stop
// being offered by the box. The deliveries themselves are stageChat.test.ts's.

const runClaude = mockClaude();
vi.mock('../claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: vi.fn(),
}));

vi.mock('../gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: async () => 'created',
  branchExists: async () => true,
}));

vi.mock('./finalize.js', () => ({ finalize: vi.fn(async () => {}) }));

const stage = (id: string, title: string): StageDef => ({
  id,
  title,
  model: 'sonnet',
  permissionMode: 'acceptEdits',
  allowedTools: [],
  gate: 'auto',
  retry: 0,
  maxTurns: 40,
  timeoutMin: 30,
  prompt: `do ${id}`,
});

function workflowDef(): WorkflowDef {
  return {
    name: 'Feature',
    description: '',
    stages: [stage('plan', 'Plan'), stage('implement', 'Implement'), stage('verify', 'Verify')],
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
  };
}

function stageState(id: string, patch: Partial<StageState> = {}): StageState {
  return { id, title: id, status: 'pending', summary: '', session_id: null, attempts: 0, model: 'sonnet', ...patch };
}

// A process that stays alive until the test ends, so the stage keeps a live
// stdin to write to.
function liveHandle(sessionId: string) {
  let settle!: (r: ClaudeResult) => void;
  const promise = new Promise<ClaudeResult>(r => {
    settle = r;
  });
  return {
    pid: 4242,
    promise,
    cancel: vi.fn(() => settle({ ok: false, sessionId, costUsd: 0, error: 'canceled' })),
    send: vi.fn((_text: string) => true),
    interrupt: vi.fn(() => true),
    endInput: vi.fn(),
    extendTimeout: vi.fn(),
  };
}

function setUp() {
  const projectId = makeProject({ dir: 'x' }).id;
  const repoId = makeRepo(projectId).id;
  const taskId = makeTask(projectId, { title: 'Add the thing' }).id;
  const workflowId = makeWorkflow(projectId, { definition: workflowDef() }).id;
  return { taskId, projectId, workflowId, repoId };
}

function staged(taskId: number, filename = 'diff.png') {
  return attachments.save({
    data: Buffer.from(`fake-png-${filename}-${Date.now()}`),
    filename,
    mediaType: 'image/png',
    ownerKind: 'task',
    ownerId: taskId,
    userId: 7,
  });
}

const sentAt = (id: number) =>
  one<{ sent_at: string | null; message_id: number | null }>(
    'SELECT sent_at, message_id FROM attachments WHERE id = ?',
    id,
  )!;

beforeEach(() => {
  runClaude.mockReset();
  for (const t of ['questions', 'runs', 'tasks', 'run_messages', 'run_interventions', 'attachments'])
    dbRun(`DELETE FROM ${t}`);
});

test('a live stage is told where the attached file is, after the words', async () => {
  const { taskId, workflowId, repoId } = setUp();
  const plan = liveHandle('plan-session');
  runClaude.mockReturnValueOnce(plan);
  const run = runner.startTask(taskId, workflowId, repoId, 7);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));
  const file = staged(taskId);

  const result = await runner.sayToStage(run.id, 'plan', 'this is what I see', 7, [file.id]);

  assert.equal(result.delivery, 'now');
  const messageId = result.message_id;
  assert.ok(messageId, 'the message is on the record');
  const sent = String(plan.send.mock.calls[0][0]);
  assert.match(sent, /this is what I see[\s\S]*## Attached files[\s\S]*diff\.png \(image\/png\)/);
  const worktree = one<{ worktree: string }>('SELECT worktree FROM runs WHERE id = ?', run.id)!.worktree;
  assert.ok(fs.existsSync(path.join(worktree, '.friday', 'attachments', 'diff.png')), 'the file is on disk to read');

  // The stored words and the chat's bubble stay what the person typed; the
  // files ride beside them.
  assert.equal(
    one<{ body: string }>('SELECT body FROM run_messages WHERE id = ?', messageId)!.body,
    'this is what I see',
  );
  const human = readRunEvents(run.id).find(e => e.type === 'human')!;
  assert.equal(human.text, 'this is what I see');
  assert.deepEqual(human.attachments, [{ id: file.id, filename: 'diff.png', media_type: 'image/png' }]);

  assert.ok(sentAt(file.id).sent_at, 'the box stops offering it');
  assert.equal(sentAt(file.id).message_id, messageId);
});

test('a revise carries the attached file in the resumed turn', async () => {
  const { taskId, projectId, repoId } = setUp();
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-wt-'));
  const run = makeRun(taskId, projectId, repoId, {
    workflowDef: workflowDef(),
    status: 'waiting',
    stageIndex: 0,
    worktree,
    stages: [
      stageState('plan', { status: 'done', session_id: 'plan-session' }),
      stageState('implement'),
      stageState('verify'),
    ],
  });
  runClaude.mockReturnValueOnce(liveHandle('plan-session'));
  const file = staged(taskId, 'spec.png');

  const result = await runner.sayToStage(run.id, 'plan', 'plan it like this', 7, [file.id]);

  assert.equal(result.delivery, 'revise');
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));
  const opts = runClaude.mock.calls[0][0] as { resume: string | null; prompt: string };
  assert.equal(opts.resume, 'plan-session');
  assert.match(opts.prompt, /^plan it like this\n\n## Attached files\n[\s\S]*spec\.png/);
  const event = readRunEvents(run.id).find(e => e.type === 'stage_revised')!;
  assert.equal(event.text, 'plan it like this');
  assert.deepEqual(event.attachments, [{ id: file.id, filename: 'spec.png', media_type: 'image/png' }]);
  assert.ok(sentAt(file.id).sent_at);
  fs.rmSync(worktree, { recursive: true, force: true });
});

test('a held message keeps its files for the stage it waits for', async () => {
  const { taskId, projectId, repoId } = setUp();
  const run = makeRun(taskId, projectId, repoId, {
    workflowDef: workflowDef(),
    status: 'running',
    stageIndex: 0,
    stages: [stageState('plan', { status: 'running' }), stageState('implement'), stageState('verify')],
  });
  const file = staged(taskId);

  const result = await runner.sayToStage(run.id, 'verify', 'check this one', 7, [file.id]);

  assert.equal(result.delivery, 'held');
  const held = readRunEvents(run.id).find(e => e.type === 'stage_held')!;
  assert.deepEqual(held.attachments, [{ id: file.id, filename: 'diff.png', media_type: 'image/png' }]);
  assert.ok(sentAt(file.id).sent_at);
});

test('a file from another task is refused, and nothing is said', async () => {
  const { taskId, projectId, repoId } = setUp();
  const other = makeTask(projectId, { title: 'Something else' }).id;
  const run = makeRun(taskId, projectId, repoId, {
    workflowDef: workflowDef(),
    status: 'running',
    stageIndex: 0,
    stages: [stageState('plan', { status: 'running' }), stageState('implement'), stageState('verify')],
  });
  const foreign = staged(other);

  await assert.rejects(
    () => runner.sayToStage(run.id, 'verify', 'check this one', 7, [foreign.id]),
    /is not one of this task's files/,
  );
  assert.equal(one<{ n: number }>('SELECT COUNT(*) n FROM run_interventions WHERE run_id = ?', run.id)!.n, 0);
  assert.equal(sentAt(foreign.id).sent_at, null);
});
