import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { one, many, run as dbRun } from '../db.js';
import type { ClaudeResult } from './claude.js';
import type { WorkflowDef } from '../workflow-schema.js';
import * as runner from './runner.js';
import {
  makeProject as newProject,
  makeRepo as newRepo,
  makeTask as newTask,
  makeWorkflow as makeWorkflowRow,
  mockClaude,
} from '../test/fixtures.js';

// The check loop: a stage with a `check` is done only once its command is green
// and its judge passes. Rejections go back to the worker's own session, rounds
// are a budget of their own, and the exhaustion policy decides the rest.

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
const makeTask = (projectId: number): number => newTask(projectId, { title: 'Add the dropdown' }).id;

// The checked stage, then a trailing stage whose agent stays in flight for the
// life of the test so the run never reaches finalize() and touches git.
function makeWorkflow(
  projectId: number,
  check: Record<string, unknown>,
  stageExtra: Record<string, unknown> = {},
): number {
  const def = {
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
        allowedTools: ['Read', 'Edit'],
        gate: 'auto',
        retry: 0,
        maxTurns: 100,
        timeoutMin: 5,
        prompt: 'implement it',
        ...stageExtra,
        check: { rounds: 2, onExhausted: 'fail', ...check },
      },
      {
        id: 'sync',
        title: 'Sync with main',
        model: 'sonnet',
        permissionMode: 'acceptEdits',
        allowedTools: [],
        gate: 'auto',
        retry: 0,
        maxTurns: 60,
        timeoutMin: 25,
        prompt: 'sync it',
      },
    ],
  };
  return makeWorkflowRow(projectId, { definition: def as unknown as WorkflowDef }).id;
}

const JUDGE = {
  model: 'opus',
  prompt: 'judge it',
  allowedTools: ['Read', 'Glob', 'Grep', 'Bash'],
  maxTurns: 40,
  timeoutMin: 20,
};

// A worker session ending the stage.
const workerDone =
  (summary: string, sessionId = 'sess-impl') =>
  () => ({
    pid: 11,
    outFile: 'x',
    cancel: vi.fn(),
    promise: Promise.resolve({
      ok: true,
      sessionId,
      costUsd: 0.5,
      resultText: `${summary}\nFRIDAY_STAGE_RESULT {"status":"done","summary":"${summary}"}`,
    } as ClaudeResult),
  });

// The stage's first worker turn also creates the worktree directory, which
// ensureWorktree (mocked) would otherwise have made, so a check command has
// somewhere to run. Task ids are reused across tests once the table is emptied,
// so the worktree path is too: a flag an earlier test's "fix" left behind must
// not make this test's build green before its worker has done anything.
const firstWorker = (summary: string) => () => {
  const run = one<any>('SELECT worktree FROM runs ORDER BY id DESC LIMIT 1');
  if (run) {
    fs.mkdirSync(run.worktree, { recursive: true });
    fs.rmSync(`${run.worktree}/green.flag`, { force: true });
  }
  return workerDone(summary)();
};

const judgeSays = (marker: string) => () => ({
  pid: 22,
  outFile: 'x',
  cancel: vi.fn(),
  promise: Promise.resolve({
    ok: true,
    sessionId: 'sess-judge',
    costUsd: 0.25,
    resultText: `Looked at it.\n${marker}`,
  } as ClaudeResult),
});

// A judge that hit its own ceiling: it was reviewing, it had the work in hand,
// and it ran out of room before it could say anything. terminalReason is the
// CLI's own field for that, and the only thing separating this from a judge
// that never started at all.
const judgeOutOfTurns = () => () => ({
  pid: 22,
  outFile: 'x',
  cancel: vi.fn(),
  promise: Promise.resolve({
    ok: false,
    sessionId: 'sess-judge',
    costUsd: 2.31,
    terminalReason: 'max_turns',
    error: 'Reached maximum number of turns (40)',
    resultText: '',
  } as ClaudeResult),
});

const parked = () => ({ pid: 33, outFile: 'x', cancel: vi.fn(), promise: deferred<ClaudeResult>().promise });

