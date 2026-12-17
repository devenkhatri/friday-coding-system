// One task_activity row turned into the verb phrase that follows the actor's name.
//
// Kept in its own plain module (like status.ts next door, and for the same reason)
// so it exports no component and can be shared: the task page's Details sheet
// (its activity log) and the dashboard's activity feed render the same rows and
// must read alike.

import { STATUS_LABELS } from '../../status';

// Activity.data (packages/shared/src/api.ts) is a loose Record<string, unknown> because
// the server records different fields per activity type (see services/tasks.ts). This
// names the fields the lines below actually read, one flat interface with everything
// optional - like RunEvent in events.ts - since any one activity only sets its own subset.
export interface ActivityData {
  from?: string; // status_changed
  to?: string; // status_changed
  auto?: boolean; // run_started
  workflow?: string; // run_started
  pr_url?: string; // run_done
  error?: string; // run_failed
  question?: string; // question_asked
  answer?: string; // question_answered
  stage?: string; // plan_edited
  url?: string; // pr_created, pr_check_failed
  author?: string; // comment_deleted
  update_count?: number; // spec_folded
  version?: number; // spec_folded
  reason?: string; // effort_level_changed
  source?: string; // effort_level_changed - 'plan' when an approved plan wrote it
  on?: boolean; // autopilot_changed
  pull_requests?: number; // feature_shipped
  without_pull_request?: number; // feature_shipped
  base?: string; // feature_shipped
  kind?: string; // autopilot_decided, autopilot_reopened - gate | question | check | merge
  verdict?: string; // autopilot_decided - approve | reject | answer | guide | park | merge
  reasoning?: string; // autopilot_decided
  proposal?: string; // autopilot_decided, kind proposal - the proposed task's title
  title?: string; // proposal_accepted | proposal_rejected | proposal_merged
  via?: string; // commented - 'assistant' when the assistant wrote it for them
  from_task?: number; // escalated - the task the repeated failure came from
  instruction?: string; // followup_requested
  count?: number; // plan_questions_answered
  mode?: string; // run_message_sent - 'interrupt' | 'now'
  body?: string; // run_message_sent
}

// docs/autopilot-plan.md, Chunk E: what the counter agent did with a task a stage
// proposed - the proposal's title rides in `proposal`.
function proposalDecided(d: ActivityData): string {
  const what = d.proposal ? `"${d.proposal}"` : 'a proposed task';
  const head: Record<string, string> = {
    approve: `on Autopilot, accepted the proposed task ${what}`,
    reject: `on Autopilot, rejected the proposed task ${what}`,
    merge: `on Autopilot, folded the proposed task ${what} into a task that already covers it`,
    park: `on Autopilot, could not decide the proposed task ${what} safely and left it for a person`,
  };
  const text = head[d.verdict ?? ''] ?? `on Autopilot, decided the proposed task ${what}`;
  return d.reasoning ? `${text}: ${d.reasoning}` : text;
}

// Task #122: what the counter agent did with a checkpoint, in the person's
// words rather than the runner's. The stage rides in `stage`, the reasoning
// follows after a colon - it is the whole of why, and the timeline is where a
// person reads it.
// A shipped feature, worded from what happened: N pull requests merged and M
// tasks approved without one. Rows written before the split carry only the
// merged count.
function featureShipped(d: ActivityData): string {
  const merged = Number(d.pull_requests ?? 0);
  const without = Number(d.without_pull_request ?? 0);
  const mergedText = `${merged} pull request${merged === 1 ? '' : 's'} merged into ${d.base ?? 'the base branch'}`;
  if (without <= 0) return `the feature shipped: ${mergedText}`;
  if (merged <= 0)
    return `the feature shipped: ${without} task${without === 1 ? '' : 's'} approved without a pull request`;
  return `the feature shipped: ${mergedText}, ${without} approved without a pull request`;
}

function autopilotDecided(d: ActivityData): string {
  // Auto-merge's own decision (services/autoMerge.ts): independent of Autopilot,
  // so it never says "on Autopilot".
  if (d.kind === 'merge') {
    const head =
      d.verdict === 'merge'
        ? 'on auto-merge, decided to merge the pull request'
        : 'on auto-merge, left the task in Review for a person';
    return d.reasoning ? `${head}: ${d.reasoning}` : head;
  }
  const step = d.stage ? `the "${d.stage}" step` : 'the step';
  if (d.kind === 'proposal') return proposalDecided(d);
  const what: Record<string, string> = {
    approve: `on Autopilot, approved ${step}`,
    reject: `on Autopilot, sent ${step} back with changes`,
    answer: `on Autopilot, answered the agent's question on ${step}${d.answer ? `: "${d.answer}"` : ''}`,
    guide: `on Autopilot, gave guidance on the check that failed on ${step}`,
    park: `on Autopilot, could not decide ${d.kind === 'question' ? 'the question on ' : ''}${step} safely and left it for a person`,
  };
  const head = what[d.verdict ?? ''] ?? `on Autopilot, decided ${step}`;
  return d.reasoning ? `${head}: ${d.reasoning}` : head;
}

