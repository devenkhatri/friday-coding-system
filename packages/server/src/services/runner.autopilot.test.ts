import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, many, run as dbRun } from '../db.js';
import type { ClaudeResult } from './claude.js';
import type { WorkflowDef } from '../workflow-schema.js';
import * as runner from './runner.js';
import { dispatchDecision, isDeciding, recoverPendingDecisions } from './runner/autopilot.js';
import { isDriving } from './autopilot.js';
import {
  makeProject as newProject,
  makeRepo as newRepo,
  makeTask as newTask,
  makeWorkflow as makeWorkflowRow,
  makeQuestion,
  makeRun,
  mockClaude,
} from '../test/fixtures.js';

// Task #122: a per-task Autopilot switch. With it on, every checkpoint a person
// would be parked on - a human gate, an agent's mid-run question, an exhausted
// check - is decided by the counter agent in their place, through the very
// same questions row and the very same resume path a person's answer takes,
// and recorded as a decisions row with its reasoning. With it off, nothing
// changes. The counter agent is scripted here: every runClaude call is told
// apart by its prompt (worker, judge, counter), so the order the runner asks
// in is what the test checks, not a guess at call indices.

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

vi.mock('./gitops.js', () => ({
  defaultBranch: async () => 'main',
  resolveBaseBranch: async (_p: unknown, pref: unknown) => (typeof pref === 'string' && pref ? pref : 'main'),
  ensureWorktree: async () => 'created',
  hasRemote: async () => false,
  branchExists: async () => true,
  workingDiffVsBase: async () => ({ diff: '+++ b/src/a.ts\n+export const a = 1;\n', untracked: [] }),
}));