const stagesOf = (runId: number) => JSON.parse(one<any>('SELECT stages FROM runs WHERE id = ?', runId)!.stages);
const settled = (runId: number) =>
  vi.waitFor(
    () => {
      const s = stagesOf(runId)[0];
      assert.ok(
        ['done', 'failed', 'waiting'].includes(s.status),
        `the checked stage has settled (still "${s.status}")`,
      );
    },
    { timeout: 20_000 },
  );

// Cross-platform, and green only once the worker has "fixed" the build.
const GREEN_WHEN_FLAG = "node -e \"process.exit(require('fs').existsSync('green.flag') ? 0 : 1)\"";
const ALWAYS_RED = 'node -e "console.log(\'2 failed\'); process.exit(1)"';

beforeEach(() => {
  runClaude.mockReset();
  for (const t of [
    'incidents',
    'lessons',
    'questions',
    'runs',
    'tasks',
    'comments',
    'task_activity',
    'followups',
    'repos',
    'workflows',
    'projects',
  ])
    dbRun(`DELETE FROM ${t}`);
});

test('a red check command sends its output back to the worker, and a green one lets the stage through', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, { command: GREEN_WHEN_FLAG });

  runClaude
    .mockImplementationOnce(firstWorker('Added the dropdown.'))
    // The revise turn "fixes the build" before reporting done again.
    .mockImplementationOnce((opts: any) => {
      fs.writeFileSync(`${opts.cwd}/green.flag`, '');
      return workerDone('Fixed the failing test.')();
    })
    .mockImplementation(parked);

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const stage = stagesOf(started.id)[0];
  const revise = runClaude.mock.calls[1][0];
  assert.deepEqual(
    {
      status: stage.status,
      rounds: stage.rounds.map((r: any) => `${r.kind}:${r.verdict}`),
      retriesSpent: stage.attempts,
      resumedSession: revise.resume,
      briefMentionsCommand:
        /check command did not pass/.test(revise.prompt) && /exited with code 1/.test(revise.prompt),
      questions: many<any>('SELECT * FROM questions WHERE run_id = ?', started.id).length,
      incidents: many<any>('SELECT * FROM incidents WHERE run_id = ?', started.id).length,
    },
    {
      status: 'done',
      rounds: ['command:fail', 'command:pass'],
      retriesSpent: 0, // rounds are their own budget
      resumedSession: 'sess-impl', // the worker keeps its context
      briefMentionsCommand: true,
      questions: 0,
      incidents: 0,
    },
  );
  assert.match(stage.summary, /Fixed the failing test/);
});

test('a judge that fails the work hands its findings to the worker verbatim, and passes the revision', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, { judge: JUDGE, rounds: 3 });

  runClaude
    .mockImplementationOnce(firstWorker('Added the dropdown.'))
    .mockImplementationOnce(
      judgeSays(
        'FRIDAY_CHECK_RESULT {"verdict":"fail","summary":"Sign out is missing.","findings":[{"file":"src/a.ts","line":12,"issue":"the menu has no Sign out item","expected":"a Sign out item that ends the session"}]}',
      ),
    )
    .mockImplementationOnce(workerDone('Added Sign out.'))
    .mockImplementationOnce(
      judgeSays('FRIDAY_CHECK_RESULT {"verdict":"pass","summary":"Both items are there and wired up."}'),
    )
    .mockImplementation(parked);

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const stage = stagesOf(started.id)[0];
  const judge = runClaude.mock.calls[1][0];
  const revise = runClaude.mock.calls[2][0];
  assert.deepEqual(
    {
      status: stage.status,
      rounds: stage.rounds.map((r: any) => `${r.kind}:${r.verdict}`),
      firstFinding: stage.rounds[0].findings[0],
      judgeIsFresh: judge.resume == null && judge.interactive !== true,
      judgeModel: judge.model,
      judgeTools: judge.allowedTools,
      judgeMode: judge.permissionMode,
      judgeSeesTheWork:
        /independent judge/.test(judge.prompt) &&
        /judge it/.test(judge.prompt) &&
        /Added the dropdown/.test(judge.prompt) &&
        /export const a = 1/.test(judge.prompt),
      reviseSession: revise.resume,
      reviseCarriesFinding: /src\/a\.ts:12 - the menu has no Sign out item Expected: a Sign out item/.test(
        revise.prompt,
      ),
      costCountsJudge: one<any>('SELECT cost_usd FROM runs WHERE id = ?', started.id)!.cost_usd,
    },
    {
      status: 'done',
      rounds: ['judge:fail', 'judge:pass'],
      firstFinding: {
        file: 'src/a.ts',
        line: 12,
        issue: 'the menu has no Sign out item',
        expected: 'a Sign out item that ends the session',
        repo: null,
      },
      judgeIsFresh: true,
      judgeModel: 'opus',
      judgeTools: ['Read', 'Glob', 'Grep', 'Bash'],
      judgeMode: 'default',
      judgeSeesTheWork: true,
      reviseSession: 'sess-impl',
      reviseCarriesFinding: true,
      costCountsJudge: 1.5, // two worker turns at 0.5 and two judge turns at 0.25
    },
  );
});

