import { one, many, insert, update, parseJson } from '../../db.js';
import type { DecisionRow, QuestionRow, TaskRow } from '../../db/rows.js';
import type { DecisionKind } from '@friday/shared';
import * as push from '../push.js';
import { log } from '../../log.js';
import { emitState } from '../../sse.js';
import { type StageDef, type WorkflowDef } from '../../workflow-schema.js';
import { nowIso, truncate, errorMessage, HttpError } from '../../util.js';
import { activity, getRun, getStages, type RunRow } from './state.js';
import { emitRunEvent } from './events.js';
import { callCounter } from './counterCall.js';
import { counterPrompt, parseVerdict, answerTextFor, type Verdict } from './counterPrompt.js';
import { answerQuestion } from './answers.js';
import { isDriving, type AutopilotMode } from '../autopilot.js';
import { budgetHit, noteOutcome } from '../autopilotBreaker.js';
import { handOpenProposals } from '../proposalCounter.js';
import { featureParkNotice } from '../featureShipped.js';

// ---------- Autopilot (task #122) ----------
//
// A dispatcher in front of the runner's existing park. When a run parks on a
// question a person would otherwise answer - a human gate, an agent's mid-run
// question, an exhausted or blocked check - and the task runs on Autopilot (or
// the stage's own gate is 'agent'), the counter agent reads the same context a
// judge gets and answers the very same questions row through answers.ts, so
// every branch the runner already has for a person's answer is reused
// unchanged. Autopilot changes who confirms a hand-off, not what a confirmation
// does.
//
// What the counter agent may decide is deliberately narrower than what a person
// may: it approves or sends a gate back with a brief, answers a question, or
// steers a failed check - and it parks (leaves the question standing for a
// person) whenever it cannot make a safe call. It never aborts a run and never
// accepts work a check rejected, and it may steer one stage at most twice
// before it has to park: a gate that never passes must reach a person, not
// loop forever.
//
// Every decision is a `decisions` row, written 'pending' before the agent is
// asked - so a restart mid-call finds it (recoverPendingDecisions) and asks
// again - and settled with the verdict, the answer written, and the reasoning,
// which the task's timeline shows.
//
// This module imports answers.ts, which imports lifecycle.ts, which imports
// questions.ts, which imports this module: the cycle is inert at load (only
// hoisted function declarations and literal constants cross it) and only
// exists where the recursion really does - a question created, then decided,
// then the run resumed.

// How many times the counter agent may send one stage back (a rejected gate,
// guidance on a check) before its next steer becomes a park instead.
export const MAX_STEERS_PER_STAGE = 2;

// The decisions rows this process has a counter-agent call in flight for. A
// pending row alone cannot say that: it is pending from the moment it is
// written until the call returns, and a second dispatch in that window - the
// switch flipped on while an 'agent'-gated question is already being decided,
// or flipped off and on again - would start a second session on the same row,
// pay for it twice, and let the later settle() overwrite the real verdict.
// Kept in memory on purpose: a fresh process starts with it empty, which is
// exactly what lets recoverPendingDecisions() ask again about a call the last
// process never finished.
const inFlight = new Set<number>();

// The questions a person would otherwise be parked on that the counter agent
// takes in their place. A budget question is a money decision and stays a
// person's; a stage failure (retry, abort, or telling Friday what changed when the
// product will not start) is not a confirmation of finished work either, so it
// stays a person's too.
function decisionKindOf(questionKind: string): DecisionKind | null {
  if (questionKind === 'gate') return 'gate';
  if (questionKind === 'agent') return 'question';
  if (questionKind === 'check') return 'check';
  return null;
}

// Whether the counter agent decides this question rather than a person: every
// kind it handles on a task Autopilot drives (services/autopilot.ts isDriving:
// the task's own setting, else its feature's, else the project's), and a gate
// alone on a stage whose own gate is 'agent' whatever those say.
//
// A stage whose decision a person reopened is theirs for the rest of that run
// (the `where` argument, when the caller knows it): the question they are asked again after
// the rerun must not be taken by the agent whose call they just took back.
export function counterDecides(
  taskId: number,
  stage: Pick<StageDef, 'gate'>,
  questionKind: string,
  where?: { runId: number; stageId: string },
): boolean {
  const kind = decisionKindOf(questionKind);
  if (!kind) return false;
  if (where && heldForPerson(where.runId, where.stageId)) return false;
  if (kind === 'gate' && stage.gate === 'agent') return true;
  return isDriving(taskId);
}

