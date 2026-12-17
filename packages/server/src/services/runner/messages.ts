import { one, many, insert, update, parseJson, run as dbRun } from '../../db.js';
import type { RunMessageRow } from '../../db/rows.js';
import * as liveSession from '../liveSession.js';
import { type ClaudeEvent } from '../claude.js';
import { type WorkflowDef } from '../../workflow-schema.js';
import { emitState } from '../../sse.js';
import { nowIso, truncate, HttpError } from '../../util.js';
import type { SaidAttachment } from '@friday/shared';
import { activity, getRun, getStages, type RunRow } from './state.js';
import { emitRunEvent } from './events.js';
import { addIntervention, queueAsIntervention } from './interventions.js';

// A message is delivered straight into the stage in flight, in the same session,
// without rewinding anything. The slower path beside it - an amendment applied at
// the next stage boundary - is interventions.ts, and every message that never got
// confirmed as delivered falls back onto it.

const MAX_PENDING_MESSAGES = 5;

// Wraps a message so the agent knows it is being handed something mid-stage,
// not a new task to plan against.
function frameMessage(body: string, who: string, interrupted: boolean, sections = ''): string {
  const block = [
    `## Message from ${who}, sent while you are working`,
    body,
    ...(sections ? ['', sections] : []),
    '',
    'This is an instruction for the stage you are running now, not a new task.',
    'Do not restart the stage and do not re-read the whole brief. Fold this in and carry on.',
    'Still end the stage with FRIDAY_STAGE_RESULT.',
  ].join('\n');
  return interrupted
    ? `You were interrupted. The tool you were running was cancelled and may have partly applied, so check the working tree before you continue.\n${block}`
    : block;
}

// Whether the stage's current attempt is still going, i.e. has not already
// emitted FRIDAY_STAGE_RESULT or FRIDAY_QUESTION - the signal for refusing an
// interrupt against a turn that has effectively already ended.
function stageRunning(run: RunRow, stageIndex: number): boolean {
  return getStages(run)[stageIndex]?.status === 'running';
}

// The one agent a message can reach: the stage's worker. Judges are read-only
// and never steerable, so they have no name here.
const WORKER_ROLE = 'implementer';

export const MESSAGE_MODES = ['now', 'interrupt'] as const;
export type MessageMode = (typeof MESSAGE_MODES)[number];

export interface SendMessageOpts {
  userId: number | null;
  who: string;
  mode?: 'now' | 'interrupt';
  role?: string; // which role's stdin to reach; defaults to the implementer
  // What a stage's box sent with the words (sayFiles.ts): the prompt sections
  // naming the staged files and documents, read by the agent after the words
  // but kept out of the stored body the chat shows, and the files themselves
  // for the chat's bubble.
  sections?: string;
  attachments?: SaidAttachment[];
}