function deferred<T>(): { promise: Promise<T>; resolve: (v: T) => void } {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

const makeProject = (): number => newProject({ dir: 'x' }).id;
const makeRepo = (projectId: number): number => newRepo(projectId, { name: 'repo', path: '/tmp/repo' }).id;
const makeTask = (projectId: number, autopilot: boolean): number =>
  newTask(projectId, { title: 'Add the dropdown', autopilot }).id;

const stage = (extra: Record<string, unknown>) => ({
  model: 'sonnet',
  permissionMode: 'acceptEdits',
  allowedTools: ['Read', 'Edit'],
  gate: 'auto',
  retry: 0,
  maxTurns: 100,
  timeoutMin: 5,
  ...extra,
});

// A gated plan stage, then an implement stage whose agent stays in flight for
// the life of the test so the run never reaches finalize() and touches git.
function makeWorkflow(projectId: number, planExtra: Record<string, unknown> = {}): number {
  const def = {
    name: 'Feature',
    description: '',
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
    stages: [
      stage({ id: 'plan', title: 'Plan', gate: 'human', prompt: 'plan it', ...planExtra }),
      stage({ id: 'implement', title: 'Implement', prompt: 'implement it' }),
    ],
  };
  return makeWorkflowRow(projectId, { definition: def as unknown as WorkflowDef }).id;
}

const JUDGE = { model: 'opus', prompt: 'judge it', allowedTools: ['Read'], maxTurns: 40, timeoutMin: 20 };

type Handle = { pid: number; outFile: string; cancel: ReturnType<typeof vi.fn>; promise: Promise<ClaudeResult> };
const reply = (resultText: string, sessionId = 'sess'): Handle => ({
  pid: 11,
  outFile: 'x',
  cancel: vi.fn(),
  promise: Promise.resolve({ ok: true, sessionId, costUsd: 0.5, resultText } as ClaudeResult),
});
const parked = (): Handle => ({ pid: 33, outFile: 'x', cancel: vi.fn(), promise: deferred<ClaudeResult>().promise });
const done = (summary: string) => reply(`${summary}\nFRIDAY_STAGE_RESULT {"status":"done","summary":"${summary}"}`);
const decision = (v: Record<string, unknown>) => reply(`Thought about it.\nFRIDAY_DECISION ${JSON.stringify(v)}`);

const isCounter = (opts: { prompt?: string }) => /Friday's counter agent/.test(opts.prompt ?? '');
const isJudge = (opts: { prompt?: string }) => /independent judge/.test(opts.prompt ?? '');

// One script per role, each consumed in order; the counter agent's replies are
// what a test varies.
function script(roles: { worker: (() => Handle)[]; counter?: (() => Handle)[]; judge?: (() => Handle)[] }) {
  const queues = { worker: [...roles.worker], counter: [...(roles.counter ?? [])], judge: [...(roles.judge ?? [])] };
  const calls: { role: keyof typeof queues; prompt: string; resume: string | null }[] = [];
  runClaude.mockImplementation((opts: { prompt?: string; resume?: string | null }) => {
    const role = isCounter(opts) ? 'counter' : isJudge(opts) ? 'judge' : 'worker';
    calls.push({ role, prompt: opts.prompt ?? '', resume: opts.resume ?? null });
    const next = queues[role].shift();
    if (!next) throw new Error(`no scripted ${role} reply left (call ${calls.length})`);
    return next();
  });
  return { calls, ofRole: (role: keyof typeof queues) => calls.filter(c => c.role === role) };
}

const decisions = (taskId: number) =>
  many<any>('SELECT * FROM decisions WHERE task_id = ? ORDER BY id', taskId).map(d => ({
    kind: d.kind,
    verdict: d.verdict,
    answer: d.answer,
    reasoning: d.reasoning,
    decided: d.decided_at != null,
  }));
const questionsOf = (runId: number) =>
  many<any>('SELECT * FROM questions WHERE run_id = ? ORDER BY id', runId).map(q => ({
    kind: q.kind,
    answer: q.answer,
    answered_by: q.answered_by,
  }));
const runStatus = (runId: number) => one<any>('SELECT status FROM runs WHERE id = ?', runId)!.status;

beforeEach(() => {
  runClaude.mockReset();
  for (const t of ['decisions', 'questions', 'runs', 'task_activity', 'tasks', 'workflows', 'repos', 'projects'])
    dbRun(`DELETE FROM ${t}`);
});

test('with Autopilot on, the counter agent approves a human gate and the run carries on without a person', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId, true);
  const workflowId = makeWorkflow(projectId);
  const s = script({
    worker: [() => done('Planned the dropdown.'), parked],
    counter: [() => decision({ verdict: 'approve', reasoning: 'The plan matches the ticket and names its checks.' })],
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(s.ofRole('worker').length, 2, 'the implement stage started after the gate'));

  const counter = runClaude.mock.calls.find(c => isCounter(c[0]))![0];
  assert.deepEqual(
    {
      status: runStatus(started.id),
      questions: questionsOf(started.id),
      decisions: decisions(taskId),
      counterReadOnly: [counter.permissionMode, counter.allowedTools, counter.model, counter.effort],
      counterSeesTheWork:
        /plan it/.test(counter.prompt) &&
        /Planned the dropdown/.test(counter.prompt) &&
        /export const a = 1/.test(counter.prompt),
      activity: many<any>(
        `SELECT data FROM task_activity WHERE task_id = ? AND type = 'autopilot_decided'`,
        taskId,
      ).map(a => JSON.parse(a.data).verdict),
      notes: runner
        .readRunEvents(started.id)
        .filter(e => e.type === 'note' && /^Autopilot approved/.test(String(e.text))).length,
      // The question event says nobody is being asked, so the voice
      // assistant's announcer (web/src/assistant/proactive.ts) stays quiet.
      questionEventDeciding: runner.readRunEvents(started.id).find(e => e.type === 'question')?.deciding,
      // The implement stage's prompt says who answered the plan gate.
      implementPromptAttribution: /A: Approve and continue \(answered by Friday on Autopilot, not by a person\)/.test(
        s.ofRole('worker')[1].prompt,
      ),
    },
    {
      status: 'running',
      // Answered as a person's Approve would have been, by nobody in particular.
      questions: [{ kind: 'gate', answer: 'Approve and continue', answered_by: null }],
      decisions: [
        {
          kind: 'gate',
          verdict: 'approve',
          answer: null,
          reasoning: 'The plan matches the ticket and names its checks.',
          decided: true,
        },
      ],
      counterReadOnly: ['default', ['Read', 'Glob', 'Grep', 'Bash'], 'opus', 'medium'],
      counterSeesTheWork: true,
      activity: ['approve'],
      notes: 1,
      questionEventDeciding: true,
      implementPromptAttribution: true,
    },
  );
});