// Whether a person reopened a counter-agent decision on this stage of this run.
export function heldForPerson(runId: number, stageId: string): boolean {
  return !!one(
    'SELECT 1 FROM decisions WHERE run_id = ? AND stage_id = ? AND reopened_at IS NOT NULL LIMIT 1',
    runId,
    stageId,
  );
}

export function listDecisions(taskId: number): DecisionRow[] {
  return many<DecisionRow>('SELECT * FROM decisions WHERE task_id = ? ORDER BY id', taskId);
}

// The pending row for a question, or a fresh one. One pending row per question
// at a time: a recovery pass and a switch flipped on can both reach the same
// open question, and must not ask the agent twice for it.
function pendingRowFor(run: RunRow, q: QuestionRow, kind: DecisionKind): DecisionRow {
  const existing = one<DecisionRow>(
    `SELECT * FROM decisions WHERE question_id = ? AND verdict = 'pending' ORDER BY id DESC LIMIT 1`,
    q.id,
  );
  if (existing) return existing;
  const id = insert('decisions', {
    project_id: run.project_id,
    task_id: run.task_id,
    run_id: run.id,
    question_id: q.id,
    stage_id: q.stage_id,
    kind,
    verdict: 'pending',
    answer: null,
    reasoning: '',
    cost_usd: 0,
    created_at: nowIso(),
    decided_at: null,
  });
  return one<DecisionRow>('SELECT * FROM decisions WHERE id = ?', id)!;
}

function steersSoFar(runId: number, stageId: string): number {
  return (
    one<{ n: number }>(
      `SELECT COUNT(*) AS n FROM decisions WHERE run_id = ? AND stage_id = ? AND verdict IN ('reject', 'guide')`,
      runId,
      stageId,
    )?.n ?? 0
  );
}

function verbFor(kind: DecisionKind, v: Verdict): string {
  switch (v.verdict) {
    case 'approve':
      return 'approved';
    case 'reject':
      return 'sent back';
    case 'answer':
      return 'answered';
    case 'guide':
      return 'gave guidance on';
    default:
      return kind === 'question' ? 'left the question for a person' : 'left for a person';
  }
}

// The counter agent's one call, its verdict written onto the decisions row and
// - unless it parked, or the world moved on while it thought - onto the
// question itself through answers.ts.
async function decide(decisionId: number): Promise<void> {
  const d = one<DecisionRow>('SELECT * FROM decisions WHERE id = ?', decisionId);
  if (!d || d.verdict !== 'pending' || d.question_id == null || d.run_id == null) return;
  const q = one<QuestionRow>('SELECT * FROM questions WHERE id = ?', d.question_id);
  const run = getRun(d.run_id);
  const kind = d.kind as DecisionKind;
  if (!q || !run) {
    settle(d, { verdict: 'park', reasoning: 'The question or its run no longer exists.', answer: '' }, 0);
    return;
  }
  if (q.answer) {
    settle(d, { verdict: 'park', reasoning: 'A person answered before the counter agent did.', answer: '' }, 0);
    return;
  }
  // A feature past its turn or hour cap gets no further automatic decisions: parked
  // with the reason, which is not the counter agent failing, so it is no strike.
  const over = budgetHit(run.task_id);
  if (over) {
    settle(d, { verdict: 'park', reasoning: over, answer: '' }, 0);
    return;
  }
  const steersLeft = Math.max(0, MAX_STEERS_PER_STAGE - steersSoFar(run.id, q.stage_id));
  emitRunEvent(run, {
    type: 'note',
    text: `Autopilot: the counter agent is deciding the "${q.stage_id}" ${kind === 'gate' ? 'gate' : kind === 'question' ? 'question' : 'check'} in the person's place.`,
  });

  let verdict: Verdict;
  let costUsd = 0;
  try {
    const prompt = await counterPrompt(run, q, kind, steersLeft);
    const res = await callCounter({
      run,
      agent: 'counter_gate',
      prompt,
      stageId: q.stage_id,
      tag: `counter-d${d.id}`,
    });
    costUsd = res.costUsd;
    verdict = res.ok
      ? parseVerdict(res.text, kind, steersLeft)
      : {
          verdict: 'park',
          reasoning: `The counter agent could not decide: ${truncate(res.error ?? 'its session failed', 300)}`,
          answer: '',
        };
  } catch (err) {
    verdict = {
      verdict: 'park',
      reasoning: `The counter agent could not decide: ${truncate(errorMessage(err), 300)}`,
      answer: '',
    };
  }

  // The world may have moved while the agent thought: a person answered, the
  // run was stopped, or Autopilot was switched off. Their call stands, and the
  // agent's is recorded as a park that says why.
  const fresh = one<QuestionRow>('SELECT * FROM questions WHERE id = ?', q.id);
  const freshRun = getRun(run.id);
  if (!fresh || fresh.answer || !freshRun || freshRun.status !== 'waiting') {
    settle(
      d,
      {
        verdict: 'park',
        reasoning: 'Someone answered, or the run stopped, before the counter agent decided.',
        answer: '',
      },
      costUsd,
    );
    return;
  }
  const wf = parseJson<WorkflowDef | null>(freshRun.workflow_def, null);
  const stageDef = wf?.stages.find(s => s.id === q.stage_id) ?? { gate: 'auto' as const };
  if (!counterDecides(freshRun.task_id, stageDef, q.kind, { runId: freshRun.id, stageId: q.stage_id })) {
    settle(
      d,
      {
        verdict: 'park',
        reasoning:
          'Autopilot was switched off while the counter agent was deciding, so the question is left for a person.',
        answer: '',
      },
      costUsd,
    );
    return;
  }

  settle(d, verdict, costUsd);
  if (verdict.verdict === 'park') {
    noteOutcome(freshRun.task_id, 'parked');
    return;
  }
  try {
    answerQuestion(q.id, answerTextFor(kind, q, verdict), null);
  } catch (err) {
    // A race with a person's own answer lands here (answers.ts refuses a
    // second answer); their answer stands and the log says so.
    if (!(err instanceof HttpError)) throw err;
    log.warn(`Autopilot could not write its answer to question ${q.id}: ${err.message}`);
  }
}

