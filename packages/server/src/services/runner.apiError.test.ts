import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { one, many, run as dbRun } from '../db.js';
import { ensureDirs } from '../env.js';
import type { WorkflowDef } from '../workflow-schema.js';
import { makeOwner, makeProject, makeRepo, makeTask, makeWorkflow } from '../test/fixtures.js';
import * as runner from './runner.js';
import { getRun, getStages } from './runner/state.js';

// Task #117, as the human met it. A Feature run's Plan stage started on a
// model the installed CLI could not use, and the CLI's only turn was the API
// refusing it: "API Error: 400 Claude Code 2.1.241 does not support this
// model; version 2.1.251 or newer is required...". Friday then showed the
// Plan stage with a green "done" badge, that sentence as the plan, and a
// "Looks good, go ahead" gate to approve it with.
//
// This drives the real runner and the real claude.ts against a real child
// process (fake-claude.mjs's <<API_ERROR>> hook), which replays the exact
// result line Claude Code 2.1.241 wrote for run 171 on 2026-09-08. Only git is
// mocked: the stage's agent is spawned inside the run's worktree, so the mock
// creates that directory instead of checking a branch out into it.

process.env.FRIDAY_FAKE_CLAUDE = fileURLToPath(new URL('../test/fake-claude.mjs', import.meta.url));
ensureDirs();

vi.mock('./gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: async (_repo: string, worktree: string) => {
    fs.mkdirSync(worktree, { recursive: true });
    return 'created';
  },
  branchExists: async () => true,
}));

// The builtin Feature workflow's first two stages, in shape: a human-gated
// "plan" stage (the one gate Friday renders as the Plan card) and an
// auto-gated stage after it, so the test can tell "parked on the plan gate"
// from "the run finished". The prompt is the fake CLI's hook, the way a real
// prompt would land on a model the CLI refuses.
function featureWorkflow(): WorkflowDef {
  return {
    name: 'Feature',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      {
        id: 'plan',
        title: 'Plan',
        model: 'claude-fable-5-1',
        permissionMode: 'default',
        allowedTools: ['Read'],
        gate: 'human',
        retry: 0,
        maxTurns: 40,
        timeoutMin: 25,
        prompt: '<<API_ERROR>>',
      },
      {
        id: 'implement',
        title: 'Implement',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: ['Read', 'Edit'],
        gate: 'auto',
        retry: 0,
        maxTurns: 100,
        timeoutMin: 30,
        prompt: 'implement it',
      },
    ],
  };
}

beforeEach(() => {
  for (const t of ['incidents', 'questions', 'runs', 'tasks', 'task_activity', 'repos', 'workflows', 'projects'])
    dbRun(`DELETE FROM ${t}`);
});

afterEach(() => {
  for (const r of many<{ worktree: string }>('SELECT worktree FROM runs'))
    fs.rmSync(r.worktree, { recursive: true, force: true });
});

test('a Plan turn the API refused is a failed stage, not a plan waiting for approval', async () => {
  const ownerId = makeOwner().id;
  const projectId = makeProject({ owner: ownerId, dir: 'x' }).id;
  const repoId = makeRepo(projectId).id;
  const taskId = makeTask(projectId, { title: 'Add a manual generate evidence action', createdBy: ownerId }).id;
  const workflowId = makeWorkflow(projectId, { name: 'Feature', definition: featureWorkflow() }).id;

  const started = runner.startTask(taskId, workflowId, repoId, ownerId);

  // Either way the run parks on a person: on the plan gate today, on the
  // failure question once this is right. Wait for that, then look at which.
  await vi.waitFor(
    () => assert.equal(one<{ status: string }>('SELECT status FROM runs WHERE id = ?', started.id)!.status, 'waiting'),
    { timeout: 30_000, interval: 200 },
  );

  const stage = getStages(getRun(started.id)!)[0];
  const events = runner.readRunEvents(started.id);
  const questions = many<{ kind: string; question: string; options: string; full_text: string | null }>(
    'SELECT kind, question, options, full_text FROM questions WHERE run_id = ?',
    started.id,
  );
  const gate = questions.find(q => q.kind === 'gate');
  const failure = questions.find(q => q.kind === 'failure');

  assert.equal(
    gate,
    undefined,
    `no plan gate may open on an API error, but the stage is "${stage.status}" and one did, offering to approve: ${gate?.full_text}`,
  );
  assert.equal(
    stage.status,
    'failed',
    `a turn that produced nothing but an API error is not a finished stage (summary: ${stage.summary})`,
  );
  assert.ok(
    !events.some(e => e.type === 'stage_done'),
    'stage_done must not be announced for a stage whose agent never got a turn',
  );
  assert.ok(
    events.some(e => e.type === 'stage_failed'),
    'the stage fails the same way every other failed attempt does (stage_failed on the timeline)',
  );
  assert.ok(failure, 'the run parks on the ordinary "Stage failure" question instead');
  assert.deepEqual(JSON.parse(failure.options), ['Retry stage', 'Abort run']);
  assert.match(failure.question, /does not support this model/, 'the question says what the API said');
  // Same budget every test that drives a real fake-claude child through a
  // service path takes (runner.app.test.ts, improve.timeout.test.ts,
  // stage.appSlot.test.ts): without it vitest's 5s default would kill this
  // test before the waitFor above could ever spend its own 30s, and a loaded
  // box would report "test timed out" instead of the assertions written here.
}, 30_000);