test('with Autopilot off, a human gate parks for a person and the counter agent is never asked', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId, false);
  const workflowId = makeWorkflow(projectId);
  const s = script({ worker: [() => done('Planned the dropdown.')] });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(runStatus(started.id), 'waiting'));
  // Give any stray dispatch its turn on the event loop before asserting none came.
  await new Promise(r => setImmediate(r));

  assert.deepEqual(
    {
      counterCalls: s.ofRole('counter').length,
      questions: questionsOf(started.id),
      decisions: decisions(taskId),
      // A person's question, so the announcer may say so.
      questionEventDeciding: runner.readRunEvents(started.id).find(e => e.type === 'question')?.deciding,
    },
    {
      counterCalls: 0,
      questions: [{ kind: 'gate', answer: null, answered_by: null }],
      decisions: [],
      questionEventDeciding: false,
    },
  );
});

test('a counter agent that parks leaves the gate open for a person, with its reasoning on record', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId, true);
  const workflowId = makeWorkflow(projectId);
  script({
    worker: [() => done('Planned the dropdown.')],
    counter: [() => decision({ verdict: 'park', reasoning: 'The ticket does not say whether to keep the old menu.' })],
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(decisions(taskId).length, 1));
  await vi.waitFor(() => assert.ok(decisions(taskId)[0].decided));

  assert.deepEqual(
    { status: runStatus(started.id), questions: questionsOf(started.id), decisions: decisions(taskId) },
    {
      status: 'waiting',
      questions: [{ kind: 'gate', answer: null, answered_by: null }],
      decisions: [
        {
          kind: 'gate',
          verdict: 'park',
          answer: null,
          reasoning: 'The ticket does not say whether to keep the old menu.',
          decided: true,
        },
      ],
    },
  );
});

test('a verdict the counter agent may not give, or no marker at all, reads as a park - never as an abort', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId, true);
  const workflowId = makeWorkflow(projectId);
  script({
    worker: [() => done('Planned the dropdown.')],
    counter: [() => decision({ verdict: 'abort', reasoning: 'Give up.' })],
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.ok(decisions(taskId)[0]?.decided));

  assert.equal(runStatus(started.id), 'waiting');
  assert.equal(decisions(taskId)[0].verdict, 'park');
  assert.match(decisions(taskId)[0].reasoning, /may not decide here/);
});

test('a rejected gate sends the counter agent’s brief back to the worker, and the third steer becomes a park', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId, true);
  const workflowId = makeWorkflow(projectId);
  const reject = (n: number) => () =>
    decision({
      verdict: 'reject',
      reasoning: `Round ${n}: the plan skips the tests.`,
      answer: `Add the tests (${n}).`,
    });
  const s = script({
    worker: [() => done('Planned v1.'), () => done('Planned v2.'), () => done('Planned v3.')],
    counter: [reject(1), reject(2), reject(3)],
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(decisions(taskId).length, 3));
  await vi.waitFor(() => assert.ok(decisions(taskId)[2].decided));

  const workers = s.ofRole('worker');
  assert.deepEqual(
    {
      status: runStatus(started.id),
      verdicts: decisions(taskId).map(d => d.verdict),
      // The second worker turn resumes the plan session with the brief, said to
      // come from Friday rather than from a person.
      secondTurnResumes: workers[1].resume,
      secondTurnBrief:
        /Friday \(deciding on Autopilot\) reviewed your "plan" output and requests changes:[\s\S]*Add the tests \(1\)/.test(
          workers[1].prompt,
        ),
      questions: questionsOf(started.id).map(q => q.answer?.split('\n')[0] ?? null),
      lastReason: decisions(taskId)[2].reasoning,
    },
    {
      status: 'waiting',
      verdicts: ['reject', 'reject', 'park'],
      secondTurnResumes: 'sess',
      secondTurnBrief: true,
      questions: ['Request changes (add a note)', 'Request changes (add a note)', null],
      lastReason:
        'Round 3: the plan skips the tests. Autopilot has already sent this stage back as often as it allows, so the question is left for a person.',
    },
  );
});