// Writes the verdict onto the row, the activity trail and the run's timeline.
function settle(d: DecisionRow, v: Verdict, costUsd: number): void {
  update('decisions', d.id, {
    verdict: v.verdict,
    answer: v.answer || null,
    reasoning: v.reasoning,
    cost_usd: costUsd,
    decided_at: nowIso(),
  });
  const kind = d.kind as DecisionKind;
  const run = d.run_id != null ? getRun(d.run_id) : null;
  const stageTitle = run ? (getStages(run).find(s => s.id === d.stage_id)?.title ?? d.stage_id) : d.stage_id;
  activity(d.task_id, null, 'autopilot_decided', {
    decision_id: d.id,
    kind,
    verdict: v.verdict,
    stage: stageTitle,
    reasoning: truncate(v.reasoning, 600),
    ...(v.answer ? { answer: truncate(v.answer, 400) } : {}),
  });
  if (run) {
    emitRunEvent(run, {
      type: 'note',
      text: `Autopilot ${verbFor(kind, v)} the "${stageTitle}" ${kind === 'gate' ? 'gate' : kind}: ${truncate(v.reasoning, 500)}`,
    });
    // A park is the moment the question becomes the person's after all: the
    // notification createQuestion held back for the counter agent goes now,
    // naming why the agent would not decide it.
    const q = d.question_id != null ? one<QuestionRow>('SELECT * FROM questions WHERE id = ?', d.question_id) : null;
    if (v.verdict === 'park' && q && !q.answer && getRun(run.id)?.status === 'waiting') {
      const title = one<Pick<TaskRow, 'title'>>('SELECT title FROM tasks WHERE id = ?', run.task_id)?.title ?? '';
      const feature = featureParkNotice(run.task_id, v.reasoning);
      push.notifyProject(run.project_id, {
        title: feature?.title ?? `Friday needs you · #${run.task_id} ${truncate(title, 40)}`,
        body: feature?.body ?? `Autopilot could not decide this safely: ${truncate(v.reasoning, 200)}\n${q.question}`,
        url: `/projects/${run.project_id}/board?task=${run.task_id}`,
        tag: `task-${run.task_id}`,
      });
    }
    emitState({ project_id: run.project_id, task_id: run.task_id });
  }
}

// Hands an open question to the counter agent, off the current stack: the
// question was just created inside the very stage loop that will now return
// 'waiting', and the agent's answer re-enters that loop through answers.ts, so
// nothing here may run before the caller has unwound. At most one call per
// decisions row at a time (see inFlight): a dispatch for a row already being
// decided is simply a no-op, whichever path asked for it.
export function dispatchDecision(questionId: number): void {
  const q = one<QuestionRow>('SELECT * FROM questions WHERE id = ?', questionId);
  const kind = q ? decisionKindOf(q.kind) : null;
  if (!q || !kind || q.answer) return;
  const run = getRun(q.run_id);
  if (!run) return;
  const row = pendingRowFor(run, q, kind);
  if (inFlight.has(row.id)) return;
  // Claimed here, synchronously, not inside the setImmediate callback: two
  // dispatches in the same tick must see each other before either runs.
  inFlight.add(row.id);
  setImmediate(() => {
    decide(row.id)
      .catch((err: unknown) => {
        log.error(`Autopilot decision ${row.id} failed: ${errorMessage(err)}`);
        const d = one<DecisionRow>('SELECT * FROM decisions WHERE id = ?', row.id);
        if (d?.verdict === 'pending')
          settle(
            d,
            {
              verdict: 'park',
              reasoning: `The counter agent could not decide: ${truncate(errorMessage(err), 300)}`,
              answer: '',
            },
            0,
          );
      })
      .finally(() => inFlight.delete(row.id));
  });
}

