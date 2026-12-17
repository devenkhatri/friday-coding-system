import { one, update } from '../../db.js';
import type { TaskRow } from '../../db/rows.js';
import { killTree } from '../claude.js';
import * as liveSession from '../liveSession.js';
import { emitState } from '../../sse.js';
import { errorMessage, nowIso, HttpError } from '../../util.js';
import { activity, getRun, getStages, hasActiveChildRuns, saveStages, type RunRow, type StageState } from './state.js';
import { emitRunEvent } from './events.js';
import { activeRuns, currentRunLoopsSettled, runLoopSettled } from './live.js';
import { expireHeldMessages } from './interventions.js';
import { execute, markRunFailed } from './lifecycle.js';
import { withRunLock } from './stageChat.js';

// ---------- the stage controls ----------
//
// Stop, Skip and Resume, for one stage of a run rather than the whole run
// (docs/task-chat-plan.md, "The stage controls"). None of them is abortRun: the
// run is not canceled, the task is not held, and nothing about the worktree or
// the branch changes - the run simply parks between stages, where a person can
// say something to it, resume it, or pass it over.
//
// lifecycle.ts re-exports all three, so `runner.stopStage` reads as one surface;
// they live here because lifecycle.ts is already the runner's longest file. It
// and stageChat.ts reference each other the same way lifecycle.ts and
// followups.ts do: hoisted declarations only, so the cycle is inert at
// module-initialization time.
//
// Each one reads the same shape: a guard that throws the route its 404 or 409
// straight away, then the work itself inside the run's lock (stageChat.ts's
// withRunLock), which runs it now when nothing else holds the lock and queues it
// behind a revise when something does. The queued job re-reads the stage rather
// than trusting the guard's reading, since the operation ahead of it may have
// left that stage somewhere else entirely.

// The run, its stages, and the index of the one this operation names.
interface StageTarget {
  run: RunRow;
  stages: StageState[];
  index: number;
  stage: StageState;
}

export function resolveStage(runId: number, stageId: string): StageTarget {
  const run = getRun(runId);
  if (!run) throw new HttpError(404, 'run not found');
  const stages = getStages(run);
  const index = stages.findIndex(s => s.id === stageId);
  if (index < 0) throw new HttpError(404, 'that stage is not part of this run');
  return { run, stages, index, stage: stages[index] };
}

// A lead whose children are working right now is not a run whose stages anyone
// can stop, skip or resume: lead.ts marks every stage of a repository block
// 'running' on the lead while the children actually hold the worktrees, so
// stopping one would kill nothing, park the lead and the task, and leave the
// children going (docs/task-chat-plan.md). The repository runs themselves each
// have their own Chat tab, which is where those controls do work.
function refuseWhileChildrenRun(run: RunRow, verb: string): void {
  if (!hasActiveChildRuns(run)) return;
  throw new HttpError(
    409,
    `this task's repository runs are working on this step; ${verb} the repository run you mean instead`,
  );
}

// Kill the agent process of the stage at `stageIndex`, whichever way this
// server is holding it: the in-memory cancel handle, the recorded pid (a
// process spawned before a restart has no handle), and the steerable session
// registered against it. The stage loop reads `canceled` on the entry object it
// captured, so flagging it here is also what tells that loop to discard
// whatever the dying process says on its way out.
export function killStageProcess(run: RunRow, stageIndex: number): void {
  const entry = activeRuns.get(run.id);
  if (entry) {
    entry.canceled = true;
    entry.cancel?.();
  }
  const stage = getStages(run)[stageIndex];
  if (stage?.pid) killTree(stage.pid);
  liveSession.release('run', run.id, 'implementer');
}

// Stop one running stage: the process dies, the stage keeps its session id and
// goes 'stopped', and the run parks as 'waiting' without failing, cancelling or
// holding anything. The execute loop driving it returns on its own once the
// process is actually gone (see runStage's canceled branch).
export function stopStage(runId: number, stageId: string, userId: number | null): void {
  const target = resolveStage(runId, stageId);
  if (target.stage.status !== 'running') throw new HttpError(409, `the "${target.stage.title}" stage is not running`);
  refuseWhileChildrenRun(target.run, 'stop');
  // Nothing here is awaited: the process is killed on the spot, and the loop it
  // was driving returns in its own time.
  locked(runId, stageId, () => {
    const now = reread(runId, stageId, ['running']);
    if (now) stopRunningStage(now.run, now.index, userId);
    return Promise.resolve();
  });
}