test('the counter agent answers a mid-run question and the worker resumes with the answer', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId, true);
  const workflowId = makeWorkflow(projectId, { gate: 'auto' });
  const s = script({
    worker: [
      () => reply('FRIDAY_QUESTION {"question":"Which environment?","options":["staging","prod"],"context":"why"}'),
      parked,
    ],
    counter: [() => decision({ verdict: 'answer', reasoning: 'The ticket is about staging.', answer: 'staging' })],
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(s.ofRole('worker').length, 2, 'the worker resumed'));

  const counter = s.ofRole('counter')[0];
  assert.deepEqual(
    {
      status: runStatus(started.id),
      counterAsked: /Which environment\?/.test(counter.prompt) && /"staging", "prod"/.test(counter.prompt),
      resumed: s.ofRole('worker')[1].resume,
      resumePrompt: s.ofRole('worker')[1].prompt.split('\n')[0],
      questions: questionsOf(started.id),
      decisions: decisions(taskId).map(d => [d.kind, d.verdict, d.answer]),
    },
    {
      status: 'running',
      counterAsked: true,
      resumed: 'sess',
      resumePrompt: 'Friday (deciding on Autopilot) answered your question: staging',
      questions: [{ kind: 'agent', answer: 'staging', answered_by: null }],
      decisions: [['question', 'answer', 'staging']],
    },
  );
});

test('an exhausted check is steered by the counter agent, which may not accept the work as it stands', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId, true);
  const workflowId = makeWorkflow(projectId, {
    gate: 'auto',
    check: { judge: JUDGE, rounds: 1, onExhausted: 'human' },
  });
  const fail = () =>
    reply(
      'FRIDAY_CHECK_RESULT {"verdict":"fail","summary":"Sign out is missing.","findings":[{"file":"src/a.ts","line":12,"issue":"no Sign out item","expected":"a Sign out item"}]}',
    );
  const s = script({
    worker: [() => done('Added the dropdown.'), () => done('Added Sign out too.')],
    judge: [fail, fail],
    counter: [
      () => decision({ verdict: 'guide', reasoning: 'The judge is right.', answer: 'Add the Sign out item.' }),
      () => decision({ verdict: 'accept', reasoning: 'Good enough.' }),
    ],
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(decisions(taskId).length, 2));
  await vi.waitFor(() => assert.ok(decisions(taskId)[1].decided));

  const workers = s.ofRole('worker');
  assert.deepEqual(
    {
      status: runStatus(started.id),
      verdicts: decisions(taskId).map(d => d.verdict),
      secondTurnBrief:
        /did not pass, and Friday \(deciding on Autopilot\) reviewed its findings\. Their guidance: Add the Sign out item\./.test(
          workers[1].prompt,
        ),
      questions: questionsOf(started.id).map(q => [q.kind, q.answer?.split('\n')[0] ?? null]),
      secondReason: decisions(taskId)[1].reasoning,
    },
    {
      status: 'waiting',
      verdicts: ['guide', 'park'],
      secondTurnBrief: true,
      questions: [
        ['check', 'Give guidance (add a note)'],
        ['check', null],
      ],
      secondReason:
        'Good enough. The counter agent answered "accept", which it may not decide here, so the question is left for a person.',
    },
  );
});

