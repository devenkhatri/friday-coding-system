import { one, many, insert, update } from '../../db.js';
import type { QuestionRow, TaskRow } from '../../db/rows.js';
import * as planQuestions from '../planQuestions.js';
import type { PlanQuestion } from '../planQuestions.js';
import * as push from '../push.js';
import { bus, emitState } from '../../sse.js';
import type { StageDef } from '../../workflow-schema.js';
import { nowIso, truncate } from '../../util.js';
import { activity, getStages, saveStagesQuiet, type RunRow } from './state.js';
import { emitRunEvent } from './events.js';
import { applyPlanEffort } from './planEffort.js';
import { counterDecides, dispatchDecision } from './autopilot.js';
import { isDriving } from '../autopilot.js';

// Parking a run on a human. A question is the only thing that stops a run
// without ending it: the row is the record, the run goes to 'waiting', and
// answering it (see answers.ts) resumes the exact session by id.
//
// On an Autopilot task (or a stage whose gate is 'agent'), the same park is
// where the counter agent steps in: the question is created exactly as it
// would be for a person, then handed to autopilot.ts, which answers it through
// answers.ts or leaves it standing. Returns the question's id.

// Which questions still need a person, as SQL. `answer IS NULL` on its own is
// not that test: cancelling a run at a gate (lifecycle.ts's abortRun) leaves its
// question unanswered for good, and answers.ts already refuses one whose run has
// moved on - "this run is no longer waiting". This is that same rule, read
// rather than enforced, so a surface can never offer a person a click the server
// would reject: a question is open exactly while the run that asked is still
// parked on it, which createQuestion below is the only thing that makes true. A
// task never has two active runs on one repository (startTaskForRepos refuses),
// so this is also what stops a question superseded by a later run on the same
// task from counting (task #120). Every reader that surfaces a question as
// something to answer uses this rather than repeating half of it.
//
// The caller must alias the questions table `q`; the correlated subquery names
// its own alias so it can never collide with the caller's runs alias.
export const OPEN_QUESTION_SQL = `q.answer IS NULL AND EXISTS (
       SELECT 1 FROM runs open_q_run WHERE open_q_run.id = q.run_id AND open_q_run.status = 'waiting')`;

export function createQuestion(
  run: RunRow,
  stage: StageDef,
  stageIndex: number,
  kind: string,
  question: string,
  options: string[],
  context: string,
  fullText: string | null = null,
  planQs: PlanQuestion[] | null = null,
): number {
  const questionId = insert('questions', {
    task_id: run.task_id,
    run_id: run.id,
    stage_id: stage.id,
    stage_index: stageIndex,
    kind,
    question,
    options: JSON.stringify(options),
    context,
    full_text: fullText,
    plan_questions: planQs?.length ? JSON.stringify(planQs.map(q => ({ ...q, selected: null }))) : null,
    answer: null,
    answered_by: null,
    created_at: nowIso(),
    answered_at: null,
  });
  update('runs', run.id, { status: 'waiting' });
  update('tasks', run.task_id, { status: 'waiting', updated_at: nowIso() });
  activity(run.task_id, null, 'question_asked', { question: truncate(question, 200), kind });
  const qTask = one<Pick<TaskRow, 'title'>>('SELECT title FROM tasks WHERE id = ?', run.task_id);
  // Whether this question is the counter agent's to answer rather than a
  // person's (autopilot.ts): decided once here, and carried on everything
  // below that would otherwise summon a person for it.
  // A question parked on a proposal is nobody's to answer by hand while
  // Autopilot drives the task: the counter agent decides the proposal itself
  // (services/proposalCounter.ts) and the run resumes when that work is done.
  const counter =
    counterDecides(run.task_id, stage, kind, { runId: run.id, stageId: stage.id }) ||
    (kind === 'proposal' && isDriving(run.task_id));
  // task_title lets a listener (e.g. the voice assistant's proactive announcer) say
  // which run needs a person without a second lookup; question_id ties the event to
  // the row so a client can jump straight to answering it; deciding tells that
  // same listener nobody is being asked yet, so it stays quiet.
  emitRunEvent(run, {
    type: 'question',
    stage: stage.id,
    kind,
    question_id: questionId,
    question: truncate(question, 500),
    options,
    task_title: qTask?.title ?? null,
    deciding: counter,
  });
  bus.emit('slots', { project_id: run.project_id }); // a parked run frees its slot
  // A question the counter agent takes is not yet anyone's to answer: the
  // person is notified only if the agent parks it (autopilot.ts settles that
  // through the same state event the card reads).
  if (!counter) {
    push.notifyProject(run.project_id, {
      title: `Friday needs you · #${run.task_id} ${truncate(qTask?.title ?? '', 40)}`,
      body: question,
      url: `/projects/${run.project_id}/board?task=${run.task_id}`,
      tag: `task-${run.task_id}`,
    });
  }
  emitState({ project_id: run.project_id, task_id: run.task_id });
  if (counter) dispatchDecision(questionId);
  return questionId;
}

