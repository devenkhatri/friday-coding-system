import { one, update, parseJson } from '../../db.js';
import type { QuestionRow } from '../../db/rows.js';
import * as learning from '../learning.js';
import * as planQuestions from '../planQuestions.js';
import type { PlanQuestion } from '../planQuestions.js';
import { emitState } from '../../sse.js';
import { nowIso, truncate, HttpError, errorMessage } from '../../util.js';
import { activity, getRun, getStages, saveStages, saveStagesQuiet, type RunRow } from './state.js';
import { emitRunEvent } from './events.js';
import { applyPlanEffort } from './planEffort.js';
import { applyPlanTitle } from './planTitle.js';
import { abortRun, execute, markRunFailed } from './lifecycle.js';
import { resumeAfterProposal } from './proposalPark.js';
import { TELL_FRIDAY_OPTION } from './stageApp.js';

// ---------- human interactions ----------
//
// The other half of questions.ts: what happens when the human answers. Every
// branch below either ends the run or resumes it at a stage, which is why this
// sits above the lifecycle rather than beside the asking.

// A gate question carries the stage's full output - for a plan stage, the plan
// itself. The human can rewrite it while the gate is still open, so the recorded
// plan is the one they actually agreed to. Once answered, that record is frozen.
export function updateQuestionText(questionId: number, fullText: string, userId: number): void {
  const q = one<QuestionRow>('SELECT * FROM questions WHERE id = ?', questionId);
  if (!q) throw new HttpError(404, 'question not found');
  const run = getRun(q.run_id);
  if (!run) throw new HttpError(404, 'run not found');
  // A plan stays editable after its gate has been answered. It is the document of
  // record for the work, and being able to correct it without cancelling the run
  // is the point; what an edit no longer does at that stage is change what already
  // ran, which is what "Rerun from here" is for.
  const settled = !!q.answer;
  const text = String(fullText ?? '').trim();
  if (!text) throw new HttpError(400, 'plan text is empty');

  update('questions', q.id, { full_text: text });
  activity(run.task_id, userId, 'plan_edited', { stage: q.stage_id, settled });
  if (!settled) {
    // A human rewriting a plan before approving it is a weak signal that the stage
    // missed something. Editing a settled plan is bookkeeping, not a miss.
    learning.recordIncident(
      run,
      q.stage_id,
      'plan_edited',
      0,
      `The human edited the "${q.stage_id}" plan before approving it.`,
    );
  }
  emitRunEvent(run, {
    type: 'note',
    text: settled
      ? `The human edited the "${q.stage_id}" plan after it was approved; stages already run are unchanged.`
      : `The human edited the "${q.stage_id}" plan while it waits for review.`,
  });
  emitState({ project_id: run.project_id, task_id: run.task_id });
}

// Records which option the human picked for each of the plan's inline questions
// and folds the choices into the plan text itself - the same document the gate's
// Approve/Request changes/Abort buttons act on, so answering a question here
// never needs a second, separate approval step. Selecting again (changing one's
// mind before approving) simply re-folds, replacing the previous block.
export function answerPlanQuestions(questionId: number, selections: (number | null)[], userId: number): void {
  const q = one<QuestionRow>('SELECT * FROM questions WHERE id = ?', questionId);
  if (!q) throw new HttpError(404, 'question not found');
  const run = getRun(q.run_id);
  if (!run) throw new HttpError(404, 'run not found');
  const questions = parseJson<(PlanQuestion & { selected: number | null })[]>(q.plan_questions, []);
  if (!questions.length) throw new HttpError(400, 'this plan has no open questions');

  const resolved = questions.map((pq, i) => {
    const picked = Number.isInteger(selections[i]) ? Number(selections[i]) : (pq.recommended ?? 0);
    return { ...pq, selected: Math.max(0, Math.min(pq.options.length - 1, picked)) };
  });
  const folded = planQuestions.foldAnswers(
    q.full_text ?? '',
    resolved.map(r => ({ question: r.question, answer: r.options[r.selected] })),
  );
  update('questions', q.id, { plan_questions: JSON.stringify(resolved), full_text: folded });
  activity(run.task_id, userId, 'plan_questions_answered', { stage: q.stage_id, count: resolved.length });
  emitState({ project_id: run.project_id, task_id: run.task_id });
}