test('a stage whose gate is "agent" is confirmed by the counter agent even with Autopilot off', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId, false);
  const workflowId = makeWorkflow(projectId, { gate: 'agent' });
  const s = script({
    worker: [() => done('Planned the dropdown.'), parked],
    counter: [() => decision({ verdict: 'approve', reasoning: 'Sound.' })],
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(s.ofRole('worker').length, 2));

  assert.equal(runStatus(started.id), 'running');
  assert.deepEqual(
    decisions(taskId).map(d => [d.kind, d.verdict]),
    [['gate', 'approve']],
  );
});

test('an agent question on a task with Autopilot off is not the counter agent’s, even on an "agent"-gated stage', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId, false);
  const workflowId = makeWorkflow(projectId, { gate: 'agent' });
  const s = script({
    worker: [() => reply('FRIDAY_QUESTION {"question":"Which environment?","options":["staging","prod"]}')],
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(runStatus(started.id), 'waiting'));
  await new Promise(r => setImmediate(r));

  assert.equal(s.ofRole('counter').length, 0);
  assert.deepEqual(decisions(taskId), []);
});

test('switching Autopilot on hands an already-open question to the counter agent; off mid-decision leaves it with the person', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId, false);
  const workflowId = makeWorkflow(projectId);
  const counterReply = deferred<ClaudeResult>();
  const s = script({
    worker: [() => done('Planned the dropdown.')],
    counter: [() => ({ pid: 1, outFile: 'x', cancel: vi.fn(), promise: counterReply.promise })],
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(runStatus(started.id), 'waiting'));

  runner.setTaskAutopilot(taskId, true, 7);
  await vi.waitFor(() => assert.equal(s.ofRole('counter').length, 1, 'the open gate was handed to the counter agent'));
  assert.deepEqual(decisions(taskId), [
    { kind: 'gate', verdict: 'pending', answer: null, reasoning: '', decided: false },
  ]);

  // The person changes their mind while the agent is still reading.
  runner.setTaskAutopilot(taskId, false, 7);
  counterReply.resolve({
    ok: true,
    resultText: 'FRIDAY_DECISION {"verdict":"approve","reasoning":"Fine."}',
    sessionId: 'c',
    costUsd: 0,
  });
  await vi.waitFor(() => assert.ok(decisions(taskId)[0].decided));

  assert.deepEqual(
    {
      status: runStatus(started.id),
      questions: questionsOf(started.id),
      verdict: decisions(taskId)[0].verdict,
      switches: many<any>(
        `SELECT data FROM task_activity WHERE task_id = ? AND type = 'autopilot_changed'`,
        taskId,
      ).map(a => JSON.parse(a.data).on),
    },
    {
      status: 'waiting',
      questions: [{ kind: 'gate', answer: null, answered_by: null }],
      verdict: 'park',
      switches: [true, false],
    },
  );
});

