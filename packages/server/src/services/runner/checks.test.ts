import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { one } from '../../db.js';
import type { ProjectRow } from '../../db/rows.js';
import * as memory from '../memory.js';
import * as learning from '../learning.js';
import type { WorkflowDef, StageDef } from '../../workflow-schema.js';
import { makeOwner, makeProject, makeRepo, makeTask, makeRun, mockClaude } from '../../test/fixtures.js';
import { runCheck } from './checks.js';
import { takeBaseline } from './baseline.js';
import { readRunEvents } from './events.js';
import { getRun, getStages, type RoundState, type StageState } from './state.js';

// The judge's prompt assembly (docs/workflow-speed-plan.md, Phase 4): it keeps
// the team's standing memory but never the lessons block - a lesson is a rule
// to apply while doing the work, and the judge only ever reviews work already
// done - and its own protocol block carries only the FRIDAY_CHECK_RESULT
// marker, never the worker's FRIDAY_QUESTION/evidence rules.

const runClaude = mockClaude();
vi.mock('../claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

vi.mock('../gitops.js', () => ({
  workingDiffVsBase: async () => ({ diff: '+++ b/src/a.ts\n+export const a = 1;\n', untracked: [] }),
}));

function judgeHandle(resultText: string) {
  return {
    pid: 1,
    outFile: '',
    cancel: vi.fn(),
    promise: Promise.resolve({ ok: true, sessionId: 's-judge', costUsd: 0.1, resultText }),
  };
}

const JUDGE = {
  model: 'opus',
  prompt: 'judge it',
  allowedTools: ['Read', 'Glob', 'Grep', 'Bash'],
  maxTurns: 40,
  timeoutMin: 20,
};

const stageWithJudge = (): StageDef => ({
  id: 'implement',
  title: 'Implement',
  model: 'sonnet',
  permissionMode: 'acceptEdits',
  allowedTools: ['Read', 'Edit'],
  gate: 'auto',
  retry: 0,
  maxTurns: 40,
  timeoutMin: 25,
  prompt: 'implement the change',
  check: { rounds: 1, onExhausted: 'fail', judge: JUDGE },
});

const stageWithCommand = (command: string, withJudge = false): StageDef => ({
  id: 'implement',
  title: 'Implement',
  model: 'sonnet',
  permissionMode: 'acceptEdits',
  allowedTools: ['Read', 'Edit'],
  gate: 'auto',
  retry: 0,
  maxTurns: 40,
  timeoutMin: 5,
  prompt: 'implement the change',
  check: { rounds: 1, onExhausted: 'fail', command, ...(withJudge ? { judge: JUDGE } : {}) },
});

function workflowOf(stage: StageDef): WorkflowDef {
  return {
    name: 'Feature',
    description: '',
    stages: [stage],
    finalize: { commit: true, pr: 'auto' },
    reflection: false,
  };
}

let ownerId = 0;
let projectId = 0;
let project: ProjectRow;
let projectRoot = '';
let worktree = '';

beforeEach(() => {
  runClaude.mockReset();
  ownerId = makeOwner().id;
  projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-checks-proj-'));
  projectId = makeProject({ owner: ownerId, rootPath: projectRoot }).id;
  project = one<ProjectRow>('SELECT * FROM projects WHERE id = ?', projectId)!;
  worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'friday-checks-wt-'));
});

// Builds a run for `stage` (the sole stage of a one-stage workflow) with a
// fresh repo and task, ready to hand to runCheck. `stageOverrides` seeds
// extra fields onto that one stage's state - a check.baseline test uses it to
// plant `baseline_output` the way stage.ts's takeBaseline would have, without
// going through a full stage run.
function setUpRun(
  stage: StageDef,
  stageOverrides: Partial<StageState> = {},
): { run: ReturnType<typeof makeRun>; wf: WorkflowDef } {
  const wf = workflowOf(stage);
  const repo = makeRepo(projectId, { name: 'web' });
  const task = makeTask(projectId, { title: 'Add a widget', status: 'running', createdBy: ownerId });
  const run = makeRun(task.id, projectId, repo.id, {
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
        ...stageOverrides,
      },
    ],
    worktree,
    startedBy: ownerId,
  });
  return { run, wf };
}