// `userId` is null when Friday itself answers: the counter agent deciding a
// gate, a question or a check in a person's place on an Autopilot task
// (autopilot.ts). Every branch below is the same either way - the answer is
// the answer whoever wrote it - which is the point: Autopilot changes who
// confirms a hand-off, not what a confirmation does.
export function answerQuestion(questionId: number, answerText: string, userId: number | null): void {
  const q = one<QuestionRow>('SELECT * FROM questions WHERE id = ?', questionId);
  if (!q) throw new HttpError(404, 'question not found');
  if (q.answer) throw new HttpError(400, 'question already answered');
  const run = getRun(q.run_id);
  if (!run || run.status !== 'waiting') throw new HttpError(400, 'this run is no longer waiting');
  answerText = String(answerText ?? '').trim();
  if (!answerText) throw new HttpError(400, 'answer is empty');

  update('questions', q.id, { answer: answerText, answered_by: userId, answered_at: nowIso() });
  activity(run.task_id, userId, 'question_answered', { answer: truncate(answerText, 200) });
  emitRunEvent(run, { type: 'answer', stage: q.stage_id, answer: truncate(answerText, 300) });
  const i = q.stage_index;
  // The worker is told who decided, honestly: an answer written by the counter
  // agent on Autopilot must not read to it as a person's words.
  const who = userId == null ? 'Friday (deciding on Autopilot)' : 'The human';

  const resumeAt = (fromStage: number, ctxText: string | null) => {
    update('runs', run.id, { status: 'running' });
    update('tasks', run.task_id, { status: 'running', updated_at: nowIso() });
    emitState({ project_id: run.project_id, task_id: run.task_id });
    execute(run.id, fromStage, ctxText ? { text: ctxText } : null).catch((err: unknown) =>
      markRunFailed(run.id, errorMessage(err)),
    );
  };

  if (q.kind === 'agent') {
    resumeAt(
      i,
      `${who} answered your question: ${answerText}\nContinue the stage and complete it. Remember to end with FRIDAY_STAGE_RESULT.`,
    );
  } else if (q.kind === 'gate') {
    answerGate(q, run, i, answerText, resumeAt, userId, who);
  } else if (q.kind === 'proposal') {
    resumeAfterProposal(q, run, resumeAt);
  } else if (q.kind === 'budget') {
    if (/^continue/i.test(answerText)) {
      update('runs', run.id, { budget_waived: 1 });
      resumeAt(i, null);
    } else {
      learning.recordIncident(run, q.stage_id, 'budget_stop', 0, q.question);
      abortRun(run.id, 'aborted at the budget guard');
    }
  } else if (q.kind === 'check') {
    answerCheck(q, run, i, answerText, resumeAt, who);
  } else if (q.kind === 'failure') {
    if (/^retry/i.test(answerText)) {
      const stages = getStages(getRun(run.id)!);
      stages[i].attempts = 0;
      stages[i].status = 'pending';
      saveStages(run.id, stages);
      resumeAt(
        i,
        stages[i].session_id
          ? 'The human chose to retry this stage. Take a fresh look at the failure, fix the root cause, and complete the stage. End with FRIDAY_STAGE_RESULT.'
          : null,
      );
    } else if (offersHint(q) && !/^abort/i.test(answerText)) {
      // "Tell Friday what changed" (stageApp.ts's parkStuck) carries free text,
      // and so does a bare answer typed instead of picking an option: forget the
      // saved recipe, keep the words for discovery, and run the stage again.
      const hint = answerText.replace(/^tell friday what changed[^\n]*\n?(note:\s*)?/i, '').trim();
      update('projects', run.project_id, { verification: null });
      const stages = getStages(getRun(run.id)!);
      stages[i].attempts = 0;
      stages[i].status = 'pending';
      stages[i].discovery_hint = hint || undefined;
      saveStages(run.id, stages);
      emitRunEvent(run, {
        type: 'note',
        text: hint
          ? 'Forgetting how the product used to start; working it out again with what the human said changed.'
          : 'Forgetting how the product used to start; working it out again.',
      });
      resumeAt(i, null);
    } else {
      abortRun(run.id, 'aborted after stage failure');
    }
  }
}