test('the same findings twice stop the loop early instead of spending every round', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, { judge: JUDGE, rounds: 5, onExhausted: 'fail' });

  const sameVerdict =
    'FRIDAY_CHECK_RESULT {"verdict":"fail","summary":"Still missing.","findings":[{"file":"src/a.ts","line":12,"issue":"no Sign out item","expected":"a Sign out item"}]}';
  runClaude
    .mockImplementationOnce(firstWorker('Added the dropdown.'))
    .mockImplementationOnce(judgeSays(sameVerdict))
    .mockImplementationOnce(workerDone('Tried again.'))
    .mockImplementationOnce(judgeSays(sameVerdict))
    .mockImplementation(parked);

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const stage = stagesOf(started.id)[0];
  const questions = many<any>('SELECT * FROM questions WHERE run_id = ?', started.id);
  const exhausted = runner.readRunEvents(started.id).find(e => e.type === 'check_exhausted');
  assert.deepEqual(
    {
      status: stage.status,
      roundsRun: stage.rounds.length,
      workerTurns: runClaude.mock.calls.filter(c => c[0].interactive === true).length,
      question: questions.map(q => `${q.kind}:${JSON.parse(q.options).join('/')}`),
      reason: String((exhausted?.reason as string | undefined) ?? ''),
      incidents: many<any>('SELECT kind FROM incidents WHERE run_id = ?', started.id).map(i => i.kind),
    },
    {
      status: 'failed',
      roundsRun: 2,
      workerTurns: 2,
      question: ['failure:Retry stage/Abort run'],
      reason: 'the same findings came back twice, so another round would not converge',
      incidents: ['stage_failed'],
    },
  );
  assert.equal(one<any>('SELECT status FROM runs WHERE id = ?', started.id)!.status, 'waiting');
});

test('with the human policy, an exhausted check parks the run on its findings, and accepting moves on', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, { command: ALWAYS_RED, rounds: 1, onExhausted: 'human' });

  runClaude.mockImplementationOnce(firstWorker('Added the dropdown.')).mockImplementation(parked);

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const q = one<any>('SELECT * FROM questions WHERE run_id = ?', started.id)!;
  assert.deepEqual(
    {
      stage: stagesOf(started.id)[0].status,
      kind: q.kind,
      options: JSON.parse(q.options),
      showsOutput: /2 failed/.test(q.question),
      workerTurns: runClaude.mock.calls.length,
    },
    {
      stage: 'waiting',
      kind: 'check',
      options: ['Accept as-is and continue', 'Give guidance (add a note)', 'Stop the run'],
      showsOutput: true,
      workerTurns: 1, // the only round was the command; the worker was never bothered again
    },
  );

  runner.answerQuestion(q.id, 'Accept as-is and continue', 1);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'the next stage has started'));
  assert.equal(stagesOf(started.id)[0].status, 'done');
  assert.equal(runClaude.mock.calls[1][0].prompt.includes('sync it'), true);
});

