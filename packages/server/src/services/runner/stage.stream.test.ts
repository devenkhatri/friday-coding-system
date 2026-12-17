import { test, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RunEventMessage } from '@friday/shared';
import { bus } from '../../sse.js';
import { ensureDirs } from '../../env.js';
import type { WorkflowDef, StageDef } from '../../workflow-schema.js';
import { makeOwner, makeProject, makeRepo, makeTask, makeRun } from '../../test/fixtures.js';
import { readRunEvents } from './events.js';
import { runStage } from './stage.js';

// docs/task-chat-plan.md step 1: this drives a REAL runClaude against the fake
// CLI (fake-claude.mjs), not a mocked one - the only way to prove the whole
// pipe holds together end to end: --include-partial-messages actually reaches
// the CLI, claude.ts's processLine turns the deltas and the tool result into
// events, stage.ts's DeltaCoalescer merges the deltas and marks them
// transient, and emitRunEvent honours that flag. Every other stage test in
// this package mocks claude.js (see stage.test.ts) because it is testing
// stage.ts's own logic, not the wire underneath it.

process.env.FRIDAY_FAKE_CLAUDE = fileURLToPath(new URL('../../test/fake-claude.mjs', import.meta.url));
// This test writes a run's transcript for real (readRunEvents/emitRunEvent),
// unlike the mocked stage tests beside it - RUNS_DIR has to exist before that
// first write, and nothing else in this file's own module graph is guaranteed
// to have created it yet (see runner.apiError.test.ts for the same pattern).
ensureDirs();

function stageDef(): StageDef {
  return {
    id: 'implement',
    title: 'Implement',
    model: 'sonnet',
    permissionMode: 'acceptEdits',
    allowedTools: [],
    gate: 'auto',
    retry: 0,
    maxTurns: 20,
    timeoutMin: 5,
    // The fake CLI's hooks (see fake-claude.mjs): a tool_use/tool_result pair
    // before the reply, then the reply is exactly the text between <<REPLY>>
    // and <<END_REPLY>> - cut there rather than running to the end of the
    // compiled prompt, whose own boilerplate (after this stage's own
    // instructions) contains literal example FRIDAY_QUESTION/FRIDAY_STAGE_RESULT
    // lines that would otherwise be swept into the reply too.
    // <<EXIT_AFTER_REPLY>> makes the fake process exit right after answering,
    // rather than sitting on its still-open stdin the way a real steerable
    // stage worker does until something explicitly ends it - this test never
    // gets a handle of its own to do that with.
    prompt:
      '<<TOOL_RESULT_OK>><<EXIT_AFTER_REPLY>><<REPLY>>FRIDAY_STAGE_RESULT {"status":"done","summary":"streamed it"}<<END_REPLY>>',
  };
}

function workflowOf(stage: StageDef): WorkflowDef {
  return {
    name: 'Feature',
    description: '',
    stages: [stage],
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
  };
}

let worktrees: string[] = [];

// On Windows the fake CLI's process handle can outlive the exit event by a
// few milliseconds, holding its cwd (this worktree) locked just long enough
// for an immediate rmSync to fail with EBUSY - retry briefly rather than
// flake.
afterEach(async () => {
  for (const dir of worktrees) {
    for (let attempt = 0; ; attempt++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        break;
      } catch (err) {
        if (attempt >= 9) throw err;
        await new Promise(r => setTimeout(r, 100));
      }
    }
  }
  worktrees = [];
});

test('a stage worker streams its text token by token: the run file keeps only the settled events, and the SSE bus sees the deltas live', async () => {
  const stage = stageDef();
  const wf = workflowOf(stage);
  const ownerId = makeOwner().id;
  const projectId = makeProject({ owner: ownerId }).id;
  const repoId = makeRepo(projectId).id;
  const task = makeTask(projectId, { title: 'Stream the reply', status: 'running', createdBy: ownerId });
  const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-stream-'));
  worktrees.push(worktree);
  const run = makeRun(task.id, projectId, repoId, {
    workflowName: wf.name,
    workflowDef: wf,
    status: 'running',
    stageIndex: 0,
    worktree,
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

  const busDeltas: RunEventMessage['event'][] = [];
  const onRunEvent = (msg: RunEventMessage) => {
    if (msg.run_id === run.id && msg.event.type === 'text_delta') busDeltas.push(msg.event);
  };
  bus.on('run_event', onRunEvent);
  let outcome;
  try {
    outcome = await runStage(run.id, wf, 0, null);
  } finally {
    bus.off('run_event', onRunEvent);
  }
  assert.equal(outcome.outcome, 'done');

  const fileEvents = readRunEvents(run.id);
  assert.ok(
    fileEvents.some(e => e.type === 'text'),
    'the settled text event reached the run file',
  );
  assert.ok(
    fileEvents.some(e => e.type === 'tool_result'),
    'the tool_result event reached the run file',
  );
  assert.equal(
    fileEvents.filter(e => e.type === 'text_delta').length,
    0,
    'text_delta is transient: it must never land in the run file',
  );

  assert.ok(busDeltas.length > 0, 'the SSE bus saw at least one text_delta live');
  assert.ok(
    busDeltas.every(e => e.stage === stage.id),
    'every text_delta on the bus carries its stage',
  );
}, 30_000);
