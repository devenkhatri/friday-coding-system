import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { one, many, run as dbRun } from '../db.js';
import { nowIso } from '../util.js';
import {
  makeProject,
  makeRepo,
  makeRun,
  makeTask,
  makeVideoTask,
  makeEvidenceSet,
  mockClaude,
} from '../test/fixtures.js';
import { onReview, isDeciding } from './autoMerge.js';

// Auto-merge (docs/autopilot-plan.md, Chunk C): a task that reaches Review on a
// project with auto_merge on is merged by Friday when the mechanical conditions
// hold and counter_merge says merge; otherwise it stays in Review with a reason.

const runClaude = mockClaude();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...(args as [])),
}));

const prState = vi.fn();
const prMergeable = vi.fn();
const mergePr = vi.fn();
const fetchOrigin = vi.fn(async () => {});
const mergeBranch = vi.fn();
const conflictedFiles = vi.fn(async () => [] as string[]);
const mergeInProgress = vi.fn(async () => false);
const concludeMerge = vi.fn(async () => {});
const abortMerge = vi.fn(async () => {});
const push = vi.fn(async () => {});
const defaultBranch = vi.fn(async () => 'main');
vi.mock('./gitops.js', () => ({
  prState: (...args: unknown[]) => prState(...(args as [])),
  prMergeable: (...args: unknown[]) => prMergeable(...(args as [])),
  mergePr: (...args: unknown[]) => mergePr(...(args as [])),
  fetchOrigin: (...args: unknown[]) => fetchOrigin(...(args as [])),
  mergeBranch: (...args: unknown[]) => mergeBranch(...(args as [])),
  conflictedFiles: (...args: unknown[]) => conflictedFiles(...(args as [])),
  mergeInProgress: (...args: unknown[]) => mergeInProgress(...(args as [])),
  concludeMerge: (...args: unknown[]) => concludeMerge(...(args as [])),
  abortMerge: (...args: unknown[]) => abortMerge(...(args as [])),
  push: (...args: unknown[]) => push(...(args as [])),
  defaultBranch: (...args: unknown[]) => defaultBranch(...(args as [])),
  workingDiffVsBase: async () => ({ diff: 'diff --git a/x b/x', untracked: [] as string[] }),
}));

vi.mock('./githubIdentity.js', () => ({
  writeIdentity: async () => ({ token: null, login: null, source: 'none' as const }),
  authorFor: async () => null,
}));

const activity = vi.fn();
const cleanupTaskWorktree = vi.fn(async () => {});
const ensureTaskWorktree = vi.fn();
vi.mock('./runner.js', () => ({
  activity: (...args: unknown[]) => activity(...(args as [])),
  cleanupTaskWorktree: (...args: unknown[]) => cleanupTaskWorktree(...(args as [])),
  ensureTaskWorktree: (...args: unknown[]) => ensureTaskWorktree(...(args as [])),
}));

const workflowDef = {
  name: 'Feature',
  stages: [{ id: 'build', title: 'Build', prompt: 'build it', check: { kind: 'command', command: 'npm test' } }],
};

function passingStages(verdict: 'pass' | 'fail' = 'pass') {
  return [
    {
      id: 'build',
      title: 'Build',
      status: 'done',
      summary: 'Built the dropdown.',
      session_id: 's',
      attempts: 0,
      model: 'sonnet',
      rounds: [
        {
          round: 1,
          kind: 'command',
          verdict,
          summary: 'tests',
          started_at: nowIso(),
          finished_at: nowIso(),
        },
      ],
    },
  ];
}

interface Setup {
  projectId: number;
  taskId: number;
}

