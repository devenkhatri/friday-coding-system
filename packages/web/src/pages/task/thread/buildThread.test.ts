import { describe, expect, it } from 'vitest';
import { parsePlanOverview } from '../planOverview';
import { buildProgress, buildThread } from './buildThread';
import {
  done,
  inReview,
  investigationWithFollowUp,
  notStarted,
  quickChangeQueuedAndApplied,
  severalRuns,
  twoRepos,
  waitingOnAgentQuestion,
  waitingOnFailure,
  waitingOnPlanGate,
  workingLive,
  workingLiveEvents,
} from './fixtures';
import { at, makeActivity, makeRun, makeStage, makeTask } from './fixtureRows';
import { emptyDetail } from './fixtures/shared';
import type { FollowupItem, RunItem, StageItem, ThreadItem } from './types';

// Narrows a ThreadItem to one member of the union, failing the test with a
// useful message instead of a TypeScript error when the kind is wrong.
function expectKind<K extends ThreadItem['kind']>(item: ThreadItem, kind: K): Extract<ThreadItem, { kind: K }> {
  expect(item.kind).toBe(kind);
  return item as Extract<ThreadItem, { kind: K }>;
}

function kinds(items: ThreadItem[]): string[] {
  return items.map(i => i.kind);
}

describe('buildThread: order of kinds per state', () => {
  it('not started: just the ask', () => {
    expect(kinds(buildThread(notStarted()))).toEqual(['ask']);
  });

  it('working with a reachable agent: run, its stages in order, then the message', () => {
    const result = buildThread(workingLive(), workingLiveEvents());
    expect(kinds(result)).toEqual(['ask', 'run', 'stage', 'stage', 'message']);
  });

  it('waiting on a plan gate: the plan stage carries the gate, no separate question card', () => {
    expect(kinds(buildThread(waitingOnPlanGate()))).toEqual(['ask', 'run', 'stage']);
  });

  it('waiting on a stage failure: both stages, the failed one carries the question', () => {
    expect(kinds(buildThread(waitingOnFailure()))).toEqual(['ask', 'run', 'stage', 'stage']);
  });

  it("waiting on the agent's own question: both stages, the working one carries it", () => {
    expect(kinds(buildThread(waitingOnAgentQuestion()))).toEqual(['ask', 'run', 'stage', 'stage']);
  });

  it('in review: every stage, then the review card', () => {
    expect(kinds(buildThread(inReview()))).toEqual(['ask', 'run', 'stage', 'stage', 'stage', 'review']);
  });

  it('several runs: a run/stage pair per attempt, a system line per failure, review only on the last', () => {
    expect(kinds(buildThread(severalRuns()))).toEqual([
      'ask',
      'run',
      'stage',
      'system',
      'run',
      'stage',
      'system',
      'run',
      'stage',
      'review',
    ]);
  });

  it('two repos: one run/stage pair per repository, in start order', () => {
    expect(kinds(buildThread(twoRepos()))).toEqual(['ask', 'run', 'stage', 'run', 'stage']);
  });

  it("a quick change queued and applied: the finished run, then both follow-ups, none of the follow-up run's own cards", () => {
    expect(kinds(buildThread(quickChangeQueuedAndApplied()))).toEqual([
      'ask',
      'run',
      'stage',
      'review',
      'followup',
      'followup',
    ]);
  });
});

describe('buildThread: pending stages', () => {
  it('are never emitted, even on the live run', () => {
    const items = buildThread(workingLive(), workingLiveEvents());
    const stageIds = items.filter((i): i is StageItem => i.kind === 'stage').map(i => i.stage.id);
    expect(stageIds).toEqual(['plan', 'implement']);
    expect(stageIds).not.toContain('test');
  });
});

describe('buildThread: follow-up runs', () => {
  it('collapse into a followup item and never get their own run/stage/review cards', () => {
    const detail = quickChangeQueuedAndApplied();
    const followupRun = detail.runs.find(r => detail.followups.some(f => f.run_id === r.id))!;
    const items = buildThread(detail);

    for (const item of items) {
      if (item.kind === 'run' || item.kind === 'stage' || item.kind === 'review') {
        expect(item.run.id).not.toBe(followupRun.id);
      }
    }

    const followups = items.filter((i): i is FollowupItem => i.kind === 'followup');
    expect(followups).toHaveLength(2);
    const applied = followups.find(f => f.followup.status === 'applied')!;
    expect(applied.run?.id).toBe(followupRun.id);
    expect(applied.update?.body).toBe(applied.followup.instruction);
    expect(applied.sets).toHaveLength(1);
    expect(applied.sets[0].run_id).toBe(followupRun.id);

    const pending = followups.find(f => f.followup.status === 'pending')!;
    expect(pending.run).toBeNull();
    expect(pending.update).toBeNull();
    expect(pending.sets).toHaveLength(0);
  });
});

