import fs from 'node:fs';
import { one, insert, update } from '../../db.js';
import type { QuestionRow, RunInterventionRow, UserRow } from '../../db/rows.js';
import { emitState } from '../../sse.js';
import { errorMessage, nowIso, HttpError } from '../../util.js';
import type { SaidAttachment, StageSayResult } from '@friday/shared';
import * as attachments from '../attachments.js';
import type { Attachment } from '../attachments.js';
import { saidAttachments, sayFiles, saySections } from './sayFiles.js';
import { getRun, getStages, saveStages, type RunRow, type StageState } from './state.js';
import { emitRunEvent } from './events.js';
import { runLoopSettled } from './live.js';
import { supersedeQuestionsOn } from './questions.js';
import { resetStagesFrom } from './interventions.js';
import { sendToRun } from './messages.js';
import { execute, markRunFailed } from './lifecycle.js';
import { moveTask, resolveStage, stopRunningStage } from './stageControl.js';

// ---------- the per-stage chat ----------
//
// One box, one open stage tab, and what Send does decided by that stage's state
// alone (docs/task-chat-plan.md). Four deliveries: straight to the agent that is
// live, queued for the next boundary when the stage is running but unreachable,
// held for a stage that has not started, or a revise - the stage's own session
// resumed with the words, with everything behind it reset.
//
// stageControl.ts holds Stop, Skip and Resume and takes the lock below; the two
// modules reference each other the way lifecycle.ts and followups.ts do, with
// hoisted declarations only.

// Every stage operation on one run, in the order it was asked for. Without this,
// two people (or one person clicking twice) could revise, stop or skip the same
// run from two different readings of its state - each having decided what to do
// before the other's writes landed. Entries drop out when the chain drains.
const locks = new Map<number, Promise<void>>();

// A free lock runs its job now, synchronously up to the job's first await, so an
// operation that is not actually contended still writes its own state before the
// call that asked for it returns - what a route answering with the run needs. A
// held lock queues, and the job re-reads the run when its turn comes: by then
// the operation before it may have made this one meaningless (stageControl.ts's
// primitives check for that and say so rather than act on a stale reading).
export function withRunLock<T>(runId: number, job: () => Promise<T>): Promise<T> {
  const previous = locks.get(runId);
  const result = previous ? previous.then(job, job) : job();
  const chain = result.then(
    () => {},
    () => {},
  );
  locks.set(runId, chain);
  void chain.then(() => {
    if (locks.get(runId) === chain) locks.delete(runId);
  });
  return result;
}

// What the agent is told a message came from. A stage operation with no user is
// Friday acting on its own (the counter agent, a system revise).
function attributionFor(userId: number | null): string {
  if (userId == null) return 'Friday';
  return one<Pick<UserRow, 'name'>>('SELECT name FROM users WHERE id = ?', userId)?.name ?? 'a human';
}

// A gate this stage is parked on, still open. Any other kind of question - an
// agent's own question mid-stage, a failed check, the budget guard - is a
// question addressed to the person, not something a message supersedes.
function openGateOn(run: RunRow, stageId: string): QuestionRow | null {
  return one<QuestionRow>(
    `SELECT * FROM questions WHERE run_id = ? AND stage_id = ? AND kind = 'gate' AND answer IS NULL ORDER BY id DESC LIMIT 1`,
    run.id,
    stageId,
  );
}

function anyOpenQuestionOn(run: RunRow, stageId: string): QuestionRow | null {
  return one<QuestionRow>(
    `SELECT * FROM questions WHERE run_id = ? AND stage_id = ? AND answer IS NULL ORDER BY id DESC LIMIT 1`,
    run.id,
    stageId,
  );
}

// Send words to one stage of a run. Which of the four deliveries happens is the
// stage's state's to decide, never the caller's. `attachmentIds` are files the
// box uploaded against the task to go out with the words (sayFiles.ts); once the
// words are delivered, held or queued, those files count as sent.
export function sayToStage(
  runId: number,
  stageId: string,
  text: string,
  userId: number | null,
  attachmentIds: number[] = [],
): Promise<StageSayResult> {
  return withRunLock(runId, async () => {
    const body = String(text ?? '').trim();
    if (!body) throw new HttpError(400, 'say something to send');
    const resolved = resolveStage(runId, stageId);
    const files = sayFiles(resolved.run, attachmentIds);
    const result = await deliver(resolved, body, userId, files);
    attachments.markSentIds(
      files.map(f => f.id),
      result.message_id ?? null,
    );
    return result;
  });
}

async function deliver(
  { run, index, stage }: ReturnType<typeof resolveStage>,
  body: string,
  userId: number | null,
  files: Attachment[],
): Promise<StageSayResult> {
  const said = saidAttachments(files);

  if (stage.status === 'running') {
    // Live or not is sendToRun's own question: it writes to the agent's stdin
    // when there is one, and leaves the message on the record for the next
    // stage boundary when there is not (a process reattached after a restart).
    const sent = sendToRun(run.id, body, {
      userId,
      who: attributionFor(userId),
      sections: saySections(run, body, files),
      attachments: said,
    });
    return {
      delivery: sent.delivered === 'now' ? 'now' : 'boundary',
      restarted: [],
      message_id: sent.message_id,
    };
  }

  // A held message's files need no sections of their own: the stage has not
  // read its brief yet, and the brief names every file the task has.
  if (stage.status === 'pending') return hold(run, stage, body, userId, said);

  // Waiting: on its own gate, a message is a revision of what the gate is
  // asking about. On anything else the run is parked on a question that has
  // to be answered as a question.
  if (stage.status === 'waiting' && !openGateOn(run, stage.id) && anyOpenQuestionOn(run, stage.id))
    throw new HttpError(409, `the "${stage.title}" stage is waiting on a question; answer that first`);

  return revise(run, index, body, userId, files);
}

