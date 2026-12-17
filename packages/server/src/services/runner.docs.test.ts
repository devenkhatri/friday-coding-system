import { test, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { insert } from '../db.js';
import { contextBlocks } from './runner/prompts.js';
import { getRun, getStages } from './runner/state.js';
import * as docs from './docs.js';
import * as taskUpdates from './taskUpdates.js';
import type { WorkflowDef } from '../workflow-schema.js';
import { makeOwner, makeProject, makeRepo, makeTask, makeRun, makeComment, cleanupProject } from '../test/fixtures.js';

// The referenced-documents section reads straight off contextBlocks, by run id
// rather than through a whole stage prompt.
function contextBlocksForTest(runId: number, stageId = '', texts: string[] = []): string[] {
  const run = getRun(runId)!;
  return contextBlocks(run, getStages(run), run.branch, stageId, { texts });
}

// The spec, a team instruction, an open update or a stage's own instructions can
// name a document with @doc:<slug>. The run stages each one once under
// .friday/docs in the worktree and tells the agent where it is and what it is.

const stage = (id: string, title: string): any => ({
  id,
  title,
  model: 'sonnet',
  permissionMode: 'acceptEdits',
  allowedTools: [],
  gate: 'auto',
  retry: 1,
  maxTurns: 40,
  timeoutMin: 30,
  prompt: '',
});

const FEATURE: WorkflowDef = {
  name: 'Feature',
  description: '',
  stages: [stage('plan', 'Plan'), stage('implement', 'Implement')],
  finalize: { commit: true, pr: 'auto' },
  reflection: false,
};

let projectId = 0;
let ownerId = 0;
let worktree = '';

function makeDocsRun(description: string): { id: number; taskId: number } {
  const repoId = makeRepo(projectId).id;
  const taskId = makeTask(projectId, {
    title: 'Build the client',
    description,
    status: 'running',
    position: 1000,
    createdBy: ownerId,
  }).id;
  insert('task_repos', { task_id: taskId, repo_id: repoId });
  const run = makeRun(taskId, projectId, repoId, {
    workflowName: FEATURE.name,
    workflowDef: FEATURE,
    status: 'running',
    stageIndex: 1,
    stages: FEATURE.stages.map(s => ({
      id: s.id,
      title: s.title,
      status: 'pending',
      summary: '',
      session_id: null,
      attempts: 0,
      model: s.model,
    })),
    worktree,
    startedBy: ownerId,
  });
  return { id: run.id, taskId };
}

const docsBlock = (blocks: string[]) => blocks.find(b => b.startsWith('## Referenced documents'));
const escapeRe = (s: string) => s.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');

beforeEach(() => {
  ownerId = makeOwner({ name: 'O' }).id;
  projectId = makeProject({ owner: ownerId }).id;
  worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-wt-'));
});

afterEach(() => {
  docs.removeAllForProject(projectId);
  cleanupProject(projectId);
  fs.rmSync(worktree, { recursive: true, force: true });
});

test('a document named in the spec is staged into the worktree and described to the agent', () => {
  docs.createNote(projectId, {
    title: 'API spec',
    description: 'What the API returns',
    content: '# API',
    userId: ownerId,
  });
  const r = makeDocsRun('Build the client described in @doc:api-spec.');

  const block = docsBlock(contextBlocksForTest(r.id));
  assert.ok(block, 'the section is present');
  const dest = path.join(worktree, '.friday', 'docs', 'api-spec.md');
  assert.equal(fs.readFileSync(dest, 'utf8'), '# API');
  assert.match(
    block,
    new RegExp(`^- @doc:api-spec: ${escapeRe(dest)} - API spec - What the API returns \\(text/markdown\\)$`, 'm'),
  );
  assert.match(block, /Open them with the Read tool/);
});

test('a document named in the stage instructions, the spec and an open update is staged once', () => {
  docs.createNote(projectId, { title: 'House style', content: '# Style', userId: ownerId });
  const r = makeDocsRun('Follow @doc:house-style.');
  taskUpdates.addUpdate(r.taskId, 'and keep @doc:house-style in mind for the tests', 'manual', { userId: ownerId });

  const block = docsBlock(contextBlocksForTest(r.id, 'implement', ['Keep to @doc:house-style throughout.']));
  assert.ok(block);
  assert.equal(block.split('\n').filter(l => l.startsWith('- @doc:')).length, 1);
});

test('a document named only in the stage instructions still reaches the agent', () => {
  docs.createNote(projectId, { title: 'Review checklist', content: '- tests', userId: ownerId });
  const r = makeDocsRun('plain spec');
  assert.equal(docsBlock(contextBlocksForTest(r.id, 'implement')), undefined);
  const block = docsBlock(contextBlocksForTest(r.id, 'implement', ['Judge against @doc:review-checklist.']));
  assert.match(block!, /review-checklist\.md/);
});

test('a document named in a team instruction addressed to Friday is staged too', () => {
  docs.createNote(projectId, { title: 'Brand kit', content: 'colours', userId: ownerId });
  const r = makeDocsRun('plain spec');
  makeComment(r.taskId, { userId: ownerId, body: '@friday use @doc:brand-kit for the palette' });
  assert.match(docsBlock(contextBlocksForTest(r.id))!, /brand-kit\.md/);
});

test('the section is absent when nothing is referenced, and an unknown slug is ignored', () => {
  const r = makeDocsRun('Nothing to hand over, not even @doc:missing.');
  assert.equal(docsBlock(contextBlocksForTest(r.id)), undefined);
  assert.equal(fs.existsSync(path.join(worktree, '.friday', 'docs')), false, 'no directory is created for nothing');
});