// A judge may find the work blocked on a choice the task never settled. That
// is not a fix round's job: the person is asked at once, with rounds to spare
// and whatever the exhaustion policy says, and their note resumes the worker.
test('a judge that raises a decision parks the run on it immediately, before any round is spent', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, { judge: JUDGE, rounds: 5, onExhausted: 'continue' });

  runClaude
    .mockImplementationOnce(firstWorker('Added the dropdown.'))
    .mockImplementationOnce(
      judgeSays(
        'FRIDAY_CHECK_RESULT {"verdict":"fail","summary":"The task does not say what Sign out does to open drafts.","findings":[{"file":"src/a.ts","line":12,"issue":"Sign out discards open drafts","expected":"unclear"}],"decision":"Should Sign out keep the open drafts for the next session, or discard them? The task does not say."}',
      ),
    )
    .mockImplementationOnce(workerDone('Kept the drafts.'))
    .mockImplementationOnce(judgeSays('FRIDAY_CHECK_RESULT {"verdict":"pass","summary":"Drafts survive Sign out."}'))
    .mockImplementation(parked);

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const q = one<any>('SELECT * FROM questions WHERE run_id = ?', started.id)!;
  assert.deepEqual(
    {
      stage: stagesOf(started.id)[0].status,
      kind: q.kind,
      options: JSON.parse(q.options),
      asksTheDecision: /keep the open drafts/.test(q.question),
      carriesTheVerdict: /Sign out discards open drafts/.test(q.full_text),
      exhausted: runner.readRunEvents(started.id).some(e => e.type === 'check_exhausted'),
      workerTurns: runClaude.mock.calls.filter(c => c[0].interactive === true).length,
    },
    {
      stage: 'waiting',
      kind: 'check',
      options: ['Decide (add a note)', 'Accept as-is and continue', 'Stop the run'],
      asksTheDecision: true,
      carriesTheVerdict: true,
      exhausted: false, // no round was burned and no policy was reached
      workerTurns: 1,
    },
  );

  runner.answerQuestion(q.id, 'Decide (add a note)\nnote: Keep the drafts.', 1);
  await vi.waitFor(() => assert.equal(stagesOf(started.id)[0].status, 'done', 'the revision passed the judge'));
  const revise = runClaude.mock.calls[2][0];
  assert.deepEqual(
    {
      resumed: revise.resume,
      carriesTheDecision: /Their guidance: Keep the drafts\./.test(revise.prompt),
      labelStripped: !/Decide \(add a note\)/.test(revise.prompt),
    },
    { resumed: 'sess-impl', carriesTheDecision: true, labelStripped: true },
  );
});

test('guidance from the human resumes the worker with a fresh round budget', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, { command: GREEN_WHEN_FLAG, rounds: 1, onExhausted: 'human' });

  runClaude
    .mockImplementationOnce(firstWorker('Added the dropdown.'))
    .mockImplementationOnce((opts: any) => {
      fs.writeFileSync(`${opts.cwd}/green.flag`, '');
      return workerDone('Did what the human asked.')();
    })
    .mockImplementation(parked);

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);
  const q = one<any>('SELECT * FROM questions WHERE run_id = ?', started.id)!;
  assert.equal(q.kind, 'check');

  runner.answerQuestion(q.id, 'Give guidance (add a note)\nNote: the fixture file was renamed, update the import', 1);
  await vi.waitFor(() => assert.equal(stagesOf(started.id)[0].status, 'done'), { timeout: 20_000 });

  const revise = runClaude.mock.calls[1][0];
  assert.equal(revise.resume, 'sess-impl');
  assert.match(revise.prompt, /Their guidance: the fixture file was renamed, update the import/);
  assert.deepEqual(
    stagesOf(started.id)[0].rounds.map((r: any) => r.verdict),
    ['fail', 'pass'],
  );
});

test('the continue policy lets the stage through with the failure on record', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, { command: ALWAYS_RED, rounds: 1, onExhausted: 'continue' });

  runClaude.mockImplementationOnce(firstWorker('Added the dropdown.')).mockImplementation(parked);

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const stage = stagesOf(started.id)[0];
  assert.equal(stage.status, 'done');
  assert.match(stage.summary, /Check not passed \(continued by policy\)/);
  assert.equal(many<any>('SELECT * FROM questions WHERE run_id = ?', started.id).length, 0);
  await vi.waitFor(() => assert.equal(runClaude.mock.calls.length, 2, 'the next stage has started'));
});

