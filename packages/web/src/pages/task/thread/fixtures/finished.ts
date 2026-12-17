// Finished state fixtures: in review, done, and multi-run scenarios.

import type { TaskDetail } from '../../../../api';
import {
  at,
  makeActivity,
  makeAttachment,
  makeEvidenceSet,
  makeFollowup,
  makeRun,
  makeStage,
  makeTask,
  makeUpdate,
} from '../fixtureRows';
import { emptyDetail } from './shared';

/** A finished run, PR open, evidence attached: "ready for your review". */
export function inReview(overrides: Partial<TaskDetail> = {}): TaskDetail {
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
  const evidence = [
    makeAttachment({
      id: 20,
      kind: 'evidence',
      run_id: run.id,
      stage_id: 'verify',
      set_id: 1,
      filename: 'export-flow-1.png',
    }),
    makeAttachment({
      id: 21,
      kind: 'evidence',
      run_id: run.id,
      stage_id: 'verify',
      set_id: 1,
      filename: 'export-flow-2.png',
    }),
  ];
  const set = makeEvidenceSet({ id: 1, run_id: run.id, stage_id: 'verify' });
  return emptyDetail({
    task: makeTask({ status: 'review' }),
    runs: [run],
    activeRun: null,
    attachments: evidence,
    evidence_sets: [set],
    ...overrides,
  });
}

/**
 * A finished Investigate run: no PR, no evidence, and a Report stage whose
 * result recommended a specific follow-up ticket (task #140).
 */
export function investigationWithFollowUp(overrides: Partial<TaskDetail> = {}): TaskDetail {
  const run = makeRun({
    status: 'done',
    workflow_name: 'Investigate',
    stage_index: 1,
    finished_at: at(600),
    pr_url: null,
    stages: [
      makeStage({
        id: 'investigate',
        title: 'Investigate',
        status: 'done',
        summary: 'The board refetches every card on every event.',
        started_at: at(0),
        finished_at: at(420),
      }),
      makeStage({
        id: 'report',
        title: 'Report',
        status: 'done',
        summary: 'Wrote up the answer and what to do about it.',
        started_at: at(420),
        finished_at: at(600),
        proposed_task: {
          title: 'Batch the board refetch into one query',
          description: 'Today every card refetches on its own. Fold them into one query keyed by the project.',
        },
      }),
    ],
  });
  return emptyDetail({
    task: makeTask({ status: 'review', title: 'Why is the board slow to open?' }),
    runs: [run],
    activeRun: null,
    ...overrides,
  });
}

/** Three runs: two failed attempts, then a run that made it to review. */
export function severalRuns(overrides: Partial<TaskDetail> = {}): TaskDetail {
  const run1 = makeRun({
    id: 100,
    run_number: 1,
    status: 'failed',
    started_at: at(0),
    finished_at: at(300),
    stages: [
      makeStage({
        id: 'implement',
        title: 'Implement',
        status: 'failed',
        summary: 'Ran out of retries.',
        started_at: at(0),
        finished_at: at(300),
      }),
    ],
  });
  const run2 = makeRun({
    id: 101,
    run_number: 2,
    status: 'failed',
    started_at: at(400),
    finished_at: at(700),
    stages: [
      makeStage({
        id: 'implement',
        title: 'Implement',
        status: 'failed',
        summary: 'Same failure, different attempt.',
        started_at: at(400),
        finished_at: at(700),
      }),
    ],
  });
  const run3 = makeRun({
    id: 102,
    run_number: 3,
    status: 'done',
    started_at: at(800),
    finished_at: at(1400),
    pr_url: 'https://github.com/acme/reports/pull/50',
    stages: [
      makeStage({
        id: 'implement',
        title: 'Implement',
        status: 'done',
        summary: 'Fixed the underlying bug and added the export.',
        started_at: at(800),
        finished_at: at(1400),
      }),
    ],
  });
  return emptyDetail({
    task: makeTask({ status: 'review' }),
    runs: [run1, run2, run3],
    activeRun: null,
    activity: [
      makeActivity({ id: 1, type: 'created', created_at: at(-10) }),
      makeActivity({ id: 2, type: 'run_failed', created_at: at(300), data: { error: 'Ran out of retries.' } }),
      makeActivity({
        id: 3,
        type: 'run_failed',
        created_at: at(700),
        data: { error: 'Same failure, different attempt.' },
      }),
    ],
    ...overrides,
  });
}

/** A task on two repos: both runs started in the same minute, one row each. */
export function twoRepos(overrides: Partial<TaskDetail> = {}): TaskDetail {
  const run1 = makeRun({
    id: 100,
    run_number: 1,
    repo_id: 1,
    status: 'running',
    started_at: at(0),
    stages: [makeStage({ id: 'implement', title: 'Implement', status: 'running', started_at: at(0) })],
  });
  const run2 = makeRun({
    id: 101,
    run_number: 1,
    repo_id: 2,
    status: 'running',
    started_at: at(30),
    stages: [makeStage({ id: 'implement', title: 'Implement', status: 'running', started_at: at(30) })],
  });
  return emptyDetail({
    task: makeTask({ status: 'running', repo_ids: [1, 2] }),
    runs: [run1, run2],
    activeRun: run2,
    ...overrides,
  });
}

/** A follow-up already applied on the finished branch, and one still queued. */
export function quickChangeQueuedAndApplied(overrides: Partial<TaskDetail> = {}): TaskDetail {
  const baseRun = makeRun({
    id: 100,
    run_number: 1,
    status: 'done',
    started_at: at(0),
    finished_at: at(900),
    pr_url: 'https://github.com/acme/reports/pull/42',
    stages: [
      makeStage({
        id: 'implement',
        title: 'Implement',
        status: 'done',
        summary: 'Added the export.',
        started_at: at(0),
        finished_at: at(900),
      }),
    ],
  });
  const followupRun = makeRun({
    id: 101,
    run_number: 2,
    status: 'done',
    started_at: at(1000),
    finished_at: at(1100),
    pr_url: baseRun.pr_url,
    stages: [
      makeStage({
        id: 'revise',
        title: 'Revise',
        status: 'done',
        summary: 'Made the button blue.',
        started_at: at(1000),
        finished_at: at(1100),
      }),
    ],
  });
  const applied = makeFollowup({
    id: 1,
    instruction: 'Make the Export CSV button blue.',
    status: 'applied',
    run_id: followupRun.id,
    created_at: at(950),
    finished_at: at(1100),
  });
  const pending = makeFollowup({
    id: 2,
    instruction: 'Also update the empty-report copy.',
    status: 'pending',
    run_id: null,
    created_at: at(1050),
    finished_at: null,
  });
  const update = makeUpdate({
    id: 1,
    body: applied.instruction,
    source: 'followup',
    run_id: applied.run_id,
    created_at: applied.created_at,
    status: 'open',
  });
  const set = makeEvidenceSet({
    id: 2,
    run_id: followupRun.id,
    stage_id: 'revise',
    created_at: at(1100),
    finished_at: at(1100),
  });
  return emptyDetail({
    task: makeTask({ status: 'review' }),
    runs: [baseRun, followupRun],
    activeRun: null,
    followups: [applied, pending],
    updates: [update],
    evidence_sets: [set],
    ...overrides,
  });
}
