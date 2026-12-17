import { update } from '../../db.js';
import type { RepoRow } from '../../db/rows.js';
import * as gitops from '../gitops.js';
import type { StageDef, WorkflowDef } from '../../workflow-schema.js';
import { truncate, errorMessage } from '../../util.js';
import { getRun, getStages, saveStages, type RunRow, type StageState } from './state.js';
import { emitRunEvent } from './events.js';
import { runStage } from './stage.js';
import { runCheck } from './checks.js';

// Bringing the branch up to date with its base, between the last stage and the
// pull request (docs/workflow-simplification-plan.md, Phase 1a).
//
// This used to be a stage every workflow copied into its own YAML: commit,
// fetch, merge, resolve, run the suite. It is a git procedure, not a decision
// about how a task is done, so it is code here instead. The common case - a
// base branch that merges cleanly - costs no tokens at all; an agent is only
// started when there is a judgement to make, and then it is an ordinary stage
// so the run's timeline shows it like any other.

const SYNC_STAGE_ID = 'sync';
const SYNC_STAGE_TITLE = 'Sync with main';

// A stage can report itself "done" while leaving a merge unresolved behind it
// - e.g. a revise session that ran out of turns mid-merge, got resumed, and
// reported success without ever concluding the merge (task #80: runs 97, 100,
// 105). Never let that reach a commit as literal conflict markers; abort it
// here, the same hard check bulkMerge's conflict resolver runs. Mirror its
// order too: a merge can be in progress with every conflict already resolved
// and staged, just missing the final `git commit` - conclude that instead of
// discarding real work.
export async function settleLeftoverMerge(
  run: RunRow,
  author: gitops.Author | null,
  noteLines: string[],
): Promise<boolean> {
  let unresolvedMerge = false;
  const abortUnresolvedMerge = async () => {
    await gitops.abortMerge(run.worktree);
    unresolvedMerge = true;
    noteLines.push(
      'The stage left a merge unresolved; it was aborted so no conflict markers were committed. The branch is unchanged from before this run.',
    );
    emitRunEvent(run, {
      type: 'note',
      text: 'Aborted a merge the stage left unresolved; nothing from it was committed.',
    });
  };
  if ((await gitops.conflictedFiles(run.worktree)).length) {
    await abortUnresolvedMerge();
  } else if (await gitops.mergeInProgress(run.worktree)) {
    try {
      await gitops.concludeMerge(run.worktree, author);
      emitRunEvent(run, { type: 'note', text: 'Concluded a merge the stage resolved but never committed.' });
    } catch {
      await abortUnresolvedMerge();
    }
  }
  return unresolvedMerge;
}

// The agent that is started only when the merge needs a judgement. Same budget
// the sync stages in the seed workflows carry today, and the same permission to
// commit - prompts.ts's working rules make a stage with this id the explicit
// exception to the no-commit rule.
function syncStage(prompt: string): StageDef {
  return {
    id: SYNC_STAGE_ID,
    title: SYNC_STAGE_TITLE,
    model: 'sonnet',
    permissionMode: 'acceptEdits',
    allowedTools: ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'],
    gate: 'auto',
    retry: 1,
    maxTurns: 60,
    timeoutMin: 25,
    prompt,
  };
}

function conflictPrompt(reason: string): string {
  return [
    `Friday merged this branch's base branch in before opening the pull request, and ${reason}`,
    'Resolve it here, in this worktree:',
    "1. Resolve every conflict by understanding the intent of both sides and keeping both behaviours working together. Never resolve a conflict by discarding the base branch's side.",
    '2. Conclude the merge commit (this stage is the explicit exception to the no-commit rule).',
    "3. Run the project's typecheck and test suite, and fix anything the merge broke, until they are green.",
    'Your summary must say which files conflicted and how each one was resolved.',
  ].join('\n\n');
}

// The check the merged result still has to pass: the command from the last
// stage of this workflow that had one. A workflow with no command check
// anywhere has nothing to prove here, so a clean merge simply continues.
// Returns the human-readable reason when the merged tree is red, null when it
// is fine (or when the command could not run at all, which is a note rather
// than something an agent can fix).
async function checkAfterMerge(runId: number, run: RunRow, wf: WorkflowDef): Promise<string | null> {
  const command = [...wf.stages].reverse().find(s => s.check?.command)?.check?.command;
  if (!command) return null;
  const stage: StageDef = { ...syncStage(''), check: { command, rounds: 1, onExhausted: 'continue' } };
  const verdict = await runCheck(runId, wf, stage, 1, '', () => {});
  if (verdict.verdict === 'fail') return verdict.human;
  if (verdict.verdict === 'error') {
    emitRunEvent(run, { type: 'note', text: `The check after the merge could not run: ${verdict.summary}` });
  }
  return null;
}

// Appends the sync stage to this run's own copy of the workflow and runs it
// through the ordinary stage machinery, so it appears on the timeline and in
// the board's stage strip like every other stage. A run that parks on a
// question here resumes through lifecycle.ts's execute(), which walks off the
// end of the (now longer) workflow and calls finalize() again - and finds the
// workflow's last stage is `sync`, so it never merges a second time.
async function runSyncStage(runId: number, wf: WorkflowDef, prompt: string): Promise<boolean> {
  const stage = syncStage(prompt);
  const wfWithSync: WorkflowDef = { ...wf, stages: [...wf.stages, stage] };
  const index = wfWithSync.stages.length - 1;
  const stages = getStages(getRun(runId)!);
  const state: StageState = {
    id: stage.id,
    title: stage.title,
    status: 'pending',
    summary: '',
    session_id: null,
    attempts: 0,
    model: stage.model,
    started_at: null,
    finished_at: null,
  };
  stages[index] = state;
  update('runs', runId, { workflow_def: JSON.stringify(wfWithSync), stage_index: index });
  saveStages(runId, stages);
  const { outcome } = await runStage(runId, wfWithSync, index, null);
  return outcome === 'done';
}