// A stage operation's own work, under the run's lock: now when nothing holds it,
// queued behind whatever does. The route already had its answer from the guard
// each caller ran first; this is where the writes happen, and a rejection here
// (the operation before this one made it meaningless) is a note on the run, not
// an error nobody is left to catch.
function locked(runId: number, stageId: string, job: () => Promise<void>): void {
  void withRunLock(runId, job).catch((err: unknown) => {
    const run = getRun(runId);
    // Stage-tagged like every other note the controls write, so it lands in the
    // chat of the stage the person was looking at rather than only in the Runs
    // tab (docs/task-chat-plan.md).
    if (run)
      emitRunEvent(run, {
        type: 'note',
        stage: stageId,
        text: `That stage control could not be applied: ${errorMessage(err)}`,
      });
  });
}

// The stage as it stands now that this operation's turn has come, or null - with
// a note saying so - when what was asked for no longer applies. Nothing between
// the caller's guard and here is this operation's to assume: a revise queued
// ahead of it may have reset the very stage it names.
function reread(runId: number, stageId: string, allowed: StageState['status'][]): StageTarget | null {
  const run = getRun(runId);
  if (!run) return null;
  const stages = getStages(run);
  const index = stages.findIndex(s => s.id === stageId);
  if (index < 0) return null;
  const stage = stages[index];
  if (!allowed.includes(stage.status)) {
    emitRunEvent(run, {
      type: 'note',
      stage: stage.id,
      text: `The "${stage.title}" stage was ${stage.status} by the time that control was applied; nothing was changed.`,
    });
    return null;
  }
  return { run, stages, index, stage };
}

// The stop itself, without the "is this stage running" guard - what a skip and a
// revise reuse for whatever stage of the run happens to be in flight. The caller
// still has to wait for the loop to return (runLoopSettled) before restarting
// anything.
export function stopRunningStage(run: RunRow, index: number, userId: number | null): void {
  const stages = getStages(run);
  killStageProcess(run, index);
  // The loop that was driving this run is winding down; the next one to start
  // (a resume, a skip, a revise) makes its own entry rather than inheriting a
  // canceled one. The object itself stays alive in the closure that captured it.
  activeRuns.delete(run.id);

  stages[index] = { ...stages[index], status: 'stopped', pid: null };
  saveStages(run.id, stages);
  update('runs', run.id, { status: 'waiting' });
  moveTask(run, 'waiting');
  activity(run.task_id, userId, 'stage_stopped', { run_id: run.id, stage: stages[index].id });
  emitRunEvent(run, { type: 'stage_stopped', stage: stages[index].id, by: userId });
  emitState({ project_id: run.project_id, task_id: run.task_id });
}

// A stopped stage leaves the task waiting on a person, and a stage starting
// again puts it back to running. Neither ever overrules a task that has moved
// past this run: only a task this run is driving is parked, and only a task in
// review - the state a finished run leaves behind, which a revise revives - is
// picked back up. hold_run is never touched: stopping a stage is not cancelling
// a run, and the machine queue has nothing to do with either.
export function moveTask(run: RunRow, status: 'waiting' | 'running'): void {
  const task = one<Pick<TaskRow, 'status'>>('SELECT status FROM tasks WHERE id = ?', run.task_id);
  if (!task || task.status === status) return;
  const from = status === 'running' ? ['running', 'waiting', 'review'] : ['running', 'waiting'];
  if (!from.includes(task.status)) return;
  update('tasks', run.task_id, { status, updated_at: nowIso() });
}

const SKIPPABLE: StageState['status'][] = ['pending', 'running', 'stopped'];