// A task in Review with one PR, a passing last check and passed evidence.
function reviewTask(opts: { autoMerge?: boolean; check?: 'pass' | 'fail'; evidence?: boolean } = {}): Setup {
  const project = makeProject({ autoMerge: opts.autoMerge ?? true });
  const repo = makeRepo(project.id, { hasRemote: true });
  const task = makeTask(project.id, { title: 'Add dropdown', status: 'review' });
  const run = makeRun(task.id, project.id, repo.id, {
    branch: `friday/task-${task.id}`,
    worktree: `/tmp/wt-${task.id}`,
    prUrl: 'https://github.com/x/y/pull/9',
    finishedAt: nowIso(),
    workflowDef,
    stages: passingStages(opts.check ?? 'pass'),
  });
  if (opts.evidence !== false) makeEvidenceSet(task.id);
  ensureTaskWorktree.mockResolvedValue(one('SELECT * FROM runs WHERE id = ?', run.id));
  return { projectId: project.id, taskId: task.id };
}

function decision(verdict: 'merge' | 'park', reasoning = 'Looks right.') {
  return {
    promise: Promise.resolve({
      ok: true,
      resultText: `FRIDAY_DECISION ${JSON.stringify({ verdict, reasoning })}`,
      sessionId: 'c',
      costUsd: 0.01,
    }),
    cancel: vi.fn(),
  };
}

const status = (taskId: number): string =>
  one<{ status: string }>('SELECT status FROM tasks WHERE id = ?', taskId)!.status;
const decisions = (taskId: number) =>
  many<{ kind: string; verdict: string; reasoning: string; cost_usd: number }>(
    'SELECT kind, verdict, reasoning, cost_usd FROM decisions WHERE task_id = ? ORDER BY id',
    taskId,
  );

async function settled(taskId: number): Promise<void> {
  await vi.waitFor(() => assert.equal(isDeciding(taskId), false));
}

