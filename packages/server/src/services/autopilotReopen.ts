import { one, update } from '../db.js';
import type { DecisionRow, QuestionRow } from '../db/rows.js';
import { emitState } from '../sse.js';
import { HttpError, nowIso } from '../util.js';
import * as runner from './runner.js';
import { getRun } from './runner/state.js';

// Reopen (docs/autopilot-plan.md, Chunk G3): a person disagrees with a call the
// counter agent made - a gate it approved, a question it answered, a check it
// steered - and takes it back. Every decision is written down where the person
// would have made it, and "every decision can be reopened" is the promise that
// makes Autopilot safe to walk away from.
//
// Taking it back means what "Rerun from here" already means, because by the time
// anyone reopens it the run has usually carried on from the agent's answer: the
// stage is run again (runner.rerunFromStage supersedes the answered question and
// resets the stages behind it), and the question it asks the second time is the
// person's, not the agent's - the reopened_at stamp is what
// runner/autopilot.ts's heldForPerson reads, so counterDecides says no for that
// stage of that run.
//
// A park is not reopenable (it already is the person's), nor a merge or a
// proposal: a merged pull request cannot be un-merged by a rerun.

const REOPENABLE_KINDS = ['gate', 'question', 'check'];
const SETTLED_VERDICTS = ['approve', 'reject', 'answer', 'guide'];

export function reopenable(
  d: Pick<DecisionRow, 'kind' | 'verdict' | 'reopened_at' | 'question_id' | 'run_id'>,
): boolean {
  return (
    REOPENABLE_KINDS.includes(d.kind) &&
    SETTLED_VERDICTS.includes(d.verdict) &&
    !d.reopened_at &&
    d.question_id != null &&
    d.run_id != null
  );
}

export async function reopenDecision(decisionId: number, userId: number): Promise<void> {
  const d = one<DecisionRow>('SELECT * FROM decisions WHERE id = ?', decisionId);
  if (!d) throw new HttpError(404, 'decision not found');
  if (!reopenable(d)) throw new HttpError(400, 'this decision cannot be reopened');
  const q = one<QuestionRow>('SELECT * FROM questions WHERE id = ?', d.question_id);
  const run = getRun(d.run_id!);
  if (!q || !run) throw new HttpError(400, 'the question or its run no longer exists, so there is nothing to reopen');
  if (run.status === 'running') throw new HttpError(409, 'stop this run before reopening a decision on it');

  // Stamped first: the rerun asks the question again as soon as the stage ends,
  // and by then the agent must already know it is not its to answer.
  update('decisions', d.id, { reopened_at: nowIso() });
  try {
    await runner.rerunFromStage(run.id, q.stage_index, userId);
  } catch (err) {
    update('decisions', d.id, { reopened_at: null });
    throw err;
  }
  runner.activity(d.task_id, userId, 'autopilot_reopened', { decision_id: d.id, kind: d.kind, stage: d.stage_id });
  emitState({ project_id: d.project_id, task_id: d.task_id });
}
