// System-line wording: which task_activity rows and Friday comments become a
// grey line in the thread, and what they say. Kept apart from buildThread.ts
// because the "keep or skip, and how it reads" decision is the one a product
// reviewer will want to re-tune without reading the ordering logic around it.

import { activityText } from '../tabs/activity/activityText';
import type { Activity, Comment } from '../../../api';
import type { ThreadTone } from './types';

// Every other activity type either has no card yet (out of scope) or is already
// said by a card: created (the ask), run_started/run_done (the run and review
// items), question_asked/question_answered (the question card itself),
// pr_created (the review card's link), followup_requested (the followup item),
// commented (a note/reply item already carries it), plan_questions_answered and
// plan_edited (the plan card), comment_deleted (bookkeeping that only the
// Details sheet's full log needs to keep).
const KEPT_ACTIVITY_TYPES = new Set([
  'status_changed',
  'approved',
  'reopened',
  'unapproved',
  'run_canceled',
  'run_failed',
  'pr_check_failed',
  'escalated',
  'stage_rerun',
  'spec_folded',
  'plan_auto_approved',
  // What the task is now worth, and why - the plan's own revision of it reads
  // as part of the thread rather than as something only the Activity tab holds.
  'effort_level_changed',
  // Task #122: every decision the counter agent made in the person's place,
  // with its reasoning, and the switch that put it in charge - the thread is
  // where a person reads what happened while they were away.
  'autopilot_changed',
  'autopilot_decided',
]);

// activityText.ts's dictionary does not cover these three - they are newer
// than that file, or narrow enough that nothing else reads them - so this fills
// in their plain-language wording without touching a file this program does not
// own. Fields read off Activity.data mirror the server calls that write them
// (services/runner/lifecycle.ts's stage_rerun, services/runner/questions.ts's
// plan_auto_approved, services/learning/incidents.ts's escalated).
// The two Autopilot rows (services/runner/autopilot.ts) are worded here too,
// but for a different reason: activityText.ts phrases them to follow the actor
// the Activity tab prints ("Friday on Autopilot, approved ..."), and a system
// line has no actor in front of it, so the thread's version has to be a whole
// clause that names Friday itself.
// Activity.data is a loose Record<string, unknown> (see ActivityData in
// ../activityText.ts), so a field read off it needs narrowing before it can be
// interpolated - `String(unknown)` risks "[object Object]" and the linter
// rightly refuses it.
function str(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
}

// Task #122: what the counter agent did with a checkpoint, as one clause with
// Friday as its subject and the reasoning after a colon.
function autopilotDecidedLine(d: Record<string, unknown>): string {
  if (d.kind === 'merge') {
    const text =
      d.verdict === 'merge'
        ? 'Friday decided to merge the pull request (auto-merge)'
        : 'Friday left the task in Review for a person (auto-merge)';
    const why = str(d.reasoning);
    return why ? `${text}: ${why}` : text;
  }
  const step = d.stage ? `the "${str(d.stage)}" step` : 'the step';
  const reasoning = str(d.reasoning);
  const head: Record<string, string> = {
    approve: `Friday approved ${step} on Autopilot`,
    reject: `Friday sent ${step} back with changes on Autopilot`,
    answer: `Friday answered the agent's question on ${step} on Autopilot${d.answer ? ` with "${str(d.answer)}"` : ''}`,
    guide: `Friday gave guidance on the check that failed on ${step}, on Autopilot`,
    park: `Friday could not decide ${d.kind === 'question' ? 'the question on ' : ''}${step} safely on Autopilot and left it for a person`,
  };
  const text = head[str(d.verdict)] ?? `Friday decided ${step} on Autopilot`;
  return reasoning ? `${text}: ${reasoning}` : text;
}

const EXTRA_ACTIVITY_TEXT: Record<string, (d: Record<string, unknown>) => string> = {
  escalated: d => {
    const from = str(d.from_task);
    return `opened a new task for this recurring failure${from ? ` (from #${from})` : ''}`;
  },
  stage_rerun: d => `reran from the "${str(d.stage)}" step`,
  plan_auto_approved: () => 'the plan was approved automatically (Auto Approve Plans is on)',
  autopilot_changed: d => (d.on ? 'Autopilot was switched on' : 'Autopilot was switched off'),
  autopilot_decided: autopilotDecidedLine,
};

const ACTIVITY_TONE: Record<string, ThreadTone> = {
  approved: 'ok',
  plan_auto_approved: 'ok',
  run_failed: 'danger',
  pr_check_failed: 'danger',
  escalated: 'danger',
  run_canceled: 'warn',
  reopened: 'warn',
  unapproved: 'warn',
  stage_rerun: 'warn',
};

export interface SystemLine {
  text: string;
  tone: ThreadTone;
}

// A decision's tone is its verdict's: a park is the one that needs the person.
function decisionTone(data: Record<string, unknown>): ThreadTone {
  return data.verdict === 'park' ? 'warn' : data.verdict === 'approve' || data.verdict === 'merge' ? 'ok' : 'muted';
}

/** The system line for a task_activity row, or null when a card already says it. */
export function activitySystemLine(activity: Activity): SystemLine | null {
  if (!KEPT_ACTIVITY_TYPES.has(activity.type)) return null;
  const extra = EXTRA_ACTIVITY_TEXT[activity.type];
  const text = extra ? extra(activity.data) : activityText(activity.type, activity.data);
  const tone = activity.type === 'autopilot_decided' ? decisionTone(activity.data) : ACTIVITY_TONE[activity.type];
  return { text, tone: tone ?? 'muted' };
}

// A run's own "Run #n complete"/"canceled" summary duplicates its review or
// stage card; everything else Friday writes to Discussion (a PR link, a note
// about a failed PR step, the reverify result) is new information.
function isRedundantRunLine(body: string): boolean {
  return /^Run #\d+/.test(body) && (/complete/i.test(body) || /canceled/i.test(body));
}

/** The system line for a Friday run-log comment, or null when a card already says it. */
export function commentSystemLine(comment: Comment): SystemLine | null {
  if (comment.kind !== 'friday') return null;
  const body = comment.body ?? '';
  if (isRedundantRunLine(body)) return null;
  const tone: ThreadTone = /the pr was merged/i.test(body) ? 'ok' : 'muted';
  return { text: body, tone };
}