// Auto Approve Plans skips the pause: each open question is settled with its
// recommended answer, folded into the plan text, and the whole thing is recorded
// as an already-answered gate - so the plan still gets a version in the plan
// card's history and an audit trail, but nothing waits on a human. `continue`s
// the run in place.
export function recordAutoApprovedGate(
  run: RunRow,
  stage: StageDef,
  stageIndex: number,
  summary: string,
  fullText: string | null,
  questions: PlanQuestion[],
): void {
  const resolved = questions.map(q => ({ ...q, selected: q.recommended ?? 0 }));
  const answers = resolved.map(q => ({ question: q.question, answer: q.options[q.selected] }));
  const foldedText = questions.length ? planQuestions.foldAnswers(fullText ?? '', answers) : fullText;
  // Fold into the stage's own summary too, not just its full plan text: the
  // summary (not full_text) is what contextBlocks carries forward to the next
  // stage, so without this a human overriding a recommendation would never
  // reach it - the implement stage would still see the agent's original guess.
  if (resolved.length) {
    const stages = getStages(run);
    stages[stageIndex].summary = planQuestions.foldAnswers(stages[stageIndex].summary, answers);
    saveStagesQuiet(run.id, stages);
  }
  insert('questions', {
    task_id: run.task_id,
    run_id: run.id,
    stage_id: stage.id,
    stage_index: stageIndex,
    kind: 'gate',
    question: `Review the "${stage.title}" stage output. ${truncate(summary, 800)}`,
    options: JSON.stringify(['Approve and continue', 'Request changes (add a note)', 'Abort run']),
    context: `Gate on stage "${stage.title}"`,
    full_text: foldedText,
    plan_questions: resolved.length ? JSON.stringify(resolved) : null,
    answer: 'Approve and continue',
    answered_by: null,
    created_at: nowIso(),
    answered_at: nowIso(),
  });
  activity(run.task_id, null, 'plan_auto_approved', { stage: stage.id, questions: resolved.length });
  // An auto-approved plan is still an approved plan, so its overview's effort
  // level lands on the task the same way a human's approval would.
  applyPlanEffort(run, foldedText, null);
  emitRunEvent(run, {
    type: 'note',
    text: `Plan auto-approved (Auto Approve Plans is on)${resolved.length ? `; ${resolved.length} open question(s) resolved with the recommended answer.` : '.'}`,
  });
  emitState({ project_id: run.project_id, task_id: run.task_id });
}

// The answer recorded on a question a message or a rerun has overtaken. The
// questions table has no status of its own - a question is open exactly while
// it has no answer and its run is still parked on it (OPEN_QUESTION_SQL above)
// - so this is how "settled elsewhere" is written, the same way an
// auto-approved gate is.
const SUPERSEDED = 'Superseded by a message sent to this stage';

// Settle every open question on these stages as superseded. A stage being
// revised or rerun, and every stage reset behind it, is about to run again from
// a state nothing that was asked about it still describes - and a question left
// with no answer is one the person is still being asked, which would leave the
// run holding two open gates for the same stage the moment it parks again.
// Shared by stageChat.ts's revise and lifecycle.ts's rerunFromStage, which
// rewind a run the same way for different reasons.
export function supersedeQuestionsOn(run: RunRow, stageIds: string[], userId: number | null): void {
  if (!stageIds.length) return;
  const open = many<Pick<QuestionRow, 'id'>>(
    `SELECT id FROM questions WHERE run_id = ? AND answer IS NULL AND stage_id IN (${stageIds.map(() => '?').join(',')})`,
    run.id,
    ...stageIds,
  );
  for (const q of open) {
    update('questions', q.id, { answer: SUPERSEDED, answered_by: userId, answered_at: nowIso() });
  }
}
