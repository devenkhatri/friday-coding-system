import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { one } from '../../db.js';
import type { TaskRow } from '../../db/rows.js';
import { slug, str } from '../../util.js';
import * as docs from '../docs.js';
import type { WorkflowDef, StageDef } from '../../workflow-schema.js';
import { makeOwner, makeProject, makeRepo, makeTask, makeRun, mockClaude } from '../../test/fixtures.js';
import { workspaceDir } from './workspace.js';
import { getRun, getStages } from './state.js';
import { readRunEvents } from './events.js';
import { runStage } from './stage.js';

// runStage() is the one place a stage's agent is actually launched
// (docs/product-tasks-plan.md, Phase 2c): for a project-scope run it has to
// launch in the task workspace rather than one repository's worktree, hand the
// CLI every worktree the workspace holds as an --add-dir, parse "repos" off a
// finished stage's result, and import that stage's report file as a task doc.
// These tests drive runStage() directly against a mocked claude.js, the same
// way runner.test.ts drives the full run through a mocked claude.js and
// gitops.js - workspaceLayout() (unlike openWorkspace()) never touches git, so
// nothing here needs a real repository on disk.

const runClaude = mockClaude();
vi.mock('../claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
}));

function fakeHandle(resultText: string) {
  return {
    pid: 4242,
    outFile: '',
    promise: Promise.resolve({ ok: true, resultText, sessionId: 's1', costUsd: 0 }),
    cancel: vi.fn(),
    send: vi.fn(() => false),
    interrupt: vi.fn(() => false),
    endInput: vi.fn(),
    extendTimeout: vi.fn(),
  };
}

const stageDef = (id: string, title: string): StageDef => ({
  id,
  title,
  model: 'sonnet',
  permissionMode: 'acceptEdits',
  allowedTools: [],
  gate: 'human',
  retry: 0,
  maxTurns: 40,
  timeoutMin: 25,
  prompt: 'audit the product',
  scope: 'project',
});

function workflowOf(stage: StageDef): WorkflowDef {
  return {
    name: 'Cross-repo',
    description: '',
    stages: [stage],
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
  };
}

let workspaceDirs: string[] = [];

beforeEach(() => {
  runClaude.mockReset();
  workspaceDirs = [];
});