// For tests: whether this process is still deciding the given row.
export function isDeciding(decisionId: number): boolean {
  return inFlight.has(decisionId);
}

// Every open question the counter agent should be deciding and is not: a
// call that was in flight when the server stopped (its row still 'pending'),
// or a question created in the moment between the park and the row. Called
// once at boot, after the active runs are reattached - in a process whose
// inFlight set is still empty, so a pending row the previous process never
// settled is asked about again rather than skipped as "already being decided".
export function recoverPendingDecisions(): void {
  const open = many<QuestionRow & { workflow_def: string; task_id: number }>(
    `SELECT q.*, r.workflow_def FROM questions q JOIN runs r ON r.id = q.run_id
     WHERE q.answer IS NULL AND r.status = 'waiting' AND q.kind IN ('gate', 'agent', 'check')
     ORDER BY q.id`,
  );
  let n = 0;
  for (const q of open) {
    const wf = parseJson<WorkflowDef | null>(q.workflow_def, null);
    const stage = wf?.stages.find(s => s.id === q.stage_id) ?? { gate: 'auto' as const };
    if (!counterDecides(q.task_id, stage, q.kind, { runId: q.run_id, stageId: q.stage_id })) continue;
    // A question the agent already parked stays with the person.
    const decided = one(`SELECT 1 FROM decisions WHERE question_id = ? AND verdict != 'pending'`, q.id);
    if (decided) continue;
    dispatchDecision(q.id);
    n++;
  }
  if (n) log.info(`Autopilot: asking the counter agent again about ${n} open question(s) after restart.`);
}

// Hands every question already open on a task Autopilot now drives to the
// counter agent, unless a call for it is already in flight or settled
// (dispatchDecision leaves an in-flight call to finish). Run after any switch
// that can newly drive tasks - the task's, its feature's, the project's.
export function handOpenQuestions(projectId: number, taskIds?: number[]): void {
  const open = many<QuestionRow>(
    `SELECT q.* FROM questions q JOIN runs r ON r.id = q.run_id JOIN tasks t ON t.id = q.task_id
     WHERE t.project_id = ? AND q.answer IS NULL AND r.status = 'waiting' ORDER BY q.id`,
    projectId,
  );
  for (const q of open) {
    if (taskIds && !taskIds.includes(q.task_id)) continue;
    if (!decisionKindOf(q.kind) || !isDriving(q.task_id) || heldForPerson(q.run_id, q.stage_id)) continue;
    if (one(`SELECT 1 FROM decisions WHERE question_id = ? AND verdict != 'pending'`, q.id)) continue;
    dispatchDecision(q.id);
  }
  // Proposed tasks waiting on a task that is now driven go the same way.
  handOpenProposals(projectId, taskIds);
}

// A task's own switch, from the rail (routes/tasks.ts's PATCH): true is explicit
// on, false is explicit off, null follows the feature and then the project. On
// a feature (umbrella) the same value is the feature's flag, which its children
// inherit. Anything that newly drives a task hands an already-open question to
// the counter agent right away; switching off leaves an open question with the
// person (decide() re-checks isDriving before it writes an answer) and lets the
// stage in flight finish as it would have anyway.
export function setTaskAutopilot(taskId: number, on: boolean | null, userId: number | null): void {
  const task = one<TaskRow>('SELECT * FROM tasks WHERE id = ?', taskId);
  if (!task) throw new HttpError(404, 'task not found');
  const mode: AutopilotMode | null = on === null ? null : on ? 'on' : 'off';
  if ((task.autopilot_mode ?? null) === mode) return;
  update('tasks', taskId, { autopilot_mode: mode, updated_at: nowIso() });
  activity(taskId, userId, 'autopilot_changed', { on });
  emitState({ project_id: task.project_id, task_id: taskId });
  // A feature's flag reaches its children, so their open questions count too.
  const family = [
    taskId,
    ...many<Pick<TaskRow, 'id'>>('SELECT id FROM tasks WHERE parent_id = ?', taskId).map(r => r.id),
  ];
  handOpenQuestions(task.project_id, family);
}
