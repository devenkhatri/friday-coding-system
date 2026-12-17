import { test, vi, beforeEach, afterEach } from 'vitest';
import assert from 'node:assert/strict';
import { insert, one, run as exec } from '../db.js';
import { nowIso } from '../util.js';
import type { ClaudeResult } from './claude.js';
import * as runner from './runner.js';
import type { WorkflowDef } from '../workflow-schema.js';
import {
  makeOwner,
  makeProject,
  makeRepo,
  makeTask,
  makeRun,
  makeWorkflow,
  cleanupProject,
  mockClaude,
} from '../test/fixtures.js';

// Messages steer a stage in flight without rewinding it - a distinct, faster
// path beside run_interventions (see interventions.test.ts). These tests drive
// it through runner.ts's public surface, mocking runClaude the same way
// runner.test.ts does; claude.test.ts separately proves the real interactive
// wire protocol (send/interrupt/replay/swallow) against a fake CLI.

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

vi.mock('./gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: async () => 'created',
  branchExists: async () => true,
}));

function stageDef(id: string, title: string): WorkflowDef['stages'][number] {
  return {
    id,
    title,
    model: 'sonnet',
    permissionMode: 'acceptEdits',
    allowedTools: [],
    gate: 'auto',
    retry: 1,
    maxTurns: 40,
    timeoutMin: 30,
    prompt: `${title.toLowerCase()} it`,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

// A live handle a test controls directly: `send`/`interrupt` report success by
// default, and the deferred promise lets the test decide exactly when the
// stage's attempt settles.
function makeHandle(overrides: Partial<{ send: boolean; interrupt: boolean }> = {}) {
  const inFlight = deferred<ClaudeResult>();
  return {
    pid: 4242,
    promise: inFlight.promise,
    resolve: inFlight.resolve,
    cancel: vi.fn(),
    send: vi.fn((_text: string) => overrides.send ?? true),
    interrupt: vi.fn(() => overrides.interrupt ?? true),
    extendTimeout: vi.fn((_addMs: number, _capMs: number) => {}),
  };
}

let projectId = 0;
let ownerId = 0;
let repoId = 0;

function newWorkflow(): number {
  const def: WorkflowDef = {
    name: 'Feature',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      {
        id: 'implement',
        title: 'Implement',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: [],
        gate: 'auto',
        retry: 1,
        maxTurns: 40,
        timeoutMin: 30,
        prompt: 'implement it',
      },
    ],
  };
  return makeWorkflow(projectId, { definition: def }).id;
}

// A run row with no process ever spawned for it, so no live handle is ever
// registered - the state sendToRun sees for a task between attempts or before
// its first stage has started.
function makeUnattendedRun(): { id: number; taskId: number } {
  const def: WorkflowDef = {
    name: 'Feature',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      {
        id: 'implement',
        title: 'Implement',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: [],
        gate: 'auto',
        retry: 1,
        maxTurns: 40,
        timeoutMin: 30,
        prompt: '',
      },
    ],
  };
  const taskId = makeTask(projectId).id;
  return makeRun(taskId, projectId, repoId, {
    workflowName: def.name,
    workflowDef: def,
    status: 'running',
    stages: [
      {
        id: 'implement',
        title: 'Implement',
        status: 'running',
        summary: '',
        session_id: null,
        attempts: 0,
        model: 'sonnet',
      },
    ],
    startedBy: ownerId,
  });
}

async function startWithHandle(handle: ReturnType<typeof makeHandle>): Promise<{ id: number; task_id: number }> {
  const taskId = makeTask(projectId).id;
  const workflowId = newWorkflow();
  runClaude.mockReturnValueOnce(handle);
  const started = runner.startTask(taskId, workflowId, repoId, ownerId);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1, 'the stage has started its agent process'));
  return started;
}

beforeEach(() => {
  runClaude.mockReset();
  ownerId = makeOwner({ name: 'Jane' }).id;
  projectId = makeProject({ owner: ownerId }).id;
  repoId = makeRepo(projectId).id;
});
afterEach(() => cleanupProject(projectId));

