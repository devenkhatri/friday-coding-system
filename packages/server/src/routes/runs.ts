import { Router } from 'express';
import fs from 'node:fs';
import { one } from '../db.js';
import { requireProject, type AuthedRequest } from '../auth.js';
import * as runner from '../services/runner.js';
import * as gitops from '../services/gitops.js';
import * as liveFrames from '../services/liveFrames.js';
import { HttpError } from '../util.js';
import { id as idSchema, nonEmptyString, parseBody, parseParams, z } from '../validate.js';
import type { RunRow, QuestionRow, TaskRow } from '../db/rows.js';
import type {
  InterventionOptions,
  RunEvent,
  RunMessage,
  SendRunMessageResult,
  StageSayRequest,
  StageSayResult,
} from '@friday/shared';

export const runsRouter = Router();

// ---------- request shapes ----------
//
// Every handler parses its params and body through one of these before it
// touches anything else. Checks the services already own - what a mode or role
// means (runner.sendToRun), whether a stage index belongs to this run's
// workflow (runner.rerunFromStage), whether an answer or plan edit is empty -
// stay there, with the wording they always had, so the messages below are
// byte-identical to before.

const idParams = z.object({ id: idSchema });
const messageCancelParams = idParams.extend({ mid: idSchema });

function authedRun(user: AuthedRequest['user'], runId: number): RunRow {
  const r = one<RunRow>('SELECT * FROM runs WHERE id = ?', runId);
  if (!r) throw new HttpError(404, 'run not found');
  requireProject(user, r.project_id);
  return r;
}

runsRouter.get('/runs/:id/events', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(idParams, req.params);
  const r = authedRun(user, id);
  // Every line the agent writes carries a `type`; the reader keeps the rest loose.
  const payload = runner.readRunEvents(r.id) as RunEvent[];
  res.json(payload);
});

// The live view of a flow the run is driving right now: the note names the
// flow and the step, the frame is the latest capture. Both are gone the
// moment the flow ends.
runsRouter.get('/runs/:id/live', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(idParams, req.params);
  const r = authedRun(user, id);
  res.setHeader('Cache-Control', 'no-store');
  res.json({ frame: liveFrames.read(r.id) });
});

runsRouter.get('/runs/:id/live/frame', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(idParams, req.params);
  const r = authedRun(user, id);
  const frame = liveFrames.framePath(r.id);
  if (!frame) {
    res.status(404).end();
    return;
  }
  res.setHeader('Cache-Control', 'no-store');
  res.type(frame.type);
  res.send(fs.readFileSync(frame.path));
});

runsRouter.get('/runs/:id/diff', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(idParams, req.params);
  const r = authedRun(user, id);
  if (!r.worktree || !fs.existsSync(r.worktree)) return res.json({ diff: '', stat: '', ahead: 0, gone: true });
  res.json(await gitops.diffVsBase(r.worktree, r.base_branch ?? 'main'));
});

runsRouter.post('/runs/:id/cancel', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(idParams, req.params);
  const r = authedRun(user, id);
  runner.cancelRun(r.id);
  res.json({ ok: true });
});

// What the two choices would actually cost on this run as it stands right now, so
// the question can name the stages rather than describe them in the abstract.
runsRouter.get('/runs/:id/intervention-options', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(idParams, req.params);
  const r = authedRun(user, id);
  const payload: InterventionOptions = runner.interventionOptions(r.id);
  res.json(payload);
});

// runner.sendToRun owns what a mode or role means and says so in its own words
// ("unknown mode ...", "unknown role ..."), so the schema only settles that each
// is a string when sent - a bad value still fails there, unchanged.
const runMessageBody = z.object({
  body: z.string().default(''),
  mode: z.string().optional(),
  role: z.string().optional(),
});

// A message addressed to the agent, as opposed to an intervention (which amends
// the spec). Delivered live if the stage is steerable right now, otherwise it
// waits for the next stage boundary.
runsRouter.post('/runs/:id/messages', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(idParams, req.params);
  const r = authedRun(user, id);
  const body = parseBody(runMessageBody, req.body);
  const result = runner.sendToRun(r.id, body.body, {
    userId: user.id,
    who: user.name,
    mode: body.mode as 'now' | 'interrupt' | undefined,
    role: body.role,
  });
  const payload: SendRunMessageResult = result;
  res.json(payload);
});

runsRouter.get('/runs/:id/messages', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(idParams, req.params);
  const r = authedRun(user, id);
  // mode and status are plain TEXT columns, so the row type widens them; the
  // only values ever written are the ones MessageMode and RunMessageStatus name.
  const payload: RunMessage[] = runner.listRunMessages(r.id) as RunMessage[];
  res.json(payload);
});

runsRouter.post('/runs/:id/messages/:mid/cancel', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id, mid } = parseParams(messageCancelParams, req.params);
  const r = authedRun(user, id);
  runner.cancelRunMessage(r.id, mid);
  res.json({ ok: true });
});