beforeEach(() => {
  for (const fn of [
    runClaude,
    prState,
    prMergeable,
    mergePr,
    fetchOrigin,
    mergeBranch,
    conflictedFiles,
    mergeInProgress,
    concludeMerge,
    abortMerge,
    push,
    defaultBranch,
    activity,
    cleanupTaskWorktree,
    ensureTaskWorktree,
  ])
    fn.mockReset();
  conflictedFiles.mockResolvedValue([]);
  mergeInProgress.mockResolvedValue(false);
  fetchOrigin.mockResolvedValue(undefined);
  push.mockResolvedValue(undefined);
  prState.mockResolvedValue({ state: 'OPEN', mergedAt: null });
  prMergeable.mockResolvedValue({ mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' });
  mergePr.mockResolvedValue({ ok: true });
  for (const t of ['decisions', 'evidence_sets', 'runs', 'tasks', 'comments', 'task_activity', 'repos', 'projects']) {
    dbRun(`DELETE FROM ${t}`);
  }
});

test('with auto-merge off (the default) nothing happens: no agent, no decision, task stays in Review', async () => {
  const { taskId } = reviewTask({ autoMerge: false });
  onReview(taskId);
  await settled(taskId);
  assert.equal(runClaude.mock.calls.length, 0);
  assert.equal(mergePr.mock.calls.length, 0);
  assert.deepEqual(decisions(taskId), []);
  assert.equal(status(taskId), 'review');
});

test('with auto-merge on and a pass verdict, the task merges with the project method and lands done', async () => {
  const { projectId, taskId } = reviewTask();
  dbRun(`UPDATE projects SET merge_method = 'rebase' WHERE id = ?`, projectId);
  runClaude.mockReturnValueOnce(decision('merge', 'The diff matches the ticket and the recording shows it.'));

  onReview(taskId);
  await vi.waitFor(() => assert.equal(status(taskId), 'done'));
  await settled(taskId);

  assert.equal(runClaude.mock.calls.length, 1);
  assert.equal(runClaude.mock.calls[0][0].allowedTools.includes('Edit'), false, 'the counter agent is read-only');
  const args = mergePr.mock.calls[0];
  assert.equal(args[1], 'https://github.com/x/y/pull/9');
  assert.equal((args[3] as { method: string }).method, 'rebase');
  assert.deepEqual(
    decisions(taskId).map(d => [d.kind, d.verdict, d.reasoning, d.cost_usd]),
    [['merge', 'merge', 'The diff matches the ticket and the recording shows it.', 0.01]],
  );
  assert.equal(cleanupTaskWorktree.mock.calls.length, 1);
});

test('squash is the method when the project never chose one', async () => {
  const { taskId } = reviewTask();
  runClaude.mockReturnValueOnce(decision('merge'));
  onReview(taskId);
  await vi.waitFor(() => assert.equal(status(taskId), 'done'));
  const opts = mergePr.mock.calls[0][3] as { method: string; subject: string };
  assert.deepEqual({ method: opts.method, subject: opts.subject }, { method: 'squash', subject: 'Add dropdown' });
});

test('a park leaves the task in Review with the reason on record, and merges nothing', async () => {
  const { taskId } = reviewTask();
  runClaude.mockReturnValueOnce(decision('park', 'The diff touches billing, which the ticket never mentions.'));
  onReview(taskId);
  await settled(taskId);

  assert.equal(status(taskId), 'review');
  assert.equal(mergePr.mock.calls.length, 0);
  assert.deepEqual(
    decisions(taskId).map(d => [d.kind, d.verdict, d.reasoning]),
    [['merge', 'park', 'The diff touches billing, which the ticket never mentions.']],
  );
  assert.ok(
    activity.mock.calls.some(c => c[2] === 'autopilot_decided' && c[3].kind === 'merge' && c[3].verdict === 'park'),
  );
});

test('an unreadable or wrong-shaped verdict reads as a park, never a merge', async () => {
  const { taskId } = reviewTask();
  runClaude.mockReturnValueOnce({
    promise: Promise.resolve({ ok: true, resultText: 'FRIDAY_DECISION {"verdict":"approve"}', sessionId: 'c' }),
    cancel: vi.fn(),
  });
  onReview(taskId);
  await settled(taskId);
  assert.equal(status(taskId), 'review');
  assert.equal(mergePr.mock.calls.length, 0);
  assert.equal(decisions(taskId)[0].verdict, 'park');
});

test('a failed last check never merges and never calls the agent', async () => {
  const { taskId } = reviewTask({ check: 'fail' });
  onReview(taskId);
  await settled(taskId);
  assert.equal(runClaude.mock.calls.length, 0);
  assert.equal(mergePr.mock.calls.length, 0);
  assert.equal(status(taskId), 'review');
  const [d] = decisions(taskId);
  assert.equal(d.verdict, 'park');
  assert.match(d.reasoning, /check .*did not pass/);
});

test('missing evidence never merges and never calls the agent', async () => {
  const { taskId } = reviewTask({ evidence: false });
  onReview(taskId);
  await settled(taskId);
  assert.equal(runClaude.mock.calls.length, 0);
  assert.equal(mergePr.mock.calls.length, 0);
  assert.match(decisions(taskId)[0].reasoning, /No evidence/);
});

test('a failed evidence recording never merges', async () => {
  const { taskId } = reviewTask({ evidence: false });
  makeEvidenceSet(taskId, { status: 'failed' });
  onReview(taskId);
  await settled(taskId);
  assert.equal(runClaude.mock.calls.length, 0);
  assert.match(decisions(taskId)[0].reasoning, /evidence recording failed/);
});

test('a closed pull request is not merged and the agent is not asked', async () => {
  const { taskId } = reviewTask();
  prState.mockResolvedValue({ state: 'CLOSED', mergedAt: null });
  onReview(taskId);
  await settled(taskId);
  assert.equal(runClaude.mock.calls.length, 0);
  assert.equal(mergePr.mock.calls.length, 0);
  assert.match(decisions(taskId)[0].reasoning, /is closed/);
});

test('a video task in Review is skipped: no decision, no "no pull request" park, no agent', async () => {
  const project = makeProject({ autoMerge: true });
  const task = makeVideoTask(project.id, { title: 'A film', status: 'review' });
  onReview(task.id);
  await settled(task.id);
  assert.equal(runClaude.mock.calls.length, 0);
  assert.deepEqual(decisions(task.id), []);
  assert.equal(status(task.id), 'review');
});

test('a task with no pull request is left in Review', async () => {
  const { taskId } = reviewTask();
  dbRun('UPDATE runs SET pr_url = NULL WHERE task_id = ?', taskId);
  onReview(taskId);
  await settled(taskId);
  assert.equal(runClaude.mock.calls.length, 0);
  assert.match(decisions(taskId)[0].reasoning, /no pull request/);
});

test('a conflict is resolved by the merge_all path, the agent decides again on the result, then it merges', async () => {
  const { taskId } = reviewTask();
  prMergeable
    .mockResolvedValueOnce({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }) // the precondition look
    .mockResolvedValueOnce({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }) // tryMerge
    .mockResolvedValue({ mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' });
  mergeBranch.mockResolvedValueOnce({ ok: false, conflicts: ['a.txt'] });
  runClaude
    .mockReturnValueOnce(decision('merge', 'First look: sound.'))
    .mockReturnValueOnce({ promise: Promise.resolve({ ok: true, resultText: 'resolved' }), cancel: vi.fn() })
    .mockReturnValueOnce(decision('merge', 'Second look: the resolution kept both sides.'));

  onReview(taskId);
  await vi.waitFor(() => assert.equal(status(taskId), 'done'));
  await settled(taskId);

  assert.equal(runClaude.mock.calls.length, 3, 'decide, resolve, decide again');
  assert.equal(push.mock.calls.length, 1, 'the resolved branch was pushed');
  assert.deepEqual(
    decisions(taskId).map(d => [d.verdict, d.reasoning]),
    [
      ['merge', 'First look: sound.'],
      ['merge', 'Second look: the resolution kept both sides.'],
    ],
  );
});

test('after a resolved conflict the agent may park, and the task stays in Review', async () => {
  const { taskId } = reviewTask();
  prMergeable
    .mockResolvedValueOnce({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' })
    .mockResolvedValueOnce({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' })
    .mockResolvedValue({ mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' });
  mergeBranch.mockResolvedValueOnce({ ok: false, conflicts: ['a.txt'] });
  runClaude
    .mockReturnValueOnce(decision('merge'))
    .mockReturnValueOnce({ promise: Promise.resolve({ ok: true, resultText: 'resolved' }), cancel: vi.fn() })
    .mockReturnValueOnce(decision('park', 'The resolution dropped the new validation.'));

  onReview(taskId);
  await settled(taskId);
  assert.equal(status(taskId), 'review');
  assert.equal(mergePr.mock.calls.length, 0);
  assert.deepEqual(
    decisions(taskId).map(d => d.verdict),
    ['merge', 'park'],
  );
});

test('a second conflict parks: it is not resolved again', async () => {
  const { taskId } = reviewTask();
  const conflicting = { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' };
  prMergeable
    .mockResolvedValueOnce(conflicting) // the precondition look
    .mockResolvedValueOnce(conflicting) // the first merge attempt
    .mockResolvedValueOnce({ mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' }) // the look after resolving
    .mockResolvedValue(conflicting); // the retry, and its recheck
  mergeBranch.mockResolvedValueOnce({ ok: false, conflicts: ['a.txt'] });
  runClaude
    .mockReturnValueOnce(decision('merge'))
    .mockReturnValueOnce({ promise: Promise.resolve({ ok: true, resultText: 'resolved' }), cancel: vi.fn() })
    .mockReturnValue(decision('merge'));

  onReview(taskId);
  await settled(taskId);
  assert.equal(status(taskId), 'review');
  assert.equal(mergeBranch.mock.calls.length, 1, 'resolved once, not twice');
  assert.equal(mergePr.mock.calls.length, 0);
  const last = decisions(taskId).at(-1)!;
  assert.equal(last.verdict, 'park');
});

test('a merge that fails on GitHub leaves the task in Review with the error as a decision', async () => {
  const { taskId } = reviewTask();
  runClaude.mockReturnValueOnce(decision('merge'));
  mergePr.mockResolvedValue({ ok: false, error: 'branch protection: review required' });
  onReview(taskId);
  await settled(taskId);
  assert.equal(status(taskId), 'review');
  assert.deepEqual(
    decisions(taskId).map(d => d.verdict),
    ['merge', 'park'],
  );
  assert.match(decisions(taskId)[1].reasoning, /branch protection/);
});

test('auto-merge acts on a task whether or not Autopilot drives it', async () => {
  const { projectId, taskId } = reviewTask();
  dbRun('UPDATE projects SET autopilot = 0 WHERE id = ?', projectId);
  dbRun(`UPDATE tasks SET autopilot_mode = 'off' WHERE id = ?`, taskId);
  runClaude.mockReturnValueOnce(decision('merge'));
  onReview(taskId);
  await vi.waitFor(() => assert.equal(status(taskId), 'done'));
});

test('a restart re-asks about a merge decision it cut short, on the same row', async () => {
  const { projectId, taskId } = reviewTask();
  const runId = one<{ id: number }>('SELECT id FROM runs WHERE task_id = ?', taskId)!.id;
  dbRun(
    `INSERT INTO decisions (project_id, task_id, run_id, question_id, stage_id, kind, verdict, reasoning, created_at)
     VALUES (?, ?, ?, NULL, 'merge', 'merge', 'pending', '', ?)`,
    projectId,
    taskId,
    runId,
    nowIso(),
  );
  runClaude.mockReturnValueOnce(decision('merge', 'Sound.'));
  const { recoverPendingMerges } = await import('./autoMerge.js');
  recoverPendingMerges();
  await vi.waitFor(() => assert.equal(status(taskId), 'done'));
  await settled(taskId);
  assert.deepEqual(
    decisions(taskId).map(d => [d.verdict, d.reasoning]),
    [['merge', 'Sound.']],
  );
});

test('a second conflict on an Autopilot project pauses it: one unresolvable merge is enough', async () => {
  const { projectId, taskId } = reviewTask();
  dbRun('UPDATE projects SET autopilot = 1 WHERE id = ?', projectId);
  const conflicting = { mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' };
  prMergeable
    .mockResolvedValueOnce(conflicting)
    .mockResolvedValueOnce(conflicting)
    .mockResolvedValueOnce({ mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN' })
    .mockResolvedValue(conflicting);
  mergeBranch.mockResolvedValueOnce({ ok: false, conflicts: ['a.txt'] });
  runClaude
    .mockReturnValueOnce(decision('merge'))
    .mockReturnValueOnce({ promise: Promise.resolve({ ok: true, resultText: 'resolved' }), cancel: vi.fn() })
    .mockReturnValue(decision('merge'));

  onReview(taskId);
  await settled(taskId);
  assert.equal(status(taskId), 'review');
  const p = one<{ autopilot_paused_reason: string | null }>(
    'SELECT autopilot_paused_reason FROM projects WHERE id = ?',
    projectId,
  )!;
  assert.ok((p.autopilot_paused_reason ?? '').includes(`merge could not be completed (task #${taskId})`));
});

test('a merge GitHub refuses pauses an Autopilot project; with Autopilot off it only parks the task', async () => {
  for (const autopilot of [true, false]) {
    const { projectId, taskId } = reviewTask();
    dbRun('UPDATE projects SET autopilot = ? WHERE id = ?', autopilot ? 1 : 0, projectId);
    runClaude.mockReturnValueOnce(decision('merge'));
    mergePr.mockResolvedValue({ ok: false, error: 'branch protection: review required' });
    onReview(taskId);
    await settled(taskId);
    const p = one<{ autopilot_paused_reason: string | null }>(
      'SELECT autopilot_paused_reason FROM projects WHERE id = ?',
      projectId,
    )!;
    assert.equal(p.autopilot_paused_reason != null, autopilot);
  }
});