test('a judge that gives no verdict is an error, not a rejection: the stage goes through with a note', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, { judge: JUDGE });

  runClaude
    .mockImplementationOnce(firstWorker('Added the dropdown.'))
    .mockImplementationOnce(judgeSays('I ran out of things to say.'))
    .mockImplementation(parked);

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const stage = stagesOf(started.id)[0];
  assert.equal(stage.status, 'done');
  assert.deepEqual(
    stage.rounds.map((r: any) => r.verdict),
    ['error'],
  );
  assert.ok(
    runner.readRunEvents(started.id).some(e => e.type === 'note' && /check could not run/.test(String(e.text))),
  );
});

test('the escalation ladder: after a rejection the worker comes back on the stronger model and effort the check names', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, { judge: JUDGE, rounds: 3, escalate: { model: 'opus', effort: 'high' } });

  runClaude
    .mockImplementationOnce(firstWorker('Added the dropdown.'))
    .mockImplementationOnce(
      judgeSays(
        'FRIDAY_CHECK_RESULT {"verdict":"fail","summary":"Sign out is missing.","findings":[{"file":"src/a.ts","line":12,"issue":"no Sign out","expected":"a Sign out item"}]}',
      ),
    )
    .mockImplementationOnce(workerDone('Added Sign out.'))
    .mockImplementationOnce(judgeSays('FRIDAY_CHECK_RESULT {"verdict":"pass","summary":"Good."}'))
    .mockImplementation(parked);

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const first = runClaude.mock.calls[0][0];
  const revise = runClaude.mock.calls[2][0];
  const stage = stagesOf(started.id)[0];
  assert.deepEqual(
    {
      firstRound: [first.model, first.effort],
      secondRound: [revise.model, revise.effort, revise.resume],
      told:
        /^This round you are running on opus, at high effort, because the previous round did not pass\./.test(
          revise.prompt,
        ) && /no Sign out/.test(revise.prompt),
      stageShows: stage.model,
      status: stage.status,
    },
    {
      firstRound: ['sonnet', undefined],
      secondRound: ['opus', 'high', 'sess-impl'],
      told: true,
      stageShows: 'opus',
      status: 'done',
    },
  );
});

test("a stage names its own effort for its first attempt, and a failed round's escalation still wins", async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(
    projectId,
    { judge: JUDGE, rounds: 3, escalate: { model: 'opus', effort: 'high' } },
    { effort: 'low' },
  );

  runClaude
    .mockImplementationOnce(firstWorker('Added the dropdown.'))
    .mockImplementationOnce(
      judgeSays(
        'FRIDAY_CHECK_RESULT {"verdict":"fail","summary":"Sign out is missing.","findings":[{"file":"src/a.ts","line":12,"issue":"no Sign out","expected":"a Sign out item"}]}',
      ),
    )
    .mockImplementationOnce(workerDone('Added Sign out.'))
    .mockImplementationOnce(judgeSays('FRIDAY_CHECK_RESULT {"verdict":"pass","summary":"Good."}'))
    .mockImplementation(parked);

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const first = runClaude.mock.calls[0][0];
  const revise = runClaude.mock.calls[2][0];
  assert.deepEqual(
    { firstRound: [first.model, first.effort], secondRound: [revise.model, revise.effort] },
    { firstRound: ['sonnet', 'low'], secondRound: ['opus', 'high'] },
  );
});

