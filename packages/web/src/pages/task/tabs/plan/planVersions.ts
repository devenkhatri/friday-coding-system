// Pure helpers for the Plan tab (docs/task-tabs-plan.md, "Plan tab"). A plan
// version is one plan gate question - the runner opens a fresh gate every time
// the plan stage writes or rewrites its document, so the task's gate questions
// *are* its plan history. Kept free of components, like planOverview.ts next
// door, so both the tab and its tests can reach for the same reading of the data.

import { stripMarkers, type Question, type Run, type TaskDetail } from '../../../../api';

// Every plan version this task has ever had, oldest first - the order a
// version's number ("Version 3") counts from. The tab itself renders newest
// first; PlanTab reverses this array rather than renumbering from a second
// sort, so the two orderings can never drift apart.
export function planVersions(data: TaskDetail): Question[] {
  return data.questions.filter(q => q.kind === 'gate' && /plan/i.test(q.stage_id)).sort((a, b) => a.id - b.id);
}

// The run a plan version was written on, for run.status - a version is only
// editable, and only carries a live Approve/Change something/Abort card, while
// that run is still parked waiting on it.
export function runFor(data: TaskDetail, version: Question): Run | null {
  return data.runs.find(r => r.id === version.run_id) ?? null;
}

// What a version's recorded answer means, in the words the page speaks. The
// same three rules the thread's plan card reads its version history by
// (thread/PlanCard.tsx's answerReads).
export function answerReads(answer: string): string {
  if (/^approve/i.test(answer)) return 'Approved';
  if (/^abort/i.test(answer)) return 'Aborted';
  return 'Changes requested';
}

export function answerTone(answer: string | null): string {
  if (!answer) return 'text-warn';
  if (/^approve/i.test(answer)) return 'text-ok';
  if (/^abort/i.test(answer)) return 'text-danger';
  return 'text-accent';
}

// A gate with no plan text of its own falls back to the question, which the
// runner opens with its own framing ("Review the "Plan" stage output.") before
// the summary a reader actually wants. Dropped, so the version reads as the
// summary it is - the same rule thread/PlanCard.tsx applies.
const GATE_PREFIX = /^Review the "[^"]*" stage output\.\s*/;

export function planTextOf(version: Question): string {
  return stripMarkers((version.full_text?.trim() ?? '') || version.question.trim().replace(GATE_PREFIX, '')).trim();
}

// Editable, and eligible for the gate card, only while the run that opened it
// is still parked waiting on an answer - once it is answered, or the run has
// moved on (retried, aborted, a later version superseding it), the text is
// history.
export function isOpen(data: TaskDetail, version: Question): boolean {
  if (version.answer) return false;
  const run = runFor(data, version);
  return run?.status === 'waiting';
}