type ResumeAt = (fromStage: number, ctxText: string | null) => void;

// Whether this failure question is the one that can take a hint (stageApp.ts).
function offersHint(q: QuestionRow): boolean {
  return parseJson<string[]>(q.options, []).includes(TELL_FRIDAY_OPTION);
}

function answerGate(
  q: QuestionRow,
  run: RunRow,
  i: number,
  answerText: string,
  resumeAt: ResumeAt,
  userId: number | null,
  who: string,
): void {
  if (/^approve/i.test(answerText)) {
    // An approved plan whose overview names a different effort level is the
    // planner's revision of what the ticket is worth, and it reaches the stage
    // that starts next (planEffort.ts).
    applyPlanEffort(run, q.full_text, userId);
    applyPlanTitle(run, q.full_text);
    // Same fold as auto-approve, into the stage's summary rather than just its
    // full plan text: whatever the human picked (or left at the recommendation)
    // must reach the next stage via contextBlocks, not only the plan card's
    // version history.
    const planQs = parseJson<(PlanQuestion & { selected: number | null })[]>(q.plan_questions, []);
    if (planQs.length) {
      const stages = getStages(run);
      const answers = planQs.map(pq => ({
        question: pq.question,
        answer: pq.options[pq.selected ?? pq.recommended ?? 0],
      }));
      stages[i].summary = planQuestions.foldAnswers(stages[i].summary, answers);
      saveStagesQuiet(run.id, stages);
    }
    resumeAt(i + 1, null);
  } else if (/^request/i.test(answerText)) {
    learning.recordIncident(run, q.stage_id, 'changes_requested', 0, answerText);
    resumeAt(
      i,
      `${who} reviewed your "${q.stage_id}" output and requests changes: ${answerText}\nApply the requested changes, then end with FRIDAY_STAGE_RESULT.`,
    );
  } else {
    abortRun(run.id, 'aborted at gate by the human');
  }
}

// A stage whose check ran out of rounds under the `human` policy. Any answer
// that is not one of the two terminal options is guidance for the worker,
// which resumes with a fresh round budget - a human's steer is never a
// rejection.
function answerCheck(
  q: QuestionRow,
  run: RunRow,
  i: number,
  answerText: string,
  resumeAt: ResumeAt,
  who: string,
): void {
  if (/^stop/i.test(answerText)) {
    abortRun(run.id, 'stopped after a failed check');
  } else if (/^accept/i.test(answerText)) {
    const stages = getStages(getRun(run.id)!);
    stages[i].status = 'done';
    saveStages(run.id, stages);
    emitRunEvent(run, { type: 'note', text: `${who} accepted the "${q.stage_id}" work as-is despite the check.` });
    resumeAt(i + 1, null);
  } else {
    // "Decide (add a note)" is the option a judge-raised decision offers; the
    // person's note is the decision, and the worker gets it the same way it
    // gets guidance on an exhausted check.
    const guidance = answerText.replace(/^(give guidance|decide)[^\n]*\n?(note:\s*)?/i, '').trim() || answerText;
    learning.recordIncident(run, q.stage_id, 'changes_requested', 0, guidance);
    resumeAt(
      i,
      `An independent check of your "${q.stage_id}" work did not pass, and ${who === 'The human' ? 'the human' : who} reviewed its findings. Their guidance: ${guidance}\nApply it, then end with FRIDAY_STAGE_RESULT.`,
    );
  }
}