describe('buildThread: questions, messages and evidence attach to the right stage', () => {
  it('a plan gate question lands on the plan stage, marked isPlan, with the overview parseable', () => {
    const items = buildThread(waitingOnPlanGate());
    const plan = expectKind(items[2], 'stage');
    expect(plan.stage.id).toBe('plan');
    expect(plan.isPlan).toBe(true);
    expect(plan.questions).toHaveLength(1);
    expect(plan.questions[0].kind).toBe('gate');
    expect(plan.openQuestion).toBe(plan.questions[0]);
    const parsed = parsePlanOverview(plan.questions[0].full_text ?? '');
    expect(parsed).not.toBeNull();
    expect(parsed?.overview.headline).toBe('Add CSV export to the reports page');
  });

  it('a failure question lands on the failed stage, not the plan stage before it', () => {
    const items = buildThread(waitingOnFailure());
    const plan = expectKind(items[2], 'stage');
    const test = expectKind(items[3], 'stage');
    expect(plan.stage.id).toBe('plan');
    expect(plan.questions).toHaveLength(0);
    expect(plan.isPlan).toBe(true); // name match, even with no gate question
    expect(test.stage.id).toBe('test');
    expect(test.questions).toHaveLength(1);
    expect(test.questions[0].kind).toBe('failure');
    expect(test.isPlan).toBe(false);
  });

  it('an agent question lands on the working stage', () => {
    const items = buildThread(waitingOnAgentQuestion());
    const implement = expectKind(items[3], 'stage');
    expect(implement.stage.id).toBe('implement');
    expect(implement.openQuestion?.kind).toBe('agent');
  });

  it('a message lands on its stage and also gets its own item', () => {
    const items = buildThread(workingLive(), workingLiveEvents());
    const implement = items.filter((i): i is StageItem => i.kind === 'stage').find(s => s.stage.id === 'implement')!;
    expect(implement.messages).toHaveLength(1);
    const message = expectKind(items[items.length - 1], 'message');
    expect(message.message.id).toBe(implement.messages[0].id);
  });

  it('evidence and its set land on the stage that recorded them, and again on the review', () => {
    const items = buildThread(inReview());
    const verify = items.filter((i): i is StageItem => i.kind === 'stage').find(s => s.stage.id === 'verify')!;
    expect(verify.evidence).toHaveLength(2);
    expect(verify.sets).toHaveLength(1);
    const review = expectKind(items[items.length - 1], 'review');
    expect(review.evidence).toHaveLength(2);
    expect(review.sets).toHaveLength(1);
    expect(review.prUrl).toBe('https://github.com/acme/reports/pull/42');
    expect(review.approved).toBe(false); // task.status is 'review', not 'done'
  });

  it('the review carries the follow-up the last finished stage proposed', () => {
    const items = buildThread(investigationWithFollowUp());
    const review = expectKind(items[items.length - 1], 'review');
    expect(review.proposed).toEqual({
      title: 'Batch the board refetch into one query',
      description: 'Today every card refetches on its own. Fold them into one query keyed by the project.',
    });
  });

  it('a run whose stages proposed nothing carries no follow-up', () => {
    const items = buildThread(inReview());
    expect(expectKind(items[items.length - 1], 'review').proposed).toBeNull();
  });

  it('the last stage to propose one wins: an earlier stage does not speak over the report', () => {
    const base = investigationWithFollowUp();
    const run = {
      ...base.runs[0],
      stages: [
        { ...base.runs[0].stages[0], proposed_task: { title: 'Something the first pass guessed at', description: '' } },
        base.runs[0].stages[1],
      ],
    };
    const items = buildThread({ ...base, runs: [run] });
    expect(expectKind(items[items.length - 1], 'review').proposed?.title).toBe(
      'Batch the board refetch into one query',
    );
  });

  it('a stage that never finished does not get to propose anything', () => {
    const base = investigationWithFollowUp();
    const run = {
      ...base.runs[0],
      stages: [base.runs[0].stages[0], { ...base.runs[0].stages[1], status: 'failed' }],
    };
    const items = buildThread({ ...base, runs: [run] });
    expect(expectKind(items[items.length - 1], 'review').proposed).toBeNull();
  });
});