// The stage has not started: the words wait for it, as a run_interventions row
// addressed to that stage, and are delivered as its first user turn when it
// begins (drainInterventions).
function hold(
  run: RunRow,
  stage: StageState,
  body: string,
  userId: number | null,
  said: SaidAttachment[],
): StageSayResult {
  const interventionId = insert('run_interventions', {
    run_id: run.id,
    task_id: run.task_id,
    body,
    mode: 'append',
    status: 'pending',
    stage_id: stage.id,
    created_by: userId,
    created_at: nowIso(),
  });
  emitRunEvent(run, {
    type: 'stage_held',
    stage: stage.id,
    by: userId,
    text: body,
    intervention_id: interventionId,
    delivered: false,
    ...(said.length ? { attachments: said } : {}),
  });
  emitState({ project_id: run.project_id, task_id: run.task_id });
  return { delivery: 'held', restarted: [], intervention_id: interventionId };
}

// Take a held message back before its stage starts. Once it has been applied it
// is part of what the agent read, and cannot be unsent.
export function withdrawHeld(runId: number, interventionId: number, userId: number | null): void {
  const run = getRun(runId);
  if (!run) throw new HttpError(404, 'run not found');
  const row = one<RunInterventionRow>(
    'SELECT * FROM run_interventions WHERE id = ? AND run_id = ?',
    interventionId,
    runId,
  );
  if (!row || !row.stage_id) throw new HttpError(404, 'held message not found');
  if (row.status !== 'pending') throw new HttpError(409, `this message has already been ${row.status}`);

  update('run_interventions', row.id, { status: 'withdrawn' });
  emitRunEvent(run, {
    type: 'stage_held',
    stage: row.stage_id,
    by: userId,
    text: row.body,
    intervention_id: row.id,
    delivered: false,
    withdrawn: true,
  });
  emitState({ project_id: run.project_id, task_id: run.task_id });
}

// A revise resumes the stage's own session on the files it left behind, so the
// files have to still be there. A run that is still going is holding its own
// worktree by definition; one that has settled may have had it cleaned up
// (services/worktrees.ts), and reviving that run would silently recreate an
// empty tree and rerun the finishing stages against nothing - which is exactly
// what taskChat.ts's reviseLastRun refuses to do from the other direction.
function requireWorktree(run: RunRow): void {
  if (['running', 'waiting'].includes(run.status)) return;
  if (run.worktree && fs.existsSync(run.worktree)) return;
  throw new HttpError(409, "this run's worktree is gone; rerun the task instead");
}

// Resume a stage that has already run, with the words as its next user turn, and
// put everything behind it back to pending. The worktree and the branch are left
// exactly as they are, the same as a replan today: the later stages rerun on top
// of whatever the tree holds.
async function revise(
  run: RunRow,
  index: number,
  body: string,
  userId: number | null,
  files: Attachment[],
): Promise<StageSayResult> {
  const stageId = getStages(run)[index].id;
  requireWorktree(run);
  const said = saidAttachments(files);
  // Staged before anything is reset, so a file that cannot be staged costs
  // nothing but its own line.
  const sections = saySections(run, body, files);

  // Nothing may start while the stage in flight is still holding the worktree,
  // and no second loop may exist for this run.
  const inFlight = getStages(getRun(run.id)!).findIndex(s => s.status === 'running');
  if (inFlight >= 0) stopRunningStage(getRun(run.id)!, inFlight, userId);
  await runLoopSettled(run.id);

  const restarted = getStages(getRun(run.id)!)
    .slice(index + 1)
    .map(s => s.id);
  // The revised stage's own gate, and every question standing against a stage
  // about to be wiped: none of them describes this run any more.
  supersedeQuestionsOn(getRun(run.id)!, [stageId, ...restarted], userId);
  resetStagesFrom(run.id, index + 1);
  const stages = getStages(getRun(run.id)!);
  // The stage starts over from the session it kept: what the last attempt left
  // behind it - its process, its check rounds, its spent retries - belongs to a
  // result that is being replaced, exactly as resetStagesFrom treats the stages
  // behind it.
  stages[index] = {
    ...stages[index],
    status: 'running',
    finished_at: null,
    pid: null,
    attempts: 0,
    rounds: undefined,
  };
  saveStages(run.id, stages);
  update('runs', run.id, { status: 'running', stage_index: index, error: null, finished_at: null });
  const revising = getRun(run.id)!;
  moveTask(revising, 'running');
  emitRunEvent(revising, {
    type: 'stage_revised',
    stage: stageId,
    by: userId,
    text: body,
    restarted,
    ...(said.length ? { attachments: said } : {}),
  });
  emitState({ project_id: revising.project_id, task_id: revising.task_id });

  // Already inside the lock, and the loop has returned: start the stage here
  // rather than through stageControl's restartAt, which would queue behind this
  // very call. A stage with a session takes the words as its next turn in it; a
  // skipped one never had a session, so it starts cold with the words at the
  // end of its brief rather than losing them (ResumeCtx.held, stage.ts).
  const turn = sections ? `${body}\n\n${sections}` : body;
  const ctx = stages[index].session_id ? { text: turn } : { text: turn, held: true };
  execute(revising.id, index, ctx).catch((err: unknown) => markRunFailed(revising.id, errorMessage(err)));
  return { delivery: 'revise', restarted };
}

// The last stage of a run that actually ran: what a change asked for on a
// finished run revises (services/taskChat.ts). Null when nothing has run yet.
export function lastStageThatRan(run: RunRow): string | null {
  const stages = getStages(run);
  for (let i = stages.length - 1; i >= 0; i--) {
    if (stages[i].status !== 'pending') return stages[i].id;
  }
  return null;
}