// A decisions row is pending from the moment it is written until the call
// returns, so "pending" alone cannot tell a fresh question from one already
// being decided. Every path that can reach an open question while a call is
// in flight - the switch flipped on over an 'agent'-gated question, flipped
// off and on again, a plain second dispatch - must leave that one call alone:
// a second session would pay for the same decision twice and its later
// settle() would overwrite the real verdict.
test('a question already being decided is never dispatched again: one counter call, one settled verdict', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId, false);
  const workflowId = makeWorkflow(projectId, { gate: 'agent' });
  const counterReply = deferred<ClaudeResult>();
  const s = script({
    worker: [() => done('Planned the dropdown.'), parked],
    counter: [
      () => ({ pid: 1, outFile: 'x', cancel: vi.fn(), promise: counterReply.promise }),
      // Never reached; here so a second dispatch would show up as a second call
      // rather than as a scripting error.
      () => decision({ verdict: 'reject', reasoning: 'A second session.', answer: 'Redo it.' }),
    ],
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(s.ofRole('counter').length, 1, 'the agent gate went to the counter agent'));
  const q = one<any>('SELECT id FROM questions WHERE run_id = ?', started.id)!;
  const rowId = one<any>('SELECT id FROM decisions WHERE question_id = ?', q.id)!.id;
  assert.equal(isDeciding(rowId), true);

  // Every way a second dispatch could arrive while the first call is out.
  runner.setTaskAutopilot(taskId, true, 7);
  runner.setTaskAutopilot(taskId, false, 7);
  runner.setTaskAutopilot(taskId, true, 7);
  dispatchDecision(q.id);
  dispatchDecision(q.id);
  await new Promise(r => setImmediate(r));

  assert.equal(s.ofRole('counter').length, 1, 'no second counter session was started');
  assert.equal(many<any>('SELECT id FROM decisions WHERE question_id = ?', q.id).length, 1, 'still one row');

  counterReply.resolve({
    ok: true,
    resultText: 'FRIDAY_DECISION {"verdict":"approve","reasoning":"Sound."}',
    sessionId: 'c',
    costUsd: 0,
  });
  await vi.waitFor(() => assert.equal(s.ofRole('worker').length, 2, 'the run carried on past the approved gate'));
  await vi.waitFor(() => assert.equal(isDeciding(rowId), false, 'the in-flight claim is released once settled'));

  assert.deepEqual(
    {
      counterCalls: s.ofRole('counter').length,
      decisions: decisions(taskId).map(d => [d.verdict, d.reasoning]),
      questions: questionsOf(started.id),
    },
    {
      counterCalls: 1,
      decisions: [['approve', 'Sound.']],
      questions: [{ kind: 'gate', answer: 'Approve and continue', answered_by: null }],
    },
  );
});

test('a person answering first wins: the counter agent’s later verdict is recorded as a park, not written over theirs', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId, true);
  const workflowId = makeWorkflow(projectId);
  const counterReply = deferred<ClaudeResult>();
  const s = script({
    worker: [() => done('Planned the dropdown.'), parked],
    counter: [() => ({ pid: 1, outFile: 'x', cancel: vi.fn(), promise: counterReply.promise })],
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(s.ofRole('counter').length, 1));

  const q = one<any>('SELECT id FROM questions WHERE run_id = ?', started.id)!;
  runner.answerQuestion(q.id, 'Approve and continue', 7);
  counterReply.resolve({
    ok: true,
    resultText: 'FRIDAY_DECISION {"verdict":"reject","reasoning":"No.","answer":"Redo it."}',
    sessionId: 'c',
    costUsd: 0,
  });
  await vi.waitFor(() => assert.ok(decisions(taskId)[0].decided));

  assert.deepEqual(
    { questions: questionsOf(started.id), verdict: decisions(taskId)[0].verdict, workers: s.ofRole('worker').length },
    { questions: [{ kind: 'gate', answer: 'Approve and continue', answered_by: 7 }], verdict: 'park', workers: 2 },
  );
});

test('after a restart, an open question on an Autopilot task whose decision was cut short is asked again', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId, true);
  const def = { stages: [stage({ id: 'plan', title: 'Plan', gate: 'human', prompt: 'plan it' })] };
  const waiting = makeRun(taskId, projectId, repoId, {
    status: 'waiting',
    workflowDef: def,
    stages: [
      {
        id: 'plan',
        title: 'Plan',
        status: 'waiting',
        summary: 'Planned.',
        session_id: 's',
        attempts: 0,
        model: 'sonnet',
      },
    ],
  });
  const q = makeQuestion(taskId, waiting.id);
  // A second, already-parked question on another run stays with the person.
  const other = makeRun(taskId, projectId, repoId, { status: 'waiting', workflowDef: def, stages: [] });
  const parkedQ = makeQuestion(taskId, other.id);
  dbRun(
    `INSERT INTO decisions (project_id, task_id, run_id, question_id, stage_id, kind, verdict, reasoning, created_at, decided_at)
     VALUES (?, ?, ?, ?, 'plan', 'gate', 'park', 'left', ?, ?)`,
    projectId,
    taskId,
    other.id,
    parkedQ.id,
    '2026-09-08T00:00:00.000Z',
    '2026-09-08T00:00:00.000Z',
  );
  const s = script({
    worker: [parked],
    counter: [() => decision({ verdict: 'approve', reasoning: 'Fine after the restart.' })],
  });

  recoverPendingDecisions();
  await vi.waitFor(() => assert.equal(s.ofRole('worker').length, 1, 'the run resumed past the approved gate'));

  assert.deepEqual(
    {
      counterCalls: s.ofRole('counter').length,
      answered: one<any>('SELECT answer FROM questions WHERE id = ?', q.id)!.answer,
      untouched: one<any>('SELECT answer FROM questions WHERE id = ?', parkedQ.id)!.answer,
    },
    { counterCalls: 1, answered: 'Approve and continue', untouched: null },
  );
});