// Pass over a stage. Only the stage the run is actually sitting on - the one
// running, or the stopped or pending one its stage_index points at - makes the
// run move: skipping a stage further ahead marks it and nothing else, and the
// loop passes over it when it gets there (lifecycle.ts's execute). Restarting
// for a stage the run has not reached would run the stages in between twice, or
// not at all.
export function skipStage(runId: number, stageId: string, userId: number | null): void {
  const target = resolveStage(runId, stageId);
  if (!SKIPPABLE.includes(target.stage.status))
    throw new HttpError(409, `the "${target.stage.title}" stage is ${target.stage.status} and cannot be skipped`);
  refuseWhileChildrenRun(target.run, 'skip');
  locked(runId, stageId, async () => {
    const now = reread(runId, stageId, SKIPPABLE);
    if (!now) return;
    const { run, index, stage } = now;
    const current = stage.status === 'running' || index === (run.stage_index ?? 0);
    if (stage.status === 'running') stopRunningStage(run, index, userId);

    const stages = getStages(getRun(runId)!);
    stages[index] = { ...stages[index], status: 'skipped', finished_at: nowIso() };
    saveStages(runId, stages);
    activity(run.task_id, userId, 'stage_skipped', { run_id: runId, stage: stageId });
    emitRunEvent(run, { type: 'stage_skipped', stage: stageId, by: userId });
    // A stage that will never start now cannot ever read the words somebody was
    // holding for it - drainInterventions is only reached by a stage the loop
    // actually enters, and the loop `continue`s straight past a skipped one.
    expireHeldMessages(run, stageId);
    emitState({ project_id: run.project_id, task_id: run.task_id });

    if (current) await restartRun(runId, index + 1, null);
  });
}

// Continue a stopped stage where it left off: its own session, no new words -
// the same shape as a human answering a question resumes one (answers.ts).
export function resumeStage(runId: number, stageId: string): void {
  const target = resolveStage(runId, stageId);
  if (target.stage.status !== 'stopped') throw new HttpError(409, `the "${target.stage.title}" stage is not stopped`);
  refuseWhileChildrenRun(target.run, 'resume');
  locked(runId, stageId, async () => {
    // Claiming the stage comes first, before anything is awaited: it is what
    // makes a second Resume - a second click while the first is still waiting
    // for the killed process - find a stage that is no longer stopped and say
    // so, rather than queue behind a job that is about to start a whole run.
    const now = reread(runId, stageId, ['stopped']);
    if (!now) return;
    const { run, stages, index, stage } = now;
    stages[index] = { ...stages[index], status: 'running' };
    saveStages(runId, stages);
    emitRunEvent(run, { type: 'note', stage: stage.id, text: `Resuming the "${stage.title}" stage.` });

    // The stopped process reports its session id as it dies, which can be after
    // the stop that killed it returned - so that process's own loop has to be
    // gone before the session is read, or a resume issued straight after a stop
    // would start cold on a session that does exist. Only the loops alive right
    // now are waited for: a loop that starts later is not this stage's.
    await currentRunLoopsSettled(runId);
    const sessionId = getStages(getRun(runId)!)[index]?.session_id ?? null;
    await restartRun(
      runId,
      index,
      sessionId
        ? 'You were stopped by the human and are being resumed. Carry on with this stage from where you left off, and end with FRIDAY_STAGE_RESULT.'
        : null,
    );
  });
}

// Put the run back to running and drive it again from `fromStage`, once the loop
// that was driving it has actually returned. Called only from inside the run's
// lock (it must not take it again: the job that calls this is already holding
// it), which is what keeps two stage operations from starting two loops.
async function restartRun(runId: number, fromStage: number, resumeText: string | null): Promise<void> {
  await runLoopSettled(runId);
  const run = getRun(runId);
  if (!run) return;
  // Skipping the last stage leaves fromStage past the end - that is what tells
  // execute() to finish the run - but the row's own pointer stays in range.
  const stageCount = getStages(run).length;
  update('runs', runId, {
    status: 'running',
    stage_index: Math.min(fromStage, Math.max(0, stageCount - 1)),
    error: null,
    finished_at: null,
  });
  moveTask(run, 'running');
  emitState({ project_id: run.project_id, task_id: run.task_id });
  execute(runId, fromStage, resumeText ? { text: resumeText } : null).catch((err: unknown) =>
    markRunFailed(runId, errorMessage(err)),
  );
}