// Deliver a message straight to the stage in flight, in the same session,
// without rewinding anything. A point that must change the plan of record
// still goes through addIntervention; this is the faster path beside
// it, for steering the work itself rather than redirecting it.
export function sendToRun(
  runId: number,
  body: string,
  opts: SendMessageOpts,
): { delivered: 'now' | 'stage-boundary'; message_id: number } {
  const text = String(body ?? '').trim();
  if (!text) throw new HttpError(400, 'say something to send');
  if (text.length > 2000) throw new HttpError(400, 'message is too long (max 2000 characters)');
  const run = getRun(runId);
  if (!run) throw new HttpError(404, 'run not found');
  if (!['running', 'waiting'].includes(run.status)) throw new HttpError(400, 'this run is not active');

  const mode = opts.mode ?? 'now';
  if (!MESSAGE_MODES.includes(mode)) throw new HttpError(400, `unknown mode "${opts.mode}"`);
  const role = opts.role ?? WORKER_ROLE;
  if (role !== WORKER_ROLE) throw new HttpError(400, `unknown role "${opts.role}"`);

  const pendingCount = one<{ n: number }>(
    `SELECT COUNT(*) AS n FROM run_messages WHERE run_id = ? AND status IN ('pending','sent')`,
    runId,
  )!.n;
  if (pendingCount >= MAX_PENDING_MESSAGES)
    throw new HttpError(400, 'too many messages are already waiting on this run; let some through first');

  const who = opts.who;
  const stageIndex = run.stage_index ?? 0;
  const stage = getStages(run)[stageIndex];

  // Always recorded, live handle or not: it is what makes the message listable
  // and cancelable, and what expireRunMessages folds into an intervention if
  // the stage settles before a live handle ever picks it up.
  const id = insert('run_messages', {
    run_id: runId,
    task_id: run.task_id,
    stage_index: stageIndex,
    stage_id: stage?.id ?? '',
    role,
    body: text,
    mode,
    status: 'pending',
    created_by: opts.userId,
    created_at: nowIso(),
  });
  emitState({ project_id: run.project_id, task_id: run.task_id });

  // No stage is actually listening right now (between attempts, parked on a
  // question, or the process has not been registered yet): this is not a
  // failure, it is the other, slower path this feature sits beside. The row
  // stays `pending` until this attempt settles and expireRunMessages folds it
  // into an intervention the next stage reads.
  const files = opts.attachments?.length ? { attachments: opts.attachments } : {};
  if (!liveSession.isLive('run', runId, role)) {
    emitQueued(run, id, stage?.id ?? '', who, text, files);
    return { delivered: 'stage-boundary', message_id: id };
  }

  let interrupted = false;
  if (mode === 'interrupt' && stageRunning(run, stageIndex)) {
    interrupted = liveSession.interrupt('run', runId, role);
    if (interrupted) emitRunEvent(run, { type: 'note', text: `${who} interrupted the agent.` });
  }
  // else: either "now" mode, the stage already emitted a terminal marker (the
  // interrupt is refused, degrading to a plain send), or the interrupt write
  // itself failed - in which case `send` below will fail the same way and this
  // falls back to an intervention, same as any other undeliverable message.

  const ok = liveSession.send('run', runId, role, frameMessage(text, who, interrupted, opts.sections));
  if (!ok) {
    update('run_messages', id, { status: 'failed' });
    emitRunEvent(run, {
      type: 'note',
      text: `A message from ${who} could not be delivered live; it will reach the next stage instead.`,
    });
    addIntervention(run.task_id, text, 'append', opts.userId);
    emitQueued(run, id, stage?.id ?? '', who, text, files);
    return { delivered: 'stage-boundary', message_id: id };
  }

  update('run_messages', id, { status: 'sent', sent_at: nowIso() });
  // Stage-tagged like every other stream event, so a stage's own chat tab can
  // show it (docs/task-chat-plan.md): `stage_id` above is what the row
  // itself stores; this is read off the same row's stage lookup. `key` is the
  // row's id, which is what pairs this bubble with the later event that settles
  // it rather than drawing a second one.
  emitRunEvent(run, {
    type: 'human',
    key: messageKey(id),
    who,
    text,
    mode: interrupted ? 'interrupt' : 'now',
    stage: stage?.id ?? '',
    ...files,
  });
  activity(run.task_id, opts.userId, 'run_message_sent', {
    mode: interrupted ? 'interrupt' : 'now',
    body: truncate(text, 200),
  });
  return { delivered: 'now', message_id: id };
}

// One bubble per message, however many events report on it: the id of the
// run_messages row the words were written to. buildStageThread.ts merges the
// `human` events that share one key into a single bubble whose marker the later
// events move along (docs/task-chat-plan.md).
function messageKey(messageId: number): string {
  return `msg-${messageId}`;
}

// A message the stage in flight could not be handed straight away: nothing is
// listening on its stdin, so it waits for the next stage boundary
// (expireRunMessages below folds it into an intervention the next stage reads).
// Emitted so the words appear in the stage's chat the moment they are sent
// rather than vanishing until - or unless - somebody refetches: a box that
// clears with nothing to show for it reads as a message that was lost.
//
// A queued message's files still reach the next stage: they are the task's own,
// and every brief names all of them (prompts.ts).
function emitQueued(
  run: RunRow,
  messageId: number,
  stageId: string,
  who: string,
  text: string,
  files: { attachments?: SaidAttachment[] },
): void {
  emitRunEvent(run, {
    type: 'human',
    key: messageKey(messageId),
    who,
    text,
    stage: stageId,
    status: 'queued',
    ...files,
  });
}

// The other half: the boundary has come and the words a queued message was
// waiting for are going into the next stage's brief, so its bubble stops saying
// it is waiting. The rows are exactly the ones expireRunMessages just folded
// into interventions for this run and drainInterventions has now applied -
// `delivered_at` is what keeps each one to a single settling event. The stage
// named is the one the message was sent to, not the one now starting, so the
// event lands in the chat the bubble is already in.
export function noteBoundaryDelivery(run: RunRow): void {
  const folded = many<RunMessageRow>(
    `SELECT * FROM run_messages WHERE run_id = ? AND status IN ('expired','failed') AND delivered_at IS NULL ORDER BY id`,
    run.id,
  );
  for (const m of folded) {
    update('run_messages', m.id, { delivered_at: nowIso() });
    emitRunEvent(run, {
      type: 'human',
      key: messageKey(m.id),
      text: m.body,
      stage: m.stage_id ?? '',
      status: 'delivered',
    });
  }
}

