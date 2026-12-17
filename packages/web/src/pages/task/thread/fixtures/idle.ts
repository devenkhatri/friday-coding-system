// Idle state fixtures: not started, and completed tasks.

import type { Activity, Comment, TaskDetail } from '../../../../api';
import { at, makeActivity, makeComment, makeRun, makeStage, makeTask } from '../fixtureRows';
import { emptyDetail } from './shared';

/** Backlog, never started: just the ask, nothing else. */
export function notStarted(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return emptyDetail({ task: makeTask({ status: 'backlog' }), ...overrides });
}

/**
 * Merged and approved, with a wide spread of activity types and Friday comments
 * so the system-line filter (keep vs. skip) has real variety to be tested
 * against - see systemLine.ts's KEPT_ACTIVITY_TYPES and isRedundantRunLine.
 */
export function done(overrides: Partial<TaskDetail> = {}): TaskDetail {
  const run = makeRun({
    status: 'done',
    stage_index: 2,
    finished_at: at(900),
    pr_url: 'https://github.com/acme/reports/pull/42',
    stages: [
      makeStage({
        id: 'plan',
        title: 'Plan',
        status: 'done',
        summary: 'Add a CSV export next to Print.',
        started_at: at(0),
        finished_at: at(60),
      }),
      makeStage({
        id: 'implement',
        title: 'Implement',
        status: 'done',
        summary: 'Added the button and the CSV formatter.',
        started_at: at(60),
        finished_at: at(600),
      }),
      makeStage({
        id: 'verify',
        title: 'Verify in browser',
        status: 'done',
        summary: 'Recorded exporting a report end to end.',
        started_at: at(600),
        finished_at: at(900),
      }),
    ],
  });
  let id = 1;
  const activity: Activity[] = [
    makeActivity({ id: id++, type: 'created', created_at: at(-10), user_id: 2, user_name: 'Ana' }),
    // Skipped: a card already says each of these.
    makeActivity({ id: id++, type: 'run_started', created_at: at(0), data: { workflow: 'Feature' } }),
    makeActivity({
      id: id++,
      type: 'question_asked',
      created_at: at(60),
      data: { question: 'Review the plan', kind: 'gate' },
    }),
    makeActivity({
      id: id++,
      type: 'question_answered',
      created_at: at(65),
      user_id: 2,
      user_name: 'Ana',
      data: { answer: 'Approve and continue' },
    }),
    makeActivity({
      id: id++,
      type: 'plan_edited',
      created_at: at(63),
      user_id: 2,
      user_name: 'Ana',
      data: { stage: 'plan' },
    }),
    makeActivity({ id: id++, type: 'pr_created', created_at: at(900), data: { url: run.pr_url } }),
    makeActivity({ id: id++, type: 'run_done', created_at: at(900), data: { pr_url: run.pr_url } }),
    makeActivity({
      id: id++,
      type: 'followup_requested',
      created_at: at(920),
      user_id: 2,
      user_name: 'Ana',
      data: { instruction: 'Make it blue' },
    }),
    makeActivity({ id: id++, type: 'commented', created_at: at(930), user_id: 2, user_name: 'Ana' }),
    makeActivity({
      id: id++,
      type: 'plan_questions_answered',
      created_at: at(64),
      user_id: 2,
      user_name: 'Ana',
      data: { stage: 'plan', count: 1 },
    }),
    // Kept: nothing else on the page says these.
    makeActivity({ id: id++, type: 'plan_auto_approved', created_at: at(61), data: { stage: 'plan', questions: 1 } }),
    makeActivity({
      id: id++,
      type: 'stage_rerun',
      created_at: at(700),
      user_id: 2,
      user_name: 'Ana',
      data: { stage: 'implement' },
    }),
    makeActivity({ id: id++, type: 'status_changed', created_at: at(910), data: { from: 'review', to: 'done' } }),
    makeActivity({ id: id++, type: 'approved', created_at: at(1000), user_id: 2, user_name: 'Ana' }),
    makeActivity({ id: id++, type: 'reopened', created_at: at(1010), user_id: 2, user_name: 'Ana' }),
    makeActivity({ id: id++, type: 'unapproved', created_at: at(1015), user_id: 2, user_name: 'Ana' }),
    makeActivity({ id: id++, type: 'run_failed', created_at: at(1020), data: { error: 'timed out' } }),
    makeActivity({ id: id++, type: 'run_canceled', created_at: at(1030), user_id: 2, user_name: 'Ana' }),
    makeActivity({ id: id++, type: 'pr_check_failed', created_at: at(1040), data: { url: run.pr_url } }),
    makeActivity({ id: id++, type: 'escalated', created_at: at(1050), data: { from_task: 7 } }),
    makeActivity({
      id: id++,
      type: 'comment_deleted',
      created_at: at(1060),
      user_id: 2,
      user_name: 'Ana',
      data: { author: 'Grace' },
    }),
    makeActivity({
      id: id++,
      type: 'spec_folded',
      created_at: at(1070),
      user_id: 2,
      user_name: 'Ana',
      data: { update_count: 1, version: 2 },
    }),
  ];
  const comments: Comment[] = [
    makeComment({
      id: 1,
      kind: 'friday',
      user_id: null,
      user_name: null,
      created_at: at(900),
      body: 'Run #1 complete (workflow "Feature").\n\nPlan: Add a CSV export.\n\nPR: https://github.com/acme/reports/pull/42',
    }),
    makeComment({
      id: 2,
      kind: 'friday',
      user_id: null,
      user_name: null,
      created_at: at(905),
      body: 'PR created as friday-bot: https://github.com/acme/reports/pull/42',
    }),
    makeComment({
      id: 3,
      kind: 'friday',
      user_id: null,
      user_name: null,
      created_at: at(1100),
      body: 'The PR was merged on GitHub, so Friday marked this task done. https://github.com/acme/reports/pull/42',
    }),
    makeComment({
      id: 4,
      kind: 'user',
      user_id: 2,
      user_name: 'Ana',
      created_at: at(950),
      body: 'Nice, this was quick.',
    }),
    makeComment({
      id: 5,
      kind: 'user',
      user_id: 3,
      user_name: 'Grace',
      created_at: at(955),
      body: '@friday does this handle a report with zero rows?',
    }),
    makeComment({
      id: 6,
      kind: 'assistant',
      user_id: null,
      user_name: null,
      created_at: at(956),
      body: 'Yes - the formatter still writes the header row and an otherwise empty file.',
    }),
  ];
  return emptyDetail({
    task: makeTask({ status: 'done' }),
    runs: [run],
    activeRun: null,
    activity,
    comments,
    ...overrides,
  });
}