describe('buildThread: live face and reply', () => {
  it('the live stage reads its face off the tail of the events, ignoring earlier stages', () => {
    const items = buildThread(workingLive(), workingLiveEvents());
    const stages = items.filter((i): i is StageItem => i.kind === 'stage');
    const plan = stages.find(s => s.stage.id === 'plan')!;
    const implement = stages.find(s => s.stage.id === 'implement')!;

    expect(plan.live).toBe(false);
    expect(plan.face).toEqual({ text: null, activity: null });

    expect(implement.live).toBe(true);
    expect(implement.face.text).toBe('Running the tests now.');
    expect(implement.face.activity).toBe('Write src/pages/Report.test.tsx');
  });

  it("a message's reply is the first implementer text after it was delivered, on the active run only", () => {
    const items = buildThread(workingLive(), workingLiveEvents());
    const message = expectKind(items[items.length - 1], 'message');
    expect(message.reply).toBe('Sure, adding a blue Export CSV button next to Print.');
  });

  it('a message on a run that is not the active one never gets a reply', () => {
    const detail = workingLive({ activeRun: null });
    const items = buildThread(detail, workingLiveEvents());
    const message = expectKind(items[items.length - 1], 'message');
    expect(message.reply).toBeNull();
  });
});

describe('buildThread: the system-line filter', () => {
  const items = buildThread(done());
  const systemItems = items.filter((i): i is ThreadItem & { kind: 'system' } => i.kind === 'system');

  it('keeps exactly the activity types nothing else on the page says', () => {
    const kept = systemItems
      .filter(s => s.activity)
      .map(s => s.activity!.type)
      .sort();
    expect(kept).toEqual(
      [
        'approved',
        'escalated',
        'plan_auto_approved',
        'reopened',
        'run_canceled',
        'run_failed',
        'pr_check_failed',
        'spec_folded',
        'stage_rerun',
        'status_changed',
        'unapproved',
      ].sort(),
    );
  });

  it('drops every activity type a card already carries', () => {
    const skipped = [
      'created',
      'run_started',
      'run_done',
      'question_asked',
      'question_answered',
      'pr_created',
      'followup_requested',
      'commented',
      'plan_questions_answered',
      'plan_edited',
      'comment_deleted',
    ];
    const keptTypes = new Set(systemItems.map(s => s.activity?.type));
    for (const type of skipped) expect(keptTypes.has(type)).toBe(false);
  });

  it('drops Friday\'s own "Run #n complete" line but keeps everything else it writes', () => {
    const fridayLines = systemItems.filter(s => s.comment).map(s => s.comment!.body);
    expect(fridayLines.some(b => b.startsWith('Run #1 complete'))).toBe(false);
    expect(fridayLines.some(b => b.includes('PR created as friday-bot'))).toBe(true);
    const merged = systemItems.find(s => s.comment?.body.includes('The PR was merged'));
    expect(merged?.tone).toBe('ok');
  });

  it('renders team comments as notes, addressed-to-Friday ones flagged, and the agent reply as its own kind', () => {
    const notes = items.filter(i => i.kind === 'note');
    const replies = items.filter(i => i.kind === 'reply');
    expect(notes).toHaveLength(2);
    expect(notes.map(n => (n.kind === 'note' ? n.toFriday : undefined))).toEqual([false, true]);
    expect(replies).toHaveLength(1);
  });

  // Task #122: a system line stands alone with no actor in front of it, so an
  // Autopilot decision has to read as a whole clause naming Friday - not the
  // actor-relative fragment the Activity tab prints after "Friday".
  it('words an Autopilot decision, and the switch, as a full clause naming Friday', () => {
    const detail = emptyDetail({
      activity: [
        makeActivity({
          id: 1,
          user_id: 2,
          user_name: 'Ana',
          type: 'autopilot_changed',
          data: { on: true },
          created_at: at(1),
        }),
        makeActivity({
          id: 2,
          type: 'autopilot_decided',
          data: { kind: 'gate', verdict: 'approve', stage: 'Plan', reasoning: 'It matches the ticket.' },
          created_at: at(2),
        }),
        makeActivity({
          id: 3,
          type: 'autopilot_decided',
          data: { kind: 'question', verdict: 'park', stage: 'Implement', reasoning: 'The ticket leaves it open.' },
          created_at: at(3),
        }),
        makeActivity({
          id: 4,
          type: 'autopilot_decided',
          data: { kind: 'check', verdict: 'guide', stage: 'Verify', reasoning: 'The judge is right.' },
          created_at: at(4),
        }),
        makeActivity({
          id: 6,
          type: 'autopilot_decided',
          data: { kind: 'merge', verdict: 'park', reasoning: 'The diff touches billing.' },
          created_at: at(6),
        }),
        makeActivity({
          id: 5,
          user_id: 2,
          user_name: 'Ana',
          type: 'autopilot_changed',
          data: { on: false },
          created_at: at(5),
        }),
      ],
    });
    const lines = buildThread(detail)
      .filter((i): i is ThreadItem & { kind: 'system' } => i.kind === 'system')
      .map(s => [s.text, s.tone]);
    expect(lines).toEqual([
      ['Autopilot was switched on', 'muted'],
      ['Friday approved the "Plan" step on Autopilot: It matches the ticket.', 'ok'],
      [
        'Friday could not decide the question on the "Implement" step safely on Autopilot and left it for a person: The ticket leaves it open.',
        'warn',
      ],
      [
        'Friday gave guidance on the check that failed on the "Verify" step, on Autopilot: The judge is right.',
        'muted',
      ],
      ['Autopilot was switched off', 'muted'],
      ['Friday left the task in Review for a person (auto-merge): The diff touches billing.', 'warn'],
    ]);
  });
});