// Which ref the branch merges from: the fetched remote base when the repo has
// an origin, the local base branch otherwise. Null when neither resolves,
// which means there is nothing to merge from and nothing to say about it.
async function baseRef(run: RunRow, repo: RepoRow, token: string | null): Promise<string | null> {
  const base = run.base_branch!;
  if (await gitops.hasRemote(repo.path)) {
    try {
      await gitops.fetchOrigin(repo.path, token);
    } catch (err) {
      emitRunEvent(run, {
        type: 'note',
        text: `Could not fetch origin before the merge: ${truncate(errorMessage(err), 200)}`,
      });
    }
    if (await gitops.refExists(run.worktree, `origin/${base}`)) return `origin/${base}`;
  }
  return (await gitops.refExists(run.worktree, base)) ? base : null;
}

export interface SyncCtx {
  runId: number;
  wf: WorkflowDef;
  repo: RepoRow;
  token: string | null;
  author: gitops.Author | null;
  // Whether finalize's own commit produced anything, so a run that made no
  // change at all is not merged into for nothing.
  committed: boolean;
  // Whether a stage left a merge behind that had to be aborted (task #80). Such
  // a branch is already back to where the run started and its follow-up is
  // about to be reported as failed - starting another merge, and an agent to
  // resolve it, on top of that is not this step's call to make.
  unresolvedMerge: boolean;
  noteLines: string[];
}

// 'parked' means the sync stage is waiting on a person (or the run was
// canceled under it): finalize must stop where it is and let the answer resume
// the run. 'continue' means the branch is ready for the pull request, whether
// it merged, was already up to date, or had no sync to do at all.
export type SyncResult = 'continue' | 'parked';

export async function syncWithBase(ctx: SyncCtx): Promise<SyncResult> {
  const { runId, wf, repo, token, author, committed, unresolvedMerge, noteLines } = ctx;
  const run = getRun(runId)!;
  if (unresolvedMerge) return 'continue';
  // Opted out (a read-only workflow), or the workflow drives its own sync
  // stage and has already done this itself - a custom workflow written before
  // this became a finalize step keeps working, and is never merged twice.
  if (wf.finalize?.sync === false) return 'continue';
  if (wf.stages.at(-1)?.id === SYNC_STAGE_ID) return 'continue';
  // Nothing was committed by policy, so the worktree may still be dirty and
  // git would refuse the merge anyway.
  if (wf.finalize?.commit === false) return 'continue';
  if (!run.base_branch) return 'continue';
  if (!committed && (await gitops.aheadCount(run.worktree, run.base_branch)) === 0) return 'continue';

  const ref = await baseRef(run, repo, token);
  if (!ref) return 'continue';

  const behind = await gitops.behindCount(run.worktree, ref);
  if (behind === 0) {
    emitRunEvent(run, { type: 'finalize_sync', merged: false, conflicted: false, already_up_to_date: true, base: ref });
    emitRunEvent(run, { type: 'note', text: `Already up to date with ${ref}; nothing to merge before the PR.` });
    return 'continue';
  }

  const merge = await gitops.mergeBranch(run.worktree, ref, `Merge ${ref} into ${run.branch}`, author);
  let reason: string;
  if (merge.ok) {
    const red = await checkAfterMerge(runId, run, wf);
    if (!red) {
      emitRunEvent(run, {
        type: 'finalize_sync',
        merged: true,
        conflicted: false,
        already_up_to_date: false,
        base: ref,
      });
      const text = `Merged ${ref} (${behind} commit${behind === 1 ? '' : 's'}) into ${run.branch} with no conflicts.`;
      emitRunEvent(run, { type: 'note', text });
      noteLines.push(text);
      return 'continue';
    }
    reason = `the merge was clean but the check went red afterwards:\n\n${truncate(red, 1_500)}`;
  } else if (merge.conflicts.length) {
    reason = `it conflicted in:\n\n${merge.conflicts.map(f => `- ${f}`).join('\n')}`;
  } else {
    // git refused the merge for something other than a conflict (a dirty
    // worktree, a ref that vanished under us). There is nothing for an agent
    // to resolve, and the branch is exactly as the run left it.
    const text = `Could not merge ${ref} into ${run.branch}; the branch is unchanged and the PR is from the branch as it stands.`;
    emitRunEvent(run, { type: 'note', text });
    noteLines.push(text);
    return 'continue';
  }

  emitRunEvent(run, { type: 'finalize_sync', merged: false, conflicted: true, already_up_to_date: false, base: ref });
  const done = await runSyncStage(runId, wf, conflictPrompt(reason));
  if (!done) return 'parked';

  // The stage may have reported done with the merge still half-finished; the
  // same hard check finalize runs before its own commit applies here too.
  const unresolved = await settleLeftoverMerge(getRun(runId)!, author, noteLines);
  emitRunEvent(getRun(runId)!, {
    type: 'finalize_sync',
    merged: !unresolved,
    conflicted: true,
    already_up_to_date: false,
    base: ref,
  });
  if (!unresolved) noteLines.push(`Merged ${ref} into ${run.branch}; the "${SYNC_STAGE_TITLE}" stage resolved it.`);
  return 'continue';
}
