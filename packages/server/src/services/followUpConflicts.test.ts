import { test, vi, beforeEach, afterAll } from 'vitest';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { insert, one, run as dbRun } from '../db.js';
import { nowIso } from '../util.js';
import type { ClaudeOptions, ClaudeResult } from './claude.js';
import { git, conflictedFiles, mergeInProgress } from './gitops.js';
import * as runner from './runner.js';

// Task #80. Runs 97, 100, 105 (and 108) all failed the same way:
//
//   error max turns - terminal reason: max_turns - Reached maximum number of turns (60)
//
// Every one of them was the SAME job. Friday's board has a "Fix conflicts" button
// (web/src/pages/Board.tsx -> FIX_CONFLICTS_INSTRUCTION in web/src/api.ts) that
// files this canned follow-up:
//
//   "This branch has merge conflicts with its base branch. Merge the latest base
//    branch into this branch and resolve every conflict, keeping the intent of
//    both sides. ..."
//
// followups rows 12-23 in data/friday.db are that one instruction, thirteen times
// over. maybeStartFollowUps() (runner.ts) then routes it through the synthesized
// "Follow-up" workflow, whose single "revise" stage is sized for SMALL edits:
// maxTurns 60, retry 1, and a prompt that opens with "The work on this branch is
// already complete and reviewed. Apply ONLY the small follow-up changes below;
// touch nothing else" and "Keep each change minimal".
//
// So the agent has to do by hand what Friday already does in code: run the merge,
// discover the conflicted files, resolve them, verify, conclude the merge. From
// the transcripts in data/runs, each of those sessions burned its entire budget
// on exactly that (num_turns 61, terminal_reason "max_turns"), and every Bash call
// in run-100-revise-a2 / run-105-revise-a2 was the agent re-grepping for
// "<<<<<<<" file by file to find out where it was.
//
// Friday's OWN merge reconciler does the same job the other way round
// (reconcileMerge, runner.ts): git performs the merge, the prompt names the
// conflicted files up front, and a hard post-check aborts the merge if any
// conflict is left unresolved. The follow-up path has none of that - not the
// mechanical merge, and not the post-check. These two tests pin both halves.

const runClaude = vi.fn();
vi.mock('./claude.js', () => ({
  runClaude: (...args: unknown[]) => runClaude(...args),
  killTree: () => {},
}));

// gitops is deliberately NOT mocked: this bug lives in what git is left holding
// when a revise session stops, so the test drives real repos and real merges.
vi.mock('./githubIdentity.js', () => ({
  writeIdentity: async () => ({ token: null, login: null, source: 'none' }),
  authorFor: async () => null,
  unresolvedNote: () => '',
  forgetAuthor: () => {},
}));

// The exact instruction the "Fix conflicts" button sends, copied from
// packages/web/src/api.ts (FIX_CONFLICTS_INSTRUCTION).
const FIX_CONFLICTS_INSTRUCTION =
  'This branch has merge conflicts with its base branch. Merge the latest base branch into this branch and resolve every conflict, keeping the intent of both sides. Then run the cheapest relevant check (typecheck, build, or the tests around the conflicted files) to confirm the resolution holds. Change nothing else.';

// What claude.ts hands back when the CLI stops on --max-turns: no result text at
// all, so no FRIDAY_STAGE_RESULT marker. Verbatim shape of the `result` line at
// the end of data/runs/run-105-revise-a1-1788339876424.jsonl.
const TURN_CEILING: ClaudeResult = {
  ok: false,
  resultText: '',
  sessionId: 'sess-revise',
  costUsd: 2.31,
  error: 'error max turns - terminal reason: max_turns - Reached maximum number of turns (60)',
  terminalReason: 'max_turns',
};

const tempDirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// A finished task whose branch has drifted behind its base: main and the branch
// both changed the same line, which is exactly the state the "Fix conflicts"
// button exists for.
async function conflictedTask(): Promise<{ projectId: number; taskId: number; repoDir: string; worktree: string }> {
  const repoDir = tempDir('friday-conflict-repo-');
  await git(['init', '-q', '-b', 'main'], repoDir);
  await git(['config', 'user.email', 'test@example.com'], repoDir);
  await git(['config', 'user.name', 'Test'], repoDir);
  await git(['config', 'core.autocrlf', 'false'], repoDir);
  fs.writeFileSync(path.join(repoDir, 'greeting.ts'), 'export const greeting = "base";\n');
  await git(['add', '-A'], repoDir);
  await git(['commit', '-q', '-m', 'initial'], repoDir);

  await git(['branch', 'friday/task-branch'], repoDir);
  // A sibling PR lands on main and touches the same line.
  fs.writeFileSync(path.join(repoDir, 'greeting.ts'), 'export const greeting = "from main";\n');
  await git(['add', '-A'], repoDir);
  await git(['commit', '-q', '-m', 'sibling PR landed on main'], repoDir);

  const worktree = path.join(tempDir('friday-conflict-wt-'), 'task-branch');
  await git(['worktree', 'add', '-q', worktree, 'friday/task-branch'], repoDir);
  fs.writeFileSync(path.join(worktree, 'greeting.ts'), 'export const greeting = "from the task branch";\n');
  await git(['add', '-A'], worktree);
  await git(['commit', '-q', '-m', 'the task branch did its own work'], worktree);

  const projectId = insert('projects', {
    name: `proj-${Math.random().toString(36).slice(2)}`,
    dir: 'x',
    created_at: nowIso(),
  });
  const repoId = insert('repos', {
    project_id: projectId,
    name: 'repo',
    path: repoDir,
    default_branch: 'main',
    has_remote: 0,
    created_at: nowIso(),
  });
  const taskId = insert('tasks', {
    project_id: projectId,
    title: 'Deliver messages to a running stage',
    description: '',
    status: 'review',
    priority: 'P2',
    position: 1,
    created_at: nowIso(),
  });
  // The finished run the follow-up revives the worktree from.
  insert('runs', {
    task_id: taskId,
    project_id: projectId,
    repo_id: repoId,
    workflow_id: null,
    workflow_name: 'Feature',
    workflow_def: JSON.stringify({
      name: 'Feature',
      stages: [],
      finalize: { commit: true, pr: 'auto' },
      reflection: false,
    }),
    status: 'done',
    stage_index: 0,
    stages: '[]',
    branch: 'friday/task-branch',
    worktree,
    base_branch: 'main',
    pr_url: null,
    cost_usd: 0,
    error: null,
    started_by: null,
    started_at: nowIso(),
    finished_at: nowIso(),
  });
  insert('followups', {
    task_id: taskId,
    instruction: FIX_CONFLICTS_INSTRUCTION,
    status: 'pending',
    run_id: null,
    created_by: null,
    created_at: nowIso(),
  });
  return { projectId, taskId, repoDir, worktree };
}

// A stubbed revise session: `act` runs in the worktree the way the real agent's
// Bash calls would, then the session reports `result`.
function session(act: (cwd: string) => Promise<void> | void, result: ClaudeResult) {
  return (opts: ClaudeOptions) => {
    const promise = (async () => {
      await act(opts.cwd);
      return result;
    })();
    return {
      pid: 4242,
      outFile: opts.outFile,
      promise,
      cancel: vi.fn(),
      send: () => false,
      interrupt: () => false,
      endInput: () => {},
      extendTimeout: () => {},
    };
  };
}

function pending() {
  return {
    pid: 4243,
    outFile: '',
    promise: new Promise<ClaudeResult>(() => {}),
    cancel: vi.fn(),
    send: () => false,
    interrupt: () => false,
    endInput: () => {},
    extendTimeout: () => {},
  };
}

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

test('a revise session that stops mid-merge gets its conflict markers committed onto the branch', async () => {
  const { taskId, worktree } = await conflictedTask();

  // Session 1 is run 97/100/105 attempt 1: it starts the merge itself (the
  // follow-up told it to) and the CLI cuts it off before it can finish.
  // The runner resumes it - the merge is still in progress, still conflicted.
  const startTheMerge = session(async cwd => {
    await git(['merge', 'main'], cwd).catch(() => {
      /* conflicts, as designed */
    });
  }, TURN_CEILING);

  // The resumed session is the one that reported done in every real run: it
  // edits, it believes it is finished, and it says so. It has NOT concluded the
  // merge, and one hunk still carries git's markers - the thing the agent ran out
  // of turns checking for, file by file, in run-100-revise-a2.
  const declareDone = session(
    cwd => {
      fs.writeFileSync(
        path.join(cwd, 'greeting.ts'),
        [
          '<<<<<<< HEAD',
          'export const greeting = "from the task branch";',
          '=======',
          'export const greeting = "from main";',
          '>>>>>>> main',
          '',
        ].join('\n'),
      );
    },
    {
      ok: true,
      sessionId: 'sess-revise',
      costUsd: 3.52,
      error: null,
      resultText:
        'Merged main into the branch and resolved the conflicts.\n' +
        'FRIDAY_STAGE_RESULT {"status":"done","summary":"Merged main and resolved every conflict; typecheck passes."}',
    },
  );

  runClaude.mockImplementationOnce(startTheMerge).mockImplementationOnce(declareDone).mockReturnValue(pending());

  const outcome = await runner.maybeStartFollowUps(taskId);
  assert.equal(outcome, 'started');

  await vi.waitFor(
    () => {
      const r = one<any>('SELECT status, error FROM runs WHERE task_id = ? ORDER BY id DESC LIMIT 1', taskId)!;
      assert.equal(r.status, 'done', `the follow-up run reached finalize (status ${r.status}, error ${r.error})`);
    },
    { timeout: 20_000 },
  );

  // Friday committed whatever was in the worktree (finalize -> gitops.commitAll,
  // which is `git add -A && git commit`). Nothing on this path ever asked git
  // whether the merge it was told to do actually finished.
  const { stdout: committed } = await git(['show', 'HEAD:greeting.ts'], worktree);
  assert.ok(
    !committed.includes('<<<<<<<') && !committed.includes('>>>>>>>'),
    `Friday committed unresolved conflict markers to ${'friday/task-branch'}:\n${committed}`,
  );

  // ...and told the human the conflicts were fixed, which is why the board's
  // "Fix conflicts" button got pressed five times running on task 66
  // (followups 14, 15, 16, 18 in data/friday.db, plus a human asking
  // "What is the problem with this task? It is not able to solve the merge conflicts").
  assert.equal(
    one<any>('SELECT status FROM followups WHERE task_id = ?', taskId)!.status,
    'failed',
    'a follow-up that left the branch conflicted must not be reported as applied',
  );
}, 30_000);