type RunMessageListItem = Pick<
  RunMessageRow,
  'id' | 'run_id' | 'stage_id' | 'role' | 'body' | 'mode' | 'status' | 'created_at' | 'sent_at' | 'delivered_at'
> & { author_name: string | null };

export function listRunMessages(runId: number): RunMessageListItem[] {
  return many<RunMessageListItem>(
    `SELECT rm.id, rm.run_id, rm.stage_id, rm.role, rm.body, rm.mode, rm.status,
            rm.created_at, rm.sent_at, rm.delivered_at, u.name AS author_name
     FROM run_messages rm LEFT JOIN users u ON u.id = rm.created_by
     WHERE rm.run_id = ? ORDER BY rm.id`,
    runId,
  );
}

// Every message sent to any of this task's runs, oldest first, each carrying its
// run_id - what the thread reads instead of fetching per run (TaskDetail.messages).
export function listTaskMessages(taskId: number): RunMessageListItem[] {
  return many<RunMessageListItem>(
    `SELECT rm.id, rm.run_id, rm.stage_id, rm.role, rm.body, rm.mode, rm.status,
            rm.created_at, rm.sent_at, rm.delivered_at, u.name AS author_name
     FROM run_messages rm LEFT JOIN users u ON u.id = rm.created_by
     WHERE rm.task_id = ? ORDER BY rm.id`,
    taskId,
  );
}

export function cancelRunMessage(runId: number, messageId: number): void {
  const msg = one<RunMessageRow>('SELECT * FROM run_messages WHERE id = ? AND run_id = ?', messageId, runId);
  if (!msg) throw new HttpError(404, 'message not found');
  // Once a message has left 'pending' it is part of the record: it went out (or
  // expired) and cannot be unsent.
  if (msg.status !== 'pending')
    throw new HttpError(400, `this message has already been ${msg.status} and cannot be canceled`);
  dbRun('DELETE FROM run_messages WHERE id = ?', messageId);
}

// Extends a role's stage timeout by `addMs`, capped at `2x` the stage's own
// configured timeoutMin from when it started: a stage a person is actively
// steering must not die on a clock set for an unattended run, but an
// unattended runaway still has to end eventually.
function extendStageDeadline(runId: number, stageIndex: number, role: string): void {
  const run = getRun(runId);
  if (!run) return;
  const wf = parseJson<WorkflowDef | null>(run.workflow_def, null);
  const wfStage = wf?.stages[stageIndex];
  if (!wfStage) return;
  const timeoutMin = wfStage.timeoutMin;
  if (!timeoutMin) return;
  liveSession.extendTimeout('run', runId, role, 10 * 60 * 1000, timeoutMin * 60 * 1000 * 2);
}

// The CLI replaying a message back on stdout is the delivery receipt: it read
// the line and folded it in. Messages are written one at a time per role's
// stdin, so the oldest still-`sent` one for that role is unambiguously the one
// just echoed. Still scoped by role: run_messages keeps the column, and the
// worker is the only role a message can be written to today.
export function noteMessageDelivery(run: RunRow, role: string, e: ClaudeEvent): void {
  if (e.type !== 'user_replay') return;
  const msg = one<RunMessageRow>(
    `SELECT * FROM run_messages WHERE run_id = ? AND role = ? AND status = 'sent' ORDER BY id LIMIT 1`,
    run.id,
    role,
  );
  if (!msg) return;
  update('run_messages', msg.id, { status: 'delivered', delivered_at: nowIso() });
  emitRunEvent(run, { type: 'note', text: `Delivered to the agent.` });
  extendStageDeadline(run.id, msg.stage_index, msg.role ?? 'implementer');
}

// Whichever way a stage ends, a message that never got confirmed as delivered
// must not vanish with it: it becomes exactly the intervention run_interventions
// already guarantees the next stage will read.
export function expireRunMessages(run: RunRow): void {
  const pending = many<RunMessageRow>(
    `SELECT * FROM run_messages WHERE run_id = ? AND status IN ('pending','sent') ORDER BY id`,
    run.id,
  );
  if (!pending.length) return;
  for (const m of pending) {
    update('run_messages', m.id, { status: 'expired' });
    queueAsIntervention(run, m.body, m.created_by);
  }
  emitRunEvent(run, {
    type: 'note',
    text: `${pending.length} message${pending.length > 1 ? 's' : ''} sent during the stage never got confirmed as delivered; folded in for the next stage.`,
  });
}