// A judge is the expensive half of a check, and one that stopped at its own
// turn or time ceiling used to be filed under "the judge never started" - so
// the stage went through unreviewed, having paid for the judge in full.
test('a judge that runs out of turns gets a second pass with a bigger budget, and its verdict counts', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, { judge: JUDGE, onExhausted: 'human' });

  runClaude
    .mockImplementationOnce(firstWorker('Added the dropdown.'))
    .mockImplementationOnce(judgeOutOfTurns())
    .mockImplementationOnce(judgeSays('FRIDAY_CHECK_RESULT {"verdict":"pass","summary":"Both items are there."}'))
    .mockImplementation(parked);

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const first = runClaude.mock.calls[1][0];
  const retry = runClaude.mock.calls[2][0];
  const stage = stagesOf(started.id)[0];
  assert.deepEqual(
    {
      firstBudget: [first.maxTurns, first.timeoutMs],
      // Half again the turns and minutes: enough to finish a verdict it was close
      // to, not enough to make a judge stuck in a loop an expensive one.
      retryBudget: [retry.maxTurns, retry.timeoutMs],
      // Both passes are on the record, and both belong to the same round.
      rounds: stage.rounds.map((r: any) => [r.round, r.verdict]),
      status: stage.status,
    },
    {
      firstBudget: [40, 20 * 60 * 1000],
      retryBudget: [60, 30 * 60 * 1000],
      rounds: [
        [1, 'error'],
        [1, 'pass'],
      ],
      status: 'done',
    },
  );
});

test('a judge that runs out twice leaves the stage unverified, and the policy - not the runner - decides', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, { judge: JUDGE, onExhausted: 'human' });

  runClaude
    .mockImplementationOnce(firstWorker('Added the dropdown.'))
    .mockImplementationOnce(judgeOutOfTurns())
    .mockImplementationOnce(judgeOutOfTurns())
    .mockImplementation(parked);

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const stage = stagesOf(started.id)[0];
  const question = one<any>('SELECT * FROM questions WHERE run_id = ?', started.id);
  const events = runner.readRunEvents(started.id);
  assert.deepEqual(
    {
      status: stage.status,
      asked: question?.kind,
      // The run stops here: nothing may be built on a stage nothing has checked.
      calls: runClaude.mock.calls.length,
      // The old reading - "the check could not run, carry on" - is exactly what
      // let ten minutes and $2.31 of judge buy a green stage.
      shruggedOff: events.some(e => e.type === 'note' && /check could not run/.test(String(e.text))),
      reachedPolicy: events.some(e => e.type === 'check_exhausted'),
    },
    {
      status: 'waiting',
      asked: 'check',
      calls: 3,
      shruggedOff: false,
      reachedPolicy: true,
    },
  );
  assert.match(question.question, /never reviewed/, 'the human is told the work went unchecked, not that it failed');
});

// Run 6's shape exactly: a judge reporting four defects writes past the question's
// 1,800 characters somewhere inside the third, and the buttons underneath decide
// the fate of the ones the reader never saw. The summary stays the summary; the
// verdict itself rides along whole.
test('an exhausted check keeps the whole verdict, not only the part that fits the question', async () => {
  const projectId = makeProject();
  const repoId = makeRepo(projectId);
  const taskId = makeTask(projectId);
  const workflowId = makeWorkflow(projectId, { judge: JUDGE, rounds: 1, onExhausted: 'human' });

  const findings = [1, 2, 3, 4].map(n => ({
    file: `src/f${n}.ts`,
    line: n * 10,
    issue: `defect ${n}: ` + 'the localization catalogue has no entry for this code, '.repeat(12),
    expected: `add the ${n}th entry`,
  }));
  runClaude
    .mockImplementationOnce(firstWorker('Added the dropdown.'))
    .mockImplementationOnce(
      judgeSays(
        'FRIDAY_CHECK_RESULT ' +
          JSON.stringify({
            verdict: 'fail',
            summary: 'Four defects remain in the error-contract path.',
            findings,
          }),
      ),
    )
    .mockImplementation(parked);

  const started = runner.startTask(taskId, workflowId, repoId, null);
  await settled(started.id);

  const q = one<any>('SELECT * FROM questions WHERE run_id = ?', started.id)!;
  const named = (s: string) => findings.filter(f => s.includes(f.file)).map(f => f.file);
  assert.deepEqual(
    {
      kind: q.kind,
      questionIsTheShortOne: q.question.length < (q.full_text ?? '').length,
      questionRanOut: !q.question.includes('src/f4.ts'),
      fullText: named(q.full_text ?? ''),
    },
    {
      kind: 'check',
      questionIsTheShortOne: true,
      questionRanOut: true,
      fullText: ['src/f1.ts', 'src/f2.ts', 'src/f3.ts', 'src/f4.ts'],
    },
  );
});