test('a fix-conflicts follow-up hands the whole merge to the agent instead of to git', async () => {
  const { taskId } = await conflictedTask();

  let firstCall: ClaudeOptions | null = null;
  let mergeStartedForAgent: boolean | null = null;
  let conflictsForAgent: string[] = [];
  let inspected: Promise<void> | null = null;

  runClaude
    .mockImplementationOnce((opts: ClaudeOptions) => {
      firstCall = opts;
      // What git is holding at the moment the revise session is handed the job.
      // Captured separately from `promise` (which the runner awaits for the
      // session's result) so the test can wait for both awaits below to have
      // actually landed before reading mergeStartedForAgent/conflictsForAgent -
      // vi.waitFor alone would race the second await against its own polling.
      inspected = (async () => {
        mergeStartedForAgent = await mergeInProgress(opts.cwd);
        conflictsForAgent = await conflictedFiles(opts.cwd);
      })();
      const promise = inspected.then(() => TURN_CEILING);
      return {
        pid: 4242,
        outFile: opts.outFile,
        promise,
        cancel: vi.fn(),
        send: () => false,
        interrupt: () => false,
        endInput: () => {},
        extendTimeout: () => {},
      };
    })
    .mockReturnValue(pending());

  assert.equal(await runner.maybeStartFollowUps(taskId), 'started');
  await vi.waitFor(() => assert.ok(inspected !== null, 'the revise session started'), { timeout: 20_000 });
  // TS's control-flow analysis cannot see the reassignment inside runClaude's mock
  // closure above, so it narrows `inspected` to `null` here even though the waitFor
  // just confirmed it is set; the cast reflects what is actually true at runtime.
  await (inspected as unknown as Promise<void>);

  const opts = firstCall as unknown as ClaudeOptions;
  const prompt = String(opts.prompt ?? '');

  // reconcileMerge() - Friday's other conflict resolver, for parallel-role
  // branches - hands its session an in-progress merge and names every conflicted
  // file in the prompt, so the session only spends turns on judgement. The
  // fix-conflicts follow-up hands over an untouched worktree and a sentence, so
  // the session pays for `git merge`, for finding the conflicted files, and for
  // re-checking each one out of the same 60 turns it needs for the judgement.
  assert.equal(
    mergeStartedForAgent,
    true,
    'git should have performed the base-branch merge before the session starts, as reconcileMerge does',
  );
  assert.ok(
    conflictsForAgent.length > 0 && conflictsForAgent.every(f => prompt.includes(f)),
    `the session should be told which files conflict; it was given none.\nprompt:\n${prompt}`,
  );

  // And the budget it is given is the "small revision" one, unchanged from the
  // stage that exists for typo fixes.
  assert.ok(
    (opts.maxTurns ?? 0) > 60,
    `a base-branch merge is not a small revision, but it runs on the small-revision budget (maxTurns ${opts.maxTurns})`,
  );
  assert.ok(
    !/\bsmall\b|\bminimal\b|touch nothing else/i.test(prompt),
    `the prompt tells a merge-conflict session to keep it small and touch nothing else:\n${prompt}`,
  );
}, 30_000);