test('the judge prompt keeps memory but drops the lessons block and the worker protocol', async () => {
  memory.writeFile('project', project, 'always', 'Always remember this standing rule.');
  // The stage's derived categories include 'architecture' (implement ->
  // architecture, data, ui, tooling), so this lesson would reach a worker's
  // prompt - the judge must never see it.
  learning.upsertLesson(projectId, {
    tier: 'project',
    situation: 'implementing a form',
    rule: 'validate on blur',
    category: 'architecture',
    confidence: 0.9,
  });

  const stage = stageWithJudge();
  const wf = workflowOf(stage);
  const repo = makeRepo(projectId, { name: 'web' });
  const task = makeTask(projectId, { title: 'Add a widget', status: 'running', createdBy: ownerId });
  const run = makeRun(task.id, projectId, repo.id, {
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
    worktree,
    startedBy: ownerId,
  });

  let captured: any = null;
  runClaude.mockImplementationOnce((opts: any) => {
    captured = opts;
    return judgeHandle('FRIDAY_CHECK_RESULT {"verdict":"pass","summary":"Looks good."}');
  });

  const verdict = await runCheck(run.id, wf, stage, 1, 'Added the widget.', () => {});

  assert.equal(verdict.verdict, 'pass');
  assert.ok(captured, 'the judge was launched');
  assert.match(captured.prompt, /## Memory/, 'the memory block is present');
  assert.match(captured.prompt, /Always remember this standing rule\./);
  assert.doesNotMatch(captured.prompt, /## Lessons that apply here/, 'the lessons block never reaches the judge');
  assert.doesNotMatch(captured.prompt, /validate on blur/, "the lesson's own text is absent too");
  assert.doesNotMatch(
    captured.prompt,
    /FRIDAY_QUESTION/,
    'the worker protocol (decision questions) is not in the judge prompt',
  );
  assert.doesNotMatch(
    captured.prompt,
    /## Protocols \(mandatory\)/,
    "the worker's own protocol block is not in the judge prompt",
  );
  assert.match(captured.prompt, /FRIDAY_CHECK_RESULT/, "the judge's own result marker is there");
});

// The judge protocol block carries the "already run" sentence naming the
// stage's own check command, but only when there is one
// (docs/workflow-simplification-plan.md, Phase 1c): a judge-only stage never
// had a command run before it, so telling it not to re-run one would be
// wrong.
test('the judge prompt names the command it must not re-run, only when the stage has one', async () => {
  const withCommand = stageWithCommand('npm run typecheck && npm test', true);
  const { run: runWithCommand, wf: wfWithCommand } = setUpRun(withCommand);

  let capturedWithCommand: any = null;
  runClaude.mockImplementationOnce((opts: any) => {
    capturedWithCommand = opts;
    return judgeHandle('FRIDAY_CHECK_RESULT {"verdict":"pass","summary":"Looks good."}');
  });

  await runCheck(runWithCommand.id, wfWithCommand, withCommand, 1, 'Done.', () => {});

  assert.ok(capturedWithCommand, 'the judge was launched');
  assert.match(
    capturedWithCommand.prompt,
    /The command check has already run npm run typecheck && npm test and it was green before you were started; do not re-run it\./,
  );

  const judgeOnly = stageWithJudge();
  const { run: runJudgeOnly, wf: wfJudgeOnly } = setUpRun(judgeOnly);

  let capturedJudgeOnly: any = null;
  runClaude.mockImplementationOnce((opts: any) => {
    capturedJudgeOnly = opts;
    return judgeHandle('FRIDAY_CHECK_RESULT {"verdict":"pass","summary":"Looks good."}');
  });

  await runCheck(runJudgeOnly.id, wfJudgeOnly, judgeOnly, 1, 'Done.', () => {});

  assert.ok(capturedJudgeOnly, 'the judge was launched');
  assert.doesNotMatch(capturedJudgeOnly.prompt, /already run/, 'a judge-only stage never ran a command first');
});

// A check command that names a script this repository's package.json never
// promised (npm's own "Missing script:" error) is not a defect in the work -
// it is the workflow's check command assuming a differently-scripted
// repository. It should skip, not fail, and let the judge still review the
// work rather than short-circuiting the round entirely.
const MISSING_SCRIPT_COMMAND = 'node -e "console.error(\'npm error Missing script: typecheck\'); process.exit(1)"';
const REAL_FAILURE_COMMAND = 'node -e "console.log(\'2 failed\'); process.exit(1)"';
const NPM_COMMAND = 'npm run typecheck';
const NON_NPM_COMMAND = 'node -e "process.exit(0)"';

test('a missing npm script skips the command check and still lets the judge run', async () => {
  const stage = stageWithCommand(MISSING_SCRIPT_COMMAND, true);
  const { run, wf } = setUpRun(stage);

  runClaude.mockImplementationOnce(() => judgeHandle('FRIDAY_CHECK_RESULT {"verdict":"pass","summary":"Looks good."}'));

  const rounds: RoundState[] = [];
  const verdict = await runCheck(run.id, wf, stage, 1, 'Added the widget.', r => rounds.push(r));

  assert.equal(verdict.verdict, 'pass', 'the judge still ran and passed the work');
  assert.deepEqual(
    rounds.map(r => [r.kind, r.verdict]),
    [
      ['command', 'skipped'],
      ['judge', 'pass'],
    ],
  );
  const events = readRunEvents(run.id);
  assert.ok(
    events.some(
      e =>
        e.type === 'check_result' &&
        e.kind === 'command' &&
        e.verdict === 'skipped' &&
        /typecheck/.test(String(e.summary)),
    ),
    'the command round is recorded as skipped, naming the missing script',
  );
  assert.ok(
    events.some(e => e.type === 'note' && /typecheck/.test(String(e.text)) && /check command/i.test(String(e.text))),
    'a note tells the human to add the script or edit the check command',
  );
});

test('a genuine command failure still fails the check', async () => {
  const stage = stageWithCommand(REAL_FAILURE_COMMAND);
  const { run, wf } = setUpRun(stage);

  const rounds: RoundState[] = [];
  const verdict = await runCheck(run.id, wf, stage, 1, 'Added the widget.', r => rounds.push(r));

  assert.equal(verdict.verdict, 'fail');
  assert.deepEqual(
    rounds.map(r => [r.kind, r.verdict]),
    [['command', 'fail']],
  );
  assert.equal(runClaude.mock.calls.length, 0, 'a real failure never reaches the judge');
});

test('an npm command with no package.json in the worktree skips without running it', async () => {
  const stage = stageWithCommand(NPM_COMMAND);
  const { run, wf } = setUpRun(stage);
  assert.equal(fs.existsSync(path.join(worktree, 'package.json')), false);

  const rounds: RoundState[] = [];
  const verdict = await runCheck(run.id, wf, stage, 1, 'Added the widget.', r => rounds.push(r));

  assert.equal(verdict.verdict, 'pass', 'no judge configured, so a skip proceeds straight to done');
  assert.deepEqual(
    rounds.map(r => [r.kind, r.verdict]),
    [['command', 'skipped']],
  );
  const events = readRunEvents(run.id);
  assert.ok(
    events.some(e => e.type === 'note' && /package\.json/.test(String(e.text))),
    'the note explains the repository has no package.json',
  );
});

test('a non-npm command with no package.json in the worktree runs normally', async () => {
  const stage = stageWithCommand(NON_NPM_COMMAND);
  const { run, wf } = setUpRun(stage);
  assert.equal(fs.existsSync(path.join(worktree, 'package.json')), false);

  const rounds: RoundState[] = [];
  const verdict = await runCheck(run.id, wf, stage, 1, 'Added the widget.', r => rounds.push(r));

  assert.equal(verdict.verdict, 'pass');
  assert.deepEqual(
    rounds.map(r => [r.kind, r.verdict]),
    [['command', 'pass']],
  );
});

// The judge's "decision" field: the one thing a fail verdict may carry that
// no fix round can clear. It is parsed and trimmed on a fail, ignored on a
// pass, and absent by default, so stage.ts can tell "ask the person now" from
// an ordinary rejection by its presence alone. The protocol block that asks
// for it is on every judge prompt.
test('a judge fail carries its decision, and an ordinary fail or a pass carries none', async () => {
  const stage = stageWithJudge();
  const { run, wf } = setUpRun(stage);

  let captured: any = null;
  runClaude.mockImplementationOnce((opts: any) => {
    captured = opts;
    return judgeHandle(
      'FRIDAY_CHECK_RESULT {"verdict":"fail","summary":"Blocked on a choice.","findings":[{"file":"src/a.ts","line":1,"issue":"ambiguous","expected":"either"}],"decision":"  Keep drafts on Sign out, or discard them?  "}',
    );
  });
  const blocked = await runCheck(run.id, wf, stage, 1, 'Added the widget.', () => {});

  runClaude.mockImplementationOnce(() =>
    judgeHandle(
      'FRIDAY_CHECK_RESULT {"verdict":"fail","summary":"Missing item.","findings":[{"file":"src/a.ts","line":1,"issue":"missing","expected":"present"}]}',
    ),
  );
  const ordinary = await runCheck(run.id, wf, stage, 2, 'Added the widget.', () => {});

  runClaude.mockImplementationOnce(() =>
    judgeHandle('FRIDAY_CHECK_RESULT {"verdict":"pass","summary":"Fine.","decision":"ignored on a pass"}'),
  );
  const passed = await runCheck(run.id, wf, stage, 3, 'Added the widget.', () => {});

  assert.deepEqual(
    {
      blocked: blocked.verdict === 'fail' ? blocked.decision : 'not a fail',
      ordinary: ordinary.verdict === 'fail' ? ordinary.decision : 'not a fail',
      passed: passed.verdict,
      protocolAsksForIt: /"decision":"the choice/.test(captured.prompt) && /Never use "decision"/.test(captured.prompt),
    },
    {
      blocked: 'Keep drafts on Sign out, or discard them?',
      ordinary: null,
      passed: 'pass',
      protocolAsksForIt: true,
    },
  );
});

// check.baseline (docs/workflow-simplification-plan.md, Phase 3): a check
// whose command must produce the same result before and after the stage, not
// merely a green one after - what Refactor's separate baseline and prove
// stages used to do by hand.
test('check.baseline: taking it records the command result on the stage and notes it on the timeline', async () => {
  const stage = stageWithCommand(REAL_FAILURE_COMMAND);
  stage.check!.baseline = true;
  const { run } = setUpRun(stage);

  await takeBaseline(getRun(run.id)!, 0, stage, {});

  const stored = getStages(getRun(run.id)!)[0].baseline_output;
  assert.ok(stored, 'the baseline is stored on the stage state');
  assert.equal(stored.code, 1);
  assert.equal(stored.timedOut, false);
  assert.match(stored.output, /2 failed/);

  const events = readRunEvents(run.id);
  assert.ok(
    events.some(
      e => e.type === 'note' && /Baseline taken/.test(String(e.text)) && /exited with code 1/.test(String(e.text)),
    ),
    'a note on the timeline says the baseline was taken, and what it found',
  );
});

test('check.baseline: identical output after the stage passes, even though the baseline itself was red', async () => {
  const stage = stageWithCommand(REAL_FAILURE_COMMAND);
  stage.check!.baseline = true;
  const { run, wf } = setUpRun(stage, { baseline_output: { code: 1, output: '2 failed\n', timedOut: false } });

  const rounds: RoundState[] = [];
  const verdict = await runCheck(run.id, wf, stage, 1, 'Added the widget.', r => rounds.push(r));

  assert.equal(verdict.verdict, 'pass', 'the same result as the baseline is a pass, red baseline and all');
  assert.deepEqual(
    rounds.map(r => [r.kind, r.verdict]),
    [['command', 'pass']],
  );
});

test('check.baseline: different output after the stage fails, with both outputs in the brief', async () => {
  const stage = stageWithCommand(REAL_FAILURE_COMMAND);
  stage.check!.baseline = true;
  const { run, wf } = setUpRun(stage, {
    baseline_output: { code: 1, output: 'everything was fine before\n', timedOut: false },
  });

  const rounds: RoundState[] = [];
  const verdict = await runCheck(run.id, wf, stage, 1, 'Added the widget.', r => rounds.push(r));

  assert.equal(verdict.verdict, 'fail');
  assert.deepEqual(
    rounds.map(r => [r.kind, r.verdict]),
    [['command', 'fail']],
  );
  if (verdict.verdict === 'fail') {
    assert.match(verdict.human, /no longer matches its baseline/);
    assert.match(verdict.human, /Baseline output \(tail\):[\s\S]*everything was fine before/);
    assert.match(verdict.human, /Current output \(tail\):[\s\S]*2 failed/);
    assert.match(verdict.brief, /Baseline output \(tail\):[\s\S]*everything was fine before/);
    assert.match(verdict.brief, /Current output \(tail\):[\s\S]*2 failed/);
  }
});

test('check.baseline: a changed exit status fails even when the output text matches after normalizing', async () => {
  const stage = stageWithCommand(REAL_FAILURE_COMMAND);
  stage.check!.baseline = true;
  // Same text as REAL_FAILURE_COMMAND prints (digits normalized away), but a
  // baseline exit code of 0 instead of the 1 this command actually exits with.
  const { run, wf } = setUpRun(stage, { baseline_output: { code: 0, output: '2 failed\n', timedOut: false } });

  const rounds: RoundState[] = [];
  const verdict = await runCheck(run.id, wf, stage, 1, 'Added the widget.', r => rounds.push(r));

  assert.equal(verdict.verdict, 'fail', 'the exit status differs, so it fails despite matching output text');
  if (verdict.verdict === 'fail') assert.match(verdict.human, /no longer matches its baseline/);
});

test("check.baseline: a stage with no baseline flag keeps today's plain pass/fail behavior", async () => {
  const stage = stageWithCommand(REAL_FAILURE_COMMAND);
  // baseline_output present on the stage state, but check.baseline itself is
  // not set - it must be ignored, the same as if it were never written.
  const { run, wf } = setUpRun(stage, { baseline_output: { code: 1, output: '2 failed\n', timedOut: false } });

  const rounds: RoundState[] = [];
  const verdict = await runCheck(run.id, wf, stage, 1, 'Added the widget.', r => rounds.push(r));

  assert.equal(verdict.verdict, 'fail', 'an ordinary command failure is still a fail, baseline field or not');
  if (verdict.verdict === 'fail') assert.doesNotMatch(verdict.human, /baseline/i);
});