// Chunk B of docs/autopilot-plan.md: who is driving is resolved by isDriving
// (services/autopilot.ts) over the task, its feature and its project, and the
// counter agent acts on any task it says yes to - not only one with its own
// switch on.
test('the counter agent decides a task driven only by its project', async () => {
  const projectId = newProject({ dir: 'x', autopilot: true }).id;
  const repoId = makeRepo(projectId);
  const taskId = newTask(projectId, { title: 'Follows the project' }).id;
  const workflowId = makeWorkflow(projectId);
  const s = script({
    worker: [() => done('Planned it.'), parked],
    counter: [() => decision({ verdict: 'approve', reasoning: 'Sound.' })],
  });

  runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(s.ofRole('worker').length, 2));

  assert.deepEqual(
    decisions(taskId).map(d => d.verdict),
    ['approve'],
  );
});

test('the counter agent decides a child driven only by its feature, and an explicit off child of it still asks a person', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const feature = newTask(projectId, { title: 'The feature', autopilot: true, status: 'backlog' }).id;
  const follows = newTask(projectId, { title: 'Follows', parentId: feature }).id;
  const optsOut = newTask(projectId, { title: 'Opts out', parentId: feature, autopilot: false }).id;
  const workflowId = makeWorkflow(projectId);
  const s = script({
    worker: [() => done('Planned it.'), parked, () => done('Planned it too.')],
    counter: [() => decision({ verdict: 'approve', reasoning: 'Sound.' })],
  });

  runner.startTask(follows, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(s.ofRole('worker').length, 2));
  const second = runner.startTask(optsOut, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(runStatus(second.id), 'waiting'));
  await new Promise(r => setImmediate(r));

  assert.deepEqual(
    {
      followed: decisions(follows).map(d => d.verdict),
      optedOut: decisions(optsOut),
      counterCalls: s.ofRole('counter').length,
    },
    { followed: ['approve'], optedOut: [], counterCalls: 1 },
  );
});

test('turning the project switch on hands an already-open question over; a breaker pause takes it back', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = newTask(projectId, { title: 'Waiting on the gate' }).id;
  const workflowId = makeWorkflow(projectId);
  const s = script({
    worker: [() => done('Planned it.'), parked],
    counter: [() => decision({ verdict: 'approve', reasoning: 'Sound.' })],
  });

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await vi.waitFor(() => assert.equal(runStatus(started.id), 'waiting'));
  assert.equal(s.ofRole('counter').length, 0);

  dbRun('UPDATE projects SET autopilot = 1 WHERE id = ?', projectId);
  runner.handOpenQuestions(projectId);
  await vi.waitFor(() => assert.equal(s.ofRole('worker').length, 2, 'the gate was approved by the counter agent'));

  // A paused project drives nothing: a fresh question there stays a person's.
  dbRun('UPDATE projects SET autopilot_paused_reason = ? WHERE id = ?', 'Three tasks in a row parked.', projectId);
  assert.equal(isDriving(taskId), false);
});