afterEach(() => {
  for (const dir of workspaceDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// Sets up a project-scope run of one stage on a fresh project with two
// repositories, and returns everything a test needs to drive and inspect it.
function setUp(taskTitle: string, stage: StageDef) {
  const ownerId = makeOwner().id;
  const projectId = makeProject({ owner: ownerId }).id;
  const backend = makeRepo(projectId, { name: 'backend', role: 'backend' });
  const web = makeRepo(projectId, { name: 'web', role: 'web' });
  const task = makeTask(projectId, { title: taskTitle, status: 'running', createdBy: ownerId });
  const taskRow = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', task.id)!;
  const wsDir = workspaceDir(taskRow);
  workspaceDirs.push(wsDir);
  const wf = workflowOf(stage);
  const run = makeRun(task.id, projectId, null, {
    scope: 'project',
    workspace: wsDir,
    workflowName: wf.name,
    workflowDef: wf,
    status: 'running',
    stageIndex: 0,
    stages: [
      {
        id: stage.id,
        title: stage.title,
        status: 'pending',
        summary: '',
        session_id: null,
        attempts: 0,
        model: stage.model,
      },
    ],
    startedBy: ownerId,
  });
  return { projectId, backend, web, task, wsDir, wf, run };
}

test('a project-scope stage launches with the task workspace as cwd and every worktree named as an --add-dir', async () => {
  const { backend, web, wsDir, wf, run } = setUp('Cross-repo change', stageDef('scope', 'Scope'));

  let captured: any = null;
  runClaude.mockImplementation((opts: unknown) => {
    captured = opts;
    return fakeHandle('FRIDAY_STAGE_RESULT {"status":"done","summary":"scoped the change"}');
  });

  const outcome = await runStage(run.id, wf, 0, null);

  assert.equal(outcome.outcome, 'done');
  assert.ok(captured, 'runClaude was called');
  assert.equal(captured.cwd, wsDir, "the stage's cwd is the task workspace, not any one repository's worktree");
  const backendWt = path.join(wsDir, slug('backend'));
  const webWt = path.join(wsDir, slug('web'));
  assert.deepEqual(new Set(captured.addDirs), new Set([backendWt, webWt]));
  assert.ok(captured.settingsFile, 'a worktree-guard settings file was built for the workspace');
  assert.ok(
    fs.existsSync(path.join(wsDir, '.friday', 'out')),
    "the workspace's report directory exists before the agent's first turn",
  );
  assert.equal(backend.name, 'backend');
  assert.equal(web.name, 'web');
});

test('a finished project-scope stage resolves "repos" to ids and imports its report file as a task doc', async () => {
  const { projectId, backend, web, wsDir, wf, run } = setUp('Add an invoices export', stageDef('scope', 'Scope'));

  // Stands in for what the agent's own Write tool would have left behind: a
  // report at the fixed path this stage's prompt names, read back once the
  // agent's mocked turn "finishes".
  fs.mkdirSync(path.join(wsDir, '.friday', 'out'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.friday', 'out', 'scope.md'), '# Audit\n\nEvery endpoint web and mobile call.\n');

  runClaude.mockImplementation(() =>
    fakeHandle(
      'FRIDAY_STAGE_RESULT {"status":"done","summary":"scoped the change","repos":["backend","web","not-a-real-repo"]}',
    ),
  );

  const outcome = await runStage(run.id, wf, 0, null);

  assert.deepEqual(new Set(outcome.repos), new Set([backend.id, web.id]), 'the unknown name was dropped');

  const stages = getStages(getRun(run.id)!);
  const reportDocId = stages[0].report_doc_id;
  assert.ok(reportDocId, 'report_doc_id was recorded on the stage state');
  const doc = docs.get(reportDocId);
  assert.ok(doc, 'the doc exists');
  assert.equal(doc.project_id, projectId);
  assert.equal(doc.title, 'Scope: Add an invoices export');
  assert.equal(docs.readText(doc), '# Audit\n\nEvery endpoint web and mobile call.\n');

  const events = readRunEvents(run.id);
  assert.ok(
    events.some(e => e.type === 'note' && /saved as a document on the ticket/.test(str(e.text))),
    'a note event announced the saved report',
  );
});

test('a finished project-scope stage with no report file leaves report_doc_id null and carries no repos when the result named none', async () => {
  const { run, wf } = setUp('Fix a typo on the login page', stageDef('scope', 'Scope'));

  runClaude.mockImplementation(() => fakeHandle('FRIDAY_STAGE_RESULT {"status":"done","summary":"nothing to change"}'));

  const outcome = await runStage(run.id, wf, 0, null);

  assert.equal(outcome.repos, undefined, 'no "repos" in the result means the outcome carries none at all');
  const stages = getStages(getRun(run.id)!);
  assert.equal(stages[0].report_doc_id, null);
});

// Task #140: the review card's "Create the follow-up task" reads the stage
// state, so what the result said has to survive onto the row.
test('a finished stage records the follow-up task its result proposed', async () => {
  const { run, wf } = setUp('Why is the board slow to open?', stageDef('report', 'Report'));

  runClaude.mockImplementation(() =>
    fakeHandle(
      'FRIDAY_STAGE_RESULT {"status":"done","summary":"the board refetches every card",' +
        '"proposed_task":{"title":"Batch the board refetch","description":"One query per card; batch them."}}',
    ),
  );

  await runStage(run.id, wf, 0, null);

  const stages = getStages(getRun(run.id)!);
  assert.deepEqual(stages[0].proposed_task, {
    title: 'Batch the board refetch',
    description: 'One query per card; batch them.',
  });
});

test('a finished stage that proposes no follow-up clears what an earlier attempt left', async () => {
  const { run, wf } = setUp('Why is the board slow to open?', stageDef('report', 'Report'));

  runClaude.mockImplementation(() =>
    fakeHandle('FRIDAY_STAGE_RESULT {"status":"done","summary":"nothing worth doing about it"}'),
  );

  await runStage(run.id, wf, 0, null);

  const stages = getStages(getRun(run.id)!);
  assert.equal(stages[0].proposed_task, null);
});