// runner.rerunFromStage owns whether the index actually belongs to this run's
// workflow ("that stage is not part of this run"); the schema only settles that
// what was sent is a number.
const rerunBody = z.object({ stage_index: z.coerce.number().int() });

// Rerun one stage and everything after it, on the same branch and worktree.
runsRouter.post('/runs/:id/rerun-from', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(idParams, req.params);
  const r = authedRun(user, id);
  const { stage_index: stageIndex } = parseBody(rerunBody, req.body);
  // Awaited: a rerun of a run whose stage was only just stopped waits for that
  // stage's loop to return before starting another (runner.rerunFromStage).
  await runner.rerunFromStage(r.id, stageIndex, user.id);
  res.json({ ok: true });
});

// ---------- the per-stage chat (docs/task-chat-plan.md) ----------
//
// One box, one open stage tab: what Send does, and what Stop/Skip/Resume mean,
// is entirely the stage's own state's to decide (runner.sayToStage,
// runner.stopStage/skipStage/resumeStage) - these routes only authorise,
// validate the shape, and call through.

const stageParams = idParams.extend({ stageId: nonEmptyString() });
const heldParams = idParams.extend({ interventionId: idSchema });

// sayToStage owns what counts as nothing to send and its wording ("say
// something to send"); the schema only settles that text is a string.
const stageSayBody = z.object({ text: nonEmptyString(), attachment_ids: z.array(idSchema).max(50).optional() });

runsRouter.post('/runs/:id/stages/:stageId/say', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id, stageId } = parseParams(stageParams, req.params);
  const r = authedRun(user, id);
  const body: StageSayRequest = parseBody(stageSayBody, req.body);
  const payload: StageSayResult = await runner.sayToStage(r.id, stageId, body.text, user.id, body.attachment_ids ?? []);
  res.json(payload);
});

runsRouter.post('/runs/:id/stages/:stageId/stop', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id, stageId } = parseParams(stageParams, req.params);
  const r = authedRun(user, id);
  runner.stopStage(r.id, stageId, user.id);
  res.json({ ok: true });
});

runsRouter.post('/runs/:id/stages/:stageId/skip', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id, stageId } = parseParams(stageParams, req.params);
  const r = authedRun(user, id);
  runner.skipStage(r.id, stageId, user.id);
  res.json({ ok: true });
});

runsRouter.post('/runs/:id/stages/:stageId/resume', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id, stageId } = parseParams(stageParams, req.params);
  const r = authedRun(user, id);
  runner.resumeStage(r.id, stageId);
  res.json({ ok: true });
});

// Take a held message back before its stage starts (stageChat.ts's hold/withdrawHeld).
runsRouter.delete('/runs/:id/held/:interventionId', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id, interventionId } = parseParams(heldParams, req.params);
  const r = authedRun(user, id);
  runner.withdrawHeld(r.id, interventionId, user.id);
  res.json({ ok: true });
});

function authedQuestion(user: AuthedRequest['user'], questionId: number): QuestionRow {
  const q = one<QuestionRow>('SELECT * FROM questions WHERE id = ?', questionId);
  if (!q) throw new HttpError(404, 'question not found');
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', q.task_id)!;
  requireProject(user, task.project_id);
  return q;
}

// runner.answerQuestion owns the "answer is empty" check and its wording.
const answerBody = z.object({ answer: z.string().default('') });

runsRouter.post('/questions/:id/answer', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(idParams, req.params);
  const q = authedQuestion(user, id);
  const { answer } = parseBody(answerBody, req.body);
  runner.answerQuestion(q.id, answer, user.id);
  res.json({ ok: true });
});

// runner.updateQuestionText owns the "plan text is empty" check and its wording.
const planTextBody = z.object({ full_text: z.string().default('') });

// Rewrite the plan a gate is asking about, before answering it.
runsRouter.patch('/questions/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(idParams, req.params);
  const q = authedQuestion(user, id);
  const { full_text: fullText } = parseBody(planTextBody, req.body);
  runner.updateQuestionText(q.id, fullText, user.id);
  res.json({ ok: true });
});

// A non-array (missing included) means no selections were made, same as before;
// runner.answerPlanQuestions owns falling each one back to its recommendation.
const planAnswersBody = z.object({ selections: z.array(z.unknown()).default([]) });

// Pick an answer (or accept the recommendation) for each of the plan's inline
// questions; folds the picks into the plan text ahead of the gate's own approve/
// request-changes/abort decision.
runsRouter.patch('/questions/:id/plan-answers', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(idParams, req.params);
  const q = authedQuestion(user, id);
  const { selections: raw } = parseBody(planAnswersBody, req.body);
  const selections = raw.map(s => (Number.isInteger(s) ? Number(s) : null));
  runner.answerPlanQuestions(q.id, selections, user.id);
  res.json({ ok: true });
});