test('a message to a live stage is framed as specified and written to its stdin', async () => {
  const handle = makeHandle();
  const started = await startWithHandle(handle);

  const res = runner.sendToRun(started.id, 'Also add a CSV export button', { userId: ownerId, who: 'Jane' });

  assert.equal(res.delivered, 'now');
  assert.equal(typeof res.message_id, 'number');
  assert.equal(handle.send.mock.calls.length, 1);
  assert.equal(handle.interrupt.mock.calls.length, 0, '"now" mode never interrupts');
  const framed = handle.send.mock.calls[0][0];
  assert.match(framed, /^## Message from Jane, sent while you are working/);
  assert.match(framed, /Also add a CSV export button/);
  assert.match(framed, /Do not restart the stage/);
  assert.match(framed, /Still end the stage with FRIDAY_STAGE_RESULT/);

  const row = one<any>('SELECT * FROM run_messages WHERE run_id = ?', started.id)!;
  assert.equal(row.status, 'sent');
  assert.equal(row.mode, 'now');
  assert.equal(row.role, 'implementer');
  assert.ok(row.sent_at);

  const events = runner.readRunEvents(started.id);
  assert.ok(events.some((e: any) => e.type === 'human' && e.who === 'Jane' && e.mode === 'now'));
  // docs/task-chat-plan.md: a stage's own chat tab reads its slice of the
  // stream, so every event it shows - a human message included - has to name
  // its stage. run_messages stores stage_index; this is the mapped stage id.
  const human = events.find((e: any) => e.type === 'human');
  assert.equal(human?.stage, 'implement', "the human event carries the stage's id, not its index");
});

test('a message with no live handle queues as pending and reports stage-boundary', () => {
  const { id: runId } = makeUnattendedRun();

  const res = runner.sendToRun(runId, 'Please also handle the empty state', { userId: ownerId, who: 'Jane' });

  assert.equal(res.delivered, 'stage-boundary');
  const row = one<any>('SELECT * FROM run_messages WHERE id = ?', res.message_id)!;
  assert.equal(row.run_id, runId);
  assert.equal(
    row.status,
    'pending',
    'no live handle exists yet, so it waits for the stage to settle rather than failing',
  );
  assert.match(row.body, /empty state/);
  // Not folded into an intervention yet - that happens when this attempt
  // settles (see expireRunMessages), not synchronously on send.
  assert.equal(one<any>('SELECT * FROM run_interventions WHERE run_id = ?', runId), null);
});

test('a message whose stdin write fails is marked failed and falls back to an intervention', async () => {
  const handle = makeHandle({ send: false });
  const started = await startWithHandle(handle);

  const res = runner.sendToRun(started.id, 'Also handle pagination', { userId: ownerId, who: 'Jane' });

  assert.equal(res.delivered, 'stage-boundary');
  assert.equal(res.message_id, one<any>('SELECT * FROM run_messages WHERE run_id = ?', started.id)!.id);
  const row = one<any>('SELECT * FROM run_messages WHERE run_id = ?', started.id)!;
  assert.equal(row.status, 'failed');
  const iv = one<any>('SELECT * FROM run_interventions WHERE run_id = ?', started.id)!;
  assert.equal(iv.mode, 'append');
  assert.match(iv.body, /pagination/);
  const events = runner.readRunEvents(started.id);
  assert.ok(events.some((e: any) => e.type === 'note' && /could not be delivered live/.test(e.text)));
});

test('a user_replay event marks the oldest sent message delivered and extends the deadline', async () => {
  const handle = makeHandle();
  const started = await startWithHandle(handle);
  runner.sendToRun(started.id, 'Add a CSV export button', { userId: ownerId, who: 'Jane' });
  const row = one<any>('SELECT * FROM run_messages WHERE run_id = ?', started.id)!;
  assert.equal(row.status, 'sent');

  const onEvent = runClaude.mock.calls[0][0].onEvent as (e: unknown) => void;
  onEvent({ type: 'user_replay', text: 'Add a CSV export button' });

  const delivered = one<any>('SELECT * FROM run_messages WHERE id = ?', row.id)!;
  assert.equal(delivered.status, 'delivered');
  assert.ok(delivered.delivered_at);
  const events = runner.readRunEvents(started.id);
  assert.ok(events.some((e: any) => e.type === 'note' && /Delivered to the agent/.test(e.text)));

  // 10 minutes, capped at 2x the stage's own 30-minute timeoutMin.
  assert.equal(handle.extendTimeout.mock.calls.length, 1);
  assert.deepEqual(handle.extendTimeout.mock.calls[0], [10 * 60 * 1000, 60 * 60 * 1000]);
});

test('a message undelivered when the stage ends becomes an append intervention, is marked expired, and produces a transcript note', async () => {
  const handle = makeHandle();
  const started = await startWithHandle(handle);
  runner.sendToRun(started.id, 'Also rename the column', { userId: ownerId, who: 'Jane' });
  const row = one<any>('SELECT * FROM run_messages WHERE run_id = ?', started.id)!;
  assert.equal(row.status, 'sent');

  // The stage finishes without ever replaying the message back.
  handle.resolve({
    ok: true,
    resultText: 'FRIDAY_STAGE_RESULT {"status":"done","summary":"done"}',
    sessionId: 's1',
    costUsd: 0.05,
  });

  await vi.waitFor(() => {
    const r = one<any>('SELECT * FROM run_messages WHERE id = ?', row.id)!;
    assert.equal(r.status, 'expired');
  });

  const iv = one<any>('SELECT * FROM run_interventions WHERE run_id = ?', started.id)!;
  assert.equal(iv.mode, 'append');
  assert.equal(iv.status, 'pending');
  assert.match(iv.body, /rename the column/);
  const events = runner.readRunEvents(started.id);
  assert.ok(events.some((e: any) => e.type === 'note' && /never got confirmed as delivered/.test(e.text)));
});

test('mode "interrupt" interrupts the agent first, then sends the interrupted framing', async () => {
  const handle = makeHandle();
  const started = await startWithHandle(handle);

  const res = runner.sendToRun(started.id, 'Stop, use a different approach', {
    userId: ownerId,
    who: 'Jane',
    mode: 'interrupt',
  });

  assert.equal(res.delivered, 'now');
  assert.equal(handle.interrupt.mock.calls.length, 1);
  const framed = handle.send.mock.calls[0][0];
  assert.match(framed, /^You were interrupted\./);
  assert.match(framed, /Stop, use a different approach/);
  const events = runner.readRunEvents(started.id);
  assert.ok(events.some((e: any) => e.type === 'note' && /Jane interrupted the agent/.test(e.text)));
  assert.equal(one<any>('SELECT mode FROM run_messages WHERE run_id = ?', started.id)!.mode, 'interrupt');
});

test('an interrupt on a stage that already emitted a terminal marker degrades to a plain send', async () => {
  const handle = makeHandle();
  const started = await startWithHandle(handle);

  // Simulate the DB catching up to a terminal marker the attempt already
  // produced, while the process has not fully exited yet (the handle is
  // still registered - this is exactly the window the refusal guards).
  const run = one<any>('SELECT * FROM runs WHERE id = ?', started.id)!;
  const stages = JSON.parse(run.stages);
  stages[0].status = 'done';
  exec('UPDATE runs SET stages = ? WHERE id = ?', JSON.stringify(stages), started.id);

  runner.sendToRun(started.id, 'One more thing', { userId: ownerId, who: 'Jane', mode: 'interrupt' });

  assert.equal(handle.interrupt.mock.calls.length, 0, 'the interrupt is refused once the stage has already ended');
  const framed = handle.send.mock.calls[0][0];
  assert.ok(!framed.startsWith('You were interrupted.'), 'it degrades to a plain send instead');
  const events = runner.readRunEvents(started.id);
  assert.ok(!events.some((e: any) => e.type === 'note' && /interrupted the agent/.test(e.text)));
});

test('the pending cap and the length bounds are enforced', async () => {
  const handle = makeHandle();
  const started = await startWithHandle(handle);

  assert.throws(() => runner.sendToRun(started.id, '', { userId: ownerId, who: 'Jane' }), /say something/);
  assert.throws(() => runner.sendToRun(started.id, 'x'.repeat(2001), { userId: ownerId, who: 'Jane' }), /too long/);

  for (let i = 0; i < 5; i++) {
    insert('run_messages', {
      run_id: started.id,
      task_id: started.task_id,
      stage_index: 0,
      stage_id: 'implement',
      role: 'implementer',
      body: `queued ${i}`,
      mode: 'now',
      status: 'sent',
      created_by: ownerId,
      created_at: nowIso(),
      sent_at: nowIso(),
    });
  }
  assert.throws(() => runner.sendToRun(started.id, 'one more', { userId: ownerId, who: 'Jane' }), /too many messages/);
});

// docs/task-chat-plan.md, I1: the two boundary returns emitted nothing at all,
// so a message nobody was listening for cleared the box and left no trace in
// the chat - the person saw a toast go by and an empty thread.
test('a message with no live handle leaves a queued bubble in its stage chat', () => {
  const { id: runId } = makeUnattendedRun();

  const res = runner.sendToRun(runId, 'Please also handle the empty state', { userId: ownerId, who: 'Jane' });

  const human = runner.readRunEvents(runId).find((e: any) => e.type === 'human')!;
  assert.ok(human, 'the words are on the record the chat reads');
  assert.equal(human.status, 'queued');
  assert.equal(human.stage, 'implement', 'and named with the stage they were sent to');
  assert.equal(human.who, 'Jane');
  assert.equal(human.text, 'Please also handle the empty state');
  assert.equal(human.key, `msg-${res.message_id}`, 'keyed by the row, so the later event settles this bubble');
});

test('a message whose stdin write fails leaves the same queued bubble', async () => {
  const handle = makeHandle({ send: false });
  const started = await startWithHandle(handle);

  const res = runner.sendToRun(started.id, 'Also handle pagination', { userId: ownerId, who: 'Jane' });

  const queued = runner.readRunEvents(started.id).find((e: any) => e.type === 'human' && e.status === 'queued')!;
  assert.ok(queued);
  assert.equal(queued.key, `msg-${res.message_id}`);
  assert.equal(queued.stage, 'implement');
});

test('the next stage boundary settles a queued bubble as delivered, in the stage it was sent to', async () => {
  const taskId = makeTask(projectId).id;
  const workflowId = makeWorkflow(projectId, {
    definition: {
      name: 'Feature',
      description: '',
      finalize: { commit: true, pr: 'auto' },
      reflection: false,
      stages: [stageDef('implement', 'Implement'), stageDef('verify', 'Verify')],
    } satisfies WorkflowDef,
  }).id;
  // A live handle whose stdin write fails: the message is real, the delivery is
  // not, and it falls back to the next stage boundary exactly as an unattended
  // one does.
  const first = makeHandle({ send: false });
  runClaude.mockReturnValueOnce(first);
  const started = runner.startTask(taskId, workflowId, repoId, ownerId);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 1));

  const res = runner.sendToRun(started.id, 'Also rename the column', { userId: ownerId, who: 'Jane' });
  assert.equal(res.delivered, 'stage-boundary');

  runClaude.mockReturnValueOnce(makeHandle());
  first.resolve({
    ok: true,
    resultText: 'FRIDAY_STAGE_RESULT {"status":"done","summary":"done"}',
    sessionId: 's1',
    costUsd: 0.05,
  });

  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'Verify started, so the boundary has passed'));
  const delivered = runner.readRunEvents(started.id).find((e: any) => e.type === 'human' && e.status === 'delivered')!;
  assert.ok(delivered, 'the bubble stops saying it is waiting');
  assert.equal(delivered.key, `msg-${res.message_id}`, 'the same bubble, not a second one');
  assert.equal(delivered.stage, 'implement', 'settled in the stage it was sent to, not the one now starting');
  assert.match(String((runClaude.mock.calls[1][0] as { prompt: string }).prompt), /rename the column/);
});