const ACTIVITY_TEXT: Record<string, (d: ActivityData) => string> = {
  created: () => 'created this task',
  status_changed: d =>
    `moved the task from ${STATUS_LABELS[d.from ?? ''] ?? d.from} to ${STATUS_LABELS[d.to ?? ''] ?? d.to}`,
  run_started: d =>
    `${d.auto ? 'pulled this task from the Ready queue and ' : ''}started a run with the "${d.workflow}" workflow`,
  run_done: d => (d.pr_url ? `run finished and opened a PR` : 'run finished'),
  run_failed: d => `run failed: ${d.error ?? ''}`,
  run_canceled: () => 'run was canceled',
  question_asked: d => `Friday asked: ${d.question ?? ''}`,
  question_answered: d => `answered: ${d.answer ?? ''}`,
  plan_edited: d => `edited the "${d.stage ?? 'plan'}" plan while it waited for review`,
  // The stage controls (services/runner/stageControl.ts, docs/task-chat-plan.md).
  // Both rows carry the stage's id in `stage`; with no entry here the tab
  // printed the row's raw type instead of a sentence.
  stage_stopped: d => `stopped the ${d.stage ?? ''} stage`,
  stage_skipped: d => `skipped the ${d.stage ?? ''} stage`,
  // Six types the record has always held and this dictionary never worded, so
  // the tab printed their raw row type at a person ("Jwal followup_requested").
  // The thread words three of them too (thread/systemLine.ts) but in its own
  // voice: a system line has no actor in front of it, these follow one.
  commented: d => (d.via === 'assistant' ? 'left a note through the assistant' : 'left a note'),
  escalated: d => `opened this task for a failure that kept coming back${d.from_task ? ` (from #${d.from_task})` : ''}`,
  followup_requested: d => (d.instruction ? `asked for a change: ${d.instruction}` : 'asked for a change'),
  plan_questions_answered: d =>
    `answered ${d.count ?? 0} question${d.count === 1 ? '' : 's'} on the "${d.stage ?? 'plan'}" plan`,
  run_message_sent: d =>
    `${d.mode === 'interrupt' ? 'interrupted the running stage with a message' : 'sent the running stage a message'}${d.body ? `: ${d.body}` : ''}`,
  stage_rerun: d => `reran the run from the "${d.stage ?? ''}" step`,
  pr_created: d => `PR created: ${d.url ?? ''}`,
  pr_check_failed: d => `could not read the state of ${d.url ?? 'the PR'}, so a merge will not be noticed`,
  approved: () => 'approved the result and marked the task done',
  reopened: () => 'reopened the task',
  unapproved: () => 'took back the approval and moved it back to In Review',
  comment_deleted: d => (d.author ? `deleted a comment by ${d.author}` : 'deleted their own comment'),
  // Written both by a person changing the chip on the rail and by an approved
  // plan whose overview named a different level (services/runner/planEffort.ts),
  // which is why the plan says so in the line itself.
  effort_level_changed: d =>
    `${d.source === 'plan' ? 'the plan changed' : 'changed'} the effort level from ${d.from} to ${d.to}${d.reason ? `: ${d.reason}` : ''}`,
  spec_folded: d => `folded ${d.update_count} update${d.update_count === 1 ? '' : 's'} into the spec as v${d.version}`,
  autopilot_changed: d => (d.on ? 'switched Autopilot on' : 'switched Autopilot off'),
  autopilot_decided: autopilotDecided,
  // Written by services/autopilotBreaker.ts, autopilotReopen.ts and featureShipped.ts;
  // with no entry here the tab printed the raw row type at a person.
  autopilot_paused: d => `Autopilot paused itself${d.reason ? `: ${d.reason}` : ''}`,
  autopilot_reopened: d => `took back Autopilot's decision on ${d.stage ? `the "${d.stage}" step` : 'a step'}`,
  feature_shipped: featureShipped,
  proposal_accepted: d => `accepted the proposed task "${d.title ?? ''}"`,
  proposal_rejected: d => `rejected the proposed task "${d.title ?? ''}"`,
  proposal_merged: d => `folded the proposed task "${d.title ?? ''}" into a task that already covers it`,
};

/** The verb phrase for an activity row, falling back to the raw type for one nothing describes yet. */
export function activityText(type: string, data: unknown): string {
  const format = ACTIVITY_TEXT[type];
  return format ? format(data as ActivityData) : type;
}