describe('buildProgress', () => {
  it('shows one row for a single-repo task, including its pending stage', () => {
    const rows = buildProgress(workingLive());
    expect(rows).toHaveLength(1);
    expect(rows[0].steps.map(s => s.id)).toEqual(['plan', 'implement', 'test']);
    expect(rows[0].steps.find(s => s.id === 'implement')?.current).toBe(true);
  });

  it('is empty for a task that never started', () => {
    expect(buildProgress(notStarted())).toEqual([]);
  });

  it('groups the two-repo case into one row per run started in the same minute', () => {
    const rows = buildProgress(twoRepos());
    expect(rows).toHaveLength(2);
    expect(rows.map(r => r.run.repo_id).sort()).toEqual([1, 2]);
    for (const row of rows) expect(row.steps.map(s => s.id)).toEqual(['implement']);
  });

  // A task can be finished and still carry a later attempt that died at step
  // one - a rerun someone abandoned, a follow-up run that never got going. The
  // strip has to say where the work got to, not where the last attempt stopped.
  it('shows the run that finished the work on a settled task, not a later failed attempt', () => {
    const finished = done();
    const abandoned = makeRun({
      id: 200,
      run_number: 2,
      status: 'failed',
      started_at: at(2000),
      finished_at: at(2100),
      stages: [
        makeStage({ id: 'plan', title: 'Plan', status: 'failed', started_at: at(2000), finished_at: at(2100) }),
        makeStage({ id: 'implement', title: 'Implement', status: 'pending' }),
      ],
    });
    const rows = buildProgress(done({ runs: [...finished.runs, abandoned] }));

    expect(rows).toHaveLength(1);
    expect(rows[0].run.id).toBe(100);
    expect(rows[0].steps.every(s => s.status === 'done')).toBe(true);
  });

  it('still shows the latest attempt while the task is not settled', () => {
    const rows = buildProgress(
      notStarted({
        task: makeTask({ status: 'ready' }),
        runs: [
          makeRun({ id: 100, status: 'done', started_at: at(0), finished_at: at(900) }),
          makeRun({ id: 200, run_number: 2, status: 'failed', started_at: at(2000) }),
        ],
      }),
    );

    expect(rows.map(r => r.run.id)).toEqual([200]);
  });
});

// A couple of kind-specific field checks that the order tests above do not
// otherwise exercise: the run line's own index/total, and that the ask carries
// its attachments and addenda.
describe('buildThread: field-level details', () => {
  it('the ask carries the task, its input files and its non-follow-up addenda', () => {
    const items = buildThread(notStarted());
    const ask = expectKind(items[0], 'ask');
    expect(ask.task.title).toBe('Add CSV export to the reports page');
    expect(ask.inputFiles).toEqual([]);
    expect(ask.addenda).toEqual([]);
  });

  it('a single-run task still gets a run line, numbered 1 of 1', () => {
    const run = expectKind(buildThread(inReview())[1], 'run');
    expect(run.index).toBe(1);
    expect(run.total).toBe(1);
  });

  it('several runs number in start order and total the non-follow-up count', () => {
    const runs = buildThread(severalRuns()).filter((i): i is RunItem => i.kind === 'run');
    expect(runs.map(r => r.index)).toEqual([1, 2, 3]);
    expect(runs.every(r => r.total === 3)).toBe(true);
  });
});
