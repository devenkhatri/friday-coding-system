import { describe, expect, it } from 'vitest';
import { render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TaskDetail } from '../../../../api';
import { ActivityTab } from './ActivityTab';
import { activityText } from './activityText';

// Test helpers
function makeDetail(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return {
    task: {
      id: 1,
      project_id: 1,
      parent_id: null,
      title: 'Test task',
      description: 'A test task',
      status: 'ready',
      priority: 'P2',
      assignee_id: null,
      workflow_id: 1,
      repo_ids: [1],
      due_date: null,
      position: 0,
      label_ids: [],
      created_by: 2,
      created_at: '2026-09-06T00:00:00Z',
      updated_at: null,
      task_number: 1,
      spec_version: 1,
    },
    project: {
      id: 1,
      name: 'Test',
    },
    spec: {
      id: 1,
      body: 'Spec',
      created_at: '2026-09-06T00:00:00Z',
    },
    runs: [],
    comments: [],
    questions: [],
    activity: [],
    followups: [],
    updates: [],
    evidence: [],
    subtasks: [],
    ...overrides,
  } as any;
}

function makeActivity(overrides: any = {}) {
  return {
    id: 1,
    task_id: 1,
    user_id: null,
    user_name: null,
    type: 'created',
    data: {},
    created_at: '2026-09-06T00:00:00Z',
    ...overrides,
  };
}

describe('ActivityTab', () => {
  it('renders entries from the activity list', () => {
    const detail = makeDetail({
      activity: [
        makeActivity({
          id: 1,
          user_id: 2,
          user_name: 'Alice',
          type: 'created',
          created_at: '2026-09-06T00:00:00Z',
        }),
        makeActivity({
          id: 2,
          user_id: null,
          type: 'run_started',
          data: { workflow: 'Feature' },
          created_at: '2026-09-06T00:01:00Z',
        }),
      ],
    });

    const { getByText } = render(
      <ActivityTab
        data={detail}
        project={{} as any}
        patch={async () => {}}
        start={async () => {}}
        starting={false}
        finish={async () => {}}
        onOpenTask={() => {}}
        onNewSubtask={() => {}}
        onFollowUp={() => {}}
        goTo={() => {}}
        anchor={null}
      />,
    );

    expect(getByText('Alice')).toBeInTheDocument();
    expect(getByText(/started a run/)).toBeInTheDocument();
    expect(getByText(/created this task/)).toBeInTheDocument();
  });

  // Task #122: every decision the counter agent made in the person's place
  // reads as Friday's, with the reasoning after the verdict.
  it('renders an Autopilot decision as Friday, with its verdict and reasoning', () => {
    const detail = makeDetail({
      activity: [
        makeActivity({
          id: 1,
          type: 'autopilot_decided',
          data: {
            kind: 'gate',
            verdict: 'approve',
            stage: 'Plan',
            reasoning: 'The plan matches the ticket and names its checks.',
          },
        }),
        makeActivity({
          id: 2,
          type: 'autopilot_decided',
          data: { kind: 'question', verdict: 'park', stage: 'Implement', reasoning: 'The ticket leaves it open.' },
        }),
        makeActivity({ id: 3, user_id: 2, user_name: 'Alice', type: 'autopilot_changed', data: { on: false } }),
      ],
    });

    const { getByText } = render(
      <ActivityTab
        data={detail}
        project={{} as any}
        patch={async () => {}}
        start={async () => {}}
        starting={false}
        finish={async () => {}}
        onOpenTask={() => {}}
        onNewSubtask={() => {}}
        onFollowUp={() => {}}
        goTo={() => {}}
        anchor={null}
      />,
    );

    expect(
      getByText('on Autopilot, approved the "Plan" step: The plan matches the ticket and names its checks.'),
    ).toBeInTheDocument();
    expect(
      getByText(
        'on Autopilot, could not decide the question on the "Implement" step safely and left it for a person: The ticket leaves it open.',
      ),
    ).toBeInTheDocument();
    expect(getByText('switched Autopilot off')).toBeInTheDocument();
  });

  it('renders an auto-merge decision without saying Autopilot', () => {
    const detail = makeDetail({
      activity: [
        makeActivity({
          id: 1,
          type: 'autopilot_decided',
          data: { kind: 'merge', verdict: 'merge', reasoning: 'The diff matches the ticket.' },
        }),
        makeActivity({
          id: 2,
          type: 'autopilot_decided',
          data: { kind: 'merge', verdict: 'park', reasoning: 'No evidence is attached.' },
        }),
      ],
    });
    const { getByText } = render(
      <ActivityTab
        data={detail}
        project={{} as any}
        patch={async () => {}}
        start={async () => {}}
        starting={false}
        finish={async () => {}}
        onOpenTask={() => {}}
        onNewSubtask={() => {}}
        onFollowUp={() => {}}
        goTo={() => {}}
        anchor={null}
      />,
    );
    expect(
      getByText('on auto-merge, decided to merge the pull request: The diff matches the ticket.'),
    ).toBeInTheDocument();
    expect(
      getByText('on auto-merge, left the task in Review for a person: No evidence is attached.'),
    ).toBeInTheDocument();
  });

  it('shows empty state when no activity', () => {
    const detail = makeDetail({ activity: [] });

    const { getByText } = render(
      <ActivityTab
        data={detail}
        project={{} as any}
        patch={async () => {}}
        start={async () => {}}
        starting={false}
        finish={async () => {}}
        onOpenTask={() => {}}
        onNewSubtask={() => {}}
        onFollowUp={() => {}}
        goTo={() => {}}
        anchor={null}
      />,
    );

    expect(getByText('Nothing yet')).toBeInTheDocument();
  });

  it('Everyone chip shows all entries by default', () => {
    const detail = makeDetail({
      activity: [
        makeActivity({ id: 1, user_id: 2, user_name: 'Alice', type: 'created' }),
        makeActivity({ id: 2, user_id: null, type: 'run_started', data: { workflow: 'Feature' } }),
      ],
    });

    const { getByText } = render(
      <ActivityTab
        data={detail}
        project={{} as any}
        patch={async () => {}}
        start={async () => {}}
        starting={false}
        finish={async () => {}}
        onOpenTask={() => {}}
        onNewSubtask={() => {}}
        onFollowUp={() => {}}
        goTo={() => {}}
        anchor={null}
      />,
    );

    // Both entries should be visible
    expect(getByText('Alice')).toBeInTheDocument();
    expect(getByText(/started a run/)).toBeInTheDocument();
  });

  it('People chip hides Friday entries', async () => {
    const user = userEvent.setup();
    const detail = makeDetail({
      activity: [
        makeActivity({ id: 1, user_id: 2, user_name: 'Alice', type: 'created' }),
        makeActivity({ id: 2, user_id: null, type: 'run_started', data: { workflow: 'Feature' } }),
      ],
    });

    const { getByRole, getByText, queryByText } = render(
      <ActivityTab
        data={detail}
        project={{} as any}
        patch={async () => {}}
        start={async () => {}}
        starting={false}
        finish={async () => {}}
        onOpenTask={() => {}}
        onNewSubtask={() => {}}
        onFollowUp={() => {}}
        goTo={() => {}}
        anchor={null}
      />,
    );

    const peopleChip = getByRole('button', { name: 'People' });
    await user.click(peopleChip);

    // Alice should be visible
    expect(getByText('Alice')).toBeInTheDocument();
    // Friday entry should be hidden
    expect(queryByText(/started a run/)).not.toBeInTheDocument();
  });

  it('Friday chip hides People entries', async () => {
    const user = userEvent.setup();
    const detail = makeDetail({
      activity: [
        makeActivity({ id: 1, user_id: 2, user_name: 'Alice', type: 'created' }),
        makeActivity({ id: 2, user_id: null, type: 'run_started', data: { workflow: 'Feature' } }),
      ],
    });

    const { getByRole, getByText, queryByText } = render(
      <ActivityTab
        data={detail}
        project={{} as any}
        patch={async () => {}}
        start={async () => {}}
        starting={false}
        finish={async () => {}}
        onOpenTask={() => {}}
        onNewSubtask={() => {}}
        onFollowUp={() => {}}
        goTo={() => {}}
        anchor={null}
      />,
    );

    const fridayChip = getByRole('button', { name: 'Friday' });
    await user.click(fridayChip);

    // Alice should be hidden
    expect(queryByText('Alice')).not.toBeInTheDocument();
    // Friday entry should be visible
    expect(getByText(/started a run/)).toBeInTheDocument();
  });

  it('shows no activity when filtered to People but only Friday entries exist', async () => {
    const user = userEvent.setup();
    const detail = makeDetail({
      activity: [makeActivity({ id: 1, user_id: null, type: 'run_started', data: { workflow: 'Feature' } })],
    });

    const { getByRole, getByText, queryByText } = render(
      <ActivityTab
        data={detail}
        project={{} as any}
        patch={async () => {}}
        start={async () => {}}
        starting={false}
        finish={async () => {}}
        onOpenTask={() => {}}
        onNewSubtask={() => {}}
        onFollowUp={() => {}}
        goTo={() => {}}
        anchor={null}
      />,
    );

    const peopleChip = getByRole('button', { name: 'People' });
    await user.click(peopleChip);

    expect(getByText('Nothing yet')).toBeInTheDocument();
    expect(queryByText(/started a run/)).not.toBeInTheDocument();
  });
});

function makeComment(overrides: any = {}) {
  return {
    id: 1,
    task_id: 1,
    kind: 'user',
    user_id: 2,
    user_name: 'Alice',
    avatar_color: '#6e8bff',
    body: 'Looks good to me.',
    created_at: '2026-09-06T00:00:00Z',
    can_delete: false,
    ...overrides,
  };
}

// The tab takes the whole TabProps bag; only `data` matters to any of this. A
// note card carries its own delete control, which reaches for the query client
// the task page always has around it.
function renderTab(detail: TaskDetail) {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ActivityTab
        data={detail}
        project={{} as any}
        patch={async () => {}}
        start={async () => {}}
        starting={false}
        finish={async () => {}}
        onOpenTask={() => {}}
        onNewSubtask={() => {}}
        onFollowUp={() => {}}
        goTo={() => {}}
        anchor={null}
      />
    </QueryClientProvider>,
  );
}

describe('ActivityTab: the discussion lives here', () => {
  // Once a task has run, its Chat tab is the per-stage view, which draws one
  // run's stream and nothing else - so without this the team's notes, the
  // @friday asks and Friday's answers were unreachable from the whole UI.
  it("renders a note, Friday's answer and a run-log line beside the activity rows", () => {
    const detail = makeDetail({
      activity: [makeActivity({ id: 1, user_id: 2, user_name: 'Alice', type: 'created' })],
      comments: [
        makeComment({ id: 1, body: '@friday which repo owns the export?', created_at: '2026-09-06T00:01:00Z' }),
        makeComment({
          id: 2,
          kind: 'assistant',
          user_id: null,
          user_name: null,
          body: 'The web package does.',
          created_at: '2026-09-06T00:02:00Z',
        }),
        makeComment({
          id: 3,
          kind: 'friday',
          user_id: null,
          user_name: null,
          body: 'Run #1 failed: the build broke.',
          created_at: '2026-09-06T00:03:00Z',
        }),
      ],
    });

    const { getByText } = renderTab(detail);

    expect(getByText(/created this task/)).toBeInTheDocument();
    expect(getByText('@friday which repo owns the export?')).toBeInTheDocument();
    expect(getByText('asked Friday')).toBeInTheDocument();
    expect(getByText('The web package does.')).toBeInTheDocument();
    expect(getByText('Run #1 failed: the build broke.')).toBeInTheDocument();
  });

  it('orders the merged list by time, not by kind', () => {
    const detail = makeDetail({
      activity: [
        makeActivity({ id: 1, user_id: 2, user_name: 'Alice', type: 'created', created_at: '2026-09-06T00:00:00Z' }),
        makeActivity({
          id: 2,
          type: 'run_started',
          data: { workflow: 'Feature' },
          created_at: '2026-09-06T00:02:00Z',
        }),
      ],
      comments: [makeComment({ id: 1, body: 'One note.', created_at: '2026-09-06T00:01:00Z' })],
    });

    const { getByText } = renderTab(detail);
    const created = getByText(/created this task/);
    const note = getByText('One note.');
    const started = getByText(/started a run/);

    expect(created.compareDocumentPosition(note) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(note.compareDocumentPosition(started) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('Notes shows only the discussion', async () => {
    const user = userEvent.setup();
    const detail = makeDetail({
      activity: [makeActivity({ id: 1, user_id: 2, user_name: 'Alice', type: 'created' })],
      comments: [makeComment({ id: 1, body: 'One note.', created_at: '2026-09-06T00:01:00Z' })],
    });

    const { getByRole, getByText, queryByText } = renderTab(detail);
    await user.click(getByRole('button', { name: 'Notes' }));

    expect(getByText('One note.')).toBeInTheDocument();
    expect(queryByText(/created this task/)).not.toBeInTheDocument();
  });

  it("counts a note as a person and Friday's own lines as Friday", async () => {
    const user = userEvent.setup();
    const detail = makeDetail({
      comments: [
        makeComment({ id: 1, body: 'One note.' }),
        makeComment({
          id: 2,
          kind: 'friday',
          user_id: null,
          user_name: null,
          body: 'PR created: http://example.test/1',
          created_at: '2026-09-06T00:01:00Z',
        }),
      ],
    });

    const { getByRole, getByText, queryByText } = renderTab(detail);

    await user.click(getByRole('button', { name: 'People' }));
    expect(getByText('One note.')).toBeInTheDocument();
    expect(queryByText(/PR created/)).not.toBeInTheDocument();

    await user.click(getByRole('button', { name: 'Friday' }));
    expect(getByText(/PR created/)).toBeInTheDocument();
    expect(queryByText('One note.')).not.toBeInTheDocument();
  });

  // A filter that empties the list used to take the chips with it, leaving no
  // way back out of the filter that did it.
  it('keeps the chips reachable when a filter empties the list', async () => {
    const user = userEvent.setup();
    const detail = makeDetail({
      activity: [makeActivity({ id: 1, user_id: null, type: 'run_started', data: { workflow: 'Feature' } })],
    });

    const { getByRole, getByText } = renderTab(detail);
    await user.click(getByRole('button', { name: 'People' }));
    expect(getByText('Nothing yet')).toBeInTheDocument();

    await user.click(getByRole('button', { name: 'Everyone' }));
    expect(getByText(/started a run/)).toBeInTheDocument();
  });
});

// Task #128: "switching a chip blanks the screen". Nothing in the tree catches
// a render error - the web app has no error boundary at all - so one row the
// tab cannot draw unmounts the whole page, chips, dialog and board included,
// and the person is left looking at nothing. The row here is an activity whose
// data is not the object Activity.data promises: activityText dereferences it
// and throws. Every other row, and the chips, must survive it.
describe('ActivityTab: one row that cannot be drawn', () => {
  it('does not take the chips and every other row with it', async () => {
    const user = userEvent.setup();
    const detail = makeDetail({
      activity: [
        makeActivity({ id: 1, user_id: 2, user_name: 'Alice', type: 'created' }),
        makeActivity({
          id: 2,
          user_id: 2,
          user_name: 'Alice',
          type: 'status_changed',
          data: null,
          created_at: '2026-09-06T00:01:00Z',
        }),
        makeActivity({
          id: 3,
          type: 'run_started',
          data: { workflow: 'Feature' },
          created_at: '2026-09-06T00:02:00Z',
        }),
      ],
    });

    const { getByRole, getByText, queryByText } = renderTab(detail);

    expect(getByText(/created this task/)).toBeInTheDocument();
    expect(getByText(/started a run/)).toBeInTheDocument();
    // The row that threw keeps its place rather than vanishing without trace.
    expect(getByText('This entry could not be shown.')).toBeInTheDocument();

    await user.click(getByRole('button', { name: 'People' }));
    expect(getByText(/created this task/)).toBeInTheDocument();
    expect(queryByText(/started a run/)).not.toBeInTheDocument();

    await user.click(getByRole('button', { name: 'Friday' }));
    expect(getByText(/started a run/)).toBeInTheDocument();
    expect(queryByText('This entry could not be shown.')).not.toBeInTheDocument();
    expect(getByRole('button', { name: 'Everyone' })).toBeInTheDocument();
  });
});

// The stage controls write these rows; with no wording for them the tab
// printed the raw row type at a person.
describe('ActivityTab: the stage controls', () => {
  it('says what a stopped and a skipped stage were', () => {
    const detail = makeDetail({
      activity: [
        makeActivity({ id: 1, user_id: 2, user_name: 'Alice', type: 'stage_stopped', data: { stage: 'implement' } }),
        makeActivity({
          id: 2,
          user_id: 2,
          user_name: 'Alice',
          type: 'stage_skipped',
          data: { stage: 'verify' },
          created_at: '2026-09-06T00:01:00Z',
        }),
      ],
    });

    const { getByText, queryByText } = renderTab(detail);

    expect(getByText('stopped the implement stage')).toBeInTheDocument();
    expect(getByText('skipped the verify stage')).toBeInTheDocument();
    expect(queryByText('stage_stopped')).not.toBeInTheDocument();
    expect(queryByText('stage_skipped')).not.toBeInTheDocument();
  });
});

// The same complaint, for the six types a real task's record actually holds
// that the dictionary had never worded: a person read "Jwal followup_requested"
// seven times down the timeline of task #66.
describe('ActivityTab: the rows that used to print their raw type', () => {
  const rows = [
    { type: 'commented', data: { via: 'assistant' }, reads: 'left a note through the assistant' },
    {
      type: 'escalated',
      data: { from_task: 12 },
      reads: 'opened this task for a failure that kept coming back (from #12)',
    },
    {
      type: 'followup_requested',
      data: { instruction: 'use the smaller model' },
      reads: 'asked for a change: use the smaller model',
    },
    {
      type: 'plan_questions_answered',
      data: { stage: 'plan', count: 2 },
      reads: 'answered 2 questions on the "plan" plan',
    },
    {
      type: 'run_message_sent',
      data: { mode: 'interrupt', body: 'stop and re-read the spec' },
      reads: 'interrupted the running stage with a message: stop and re-read the spec',
    },
    { type: 'stage_rerun', data: { stage: 'implement' }, reads: 'reran the run from the "implement" step' },
  ];

  for (const row of rows) {
    it(`says what ${row.type} was`, () => {
      const detail = makeDetail({
        activity: [makeActivity({ id: 1, user_id: 2, user_name: 'Alice', type: row.type, data: row.data })],
      });

      const { getByText, queryByText } = renderTab(detail);

      expect(getByText(row.reads)).toBeInTheDocument();
      expect(queryByText(row.type)).not.toBeInTheDocument();
    });
  }
});

// docs/autopilot-plan.md, Chunk G3: the counter agent's calls on this task sit
// above the record, newest first, each with its why and, when settled, Reopen.
describe('ActivityTab - Autopilot decisions', () => {
  it('lists the settled decisions newest first and leaves out one still being decided', () => {
    const detail = makeDetail({
      decisions: [
        {
          id: 1,
          task_id: 1,
          run_id: 5,
          question_id: 8,
          stage_id: 'plan',
          kind: 'gate',
          verdict: 'approve',
          answer: null,
          reasoning: 'Matches the ticket.',
          cost_usd: 0,
          created_at: '2026-09-06T00:00:00Z',
          decided_at: '2026-09-06T00:01:00Z',
          reopenable: true,
        },
        {
          id: 2,
          task_id: 1,
          run_id: 5,
          question_id: 9,
          stage_id: 'implement',
          kind: 'check',
          verdict: 'guide',
          answer: 'Cover the empty case.',
          reasoning: 'One edge is untested.',
          cost_usd: 0,
          created_at: '2026-09-06T00:02:00Z',
          decided_at: '2026-09-06T00:03:00Z',
          reopenable: true,
        },
        {
          id: 3,
          task_id: 1,
          run_id: 5,
          question_id: 10,
          stage_id: 'verify',
          kind: 'gate',
          verdict: 'pending',
          answer: null,
          reasoning: '',
          cost_usd: 0,
          created_at: '2026-09-06T00:04:00Z',
          decided_at: null,
        },
      ],
    });
    const { getByLabelText } = render(
      <QueryClientProvider client={new QueryClient()}>
        <ActivityTab
          data={detail}
          project={{ project: { prefix: null } } as any}
          patch={async () => {}}
          start={async () => {}}
          starting={false}
          finish={async () => {}}
          onOpenTask={() => {}}
          onNewSubtask={() => {}}
          onFollowUp={() => {}}
          goTo={() => {}}
          anchor={null}
        />
      </QueryClientProvider>,
    );

    const section = getByLabelText('Autopilot decisions');
    expect(section.textContent).toContain('Autopilot decisions · 2');
    const text = section.textContent ?? '';
    expect(text.indexOf('Gave guidance')).toBeLessThan(text.indexOf('Approved'));
    expect(text).not.toContain('Deciding');
  });
});

describe('activityText: the Autopilot rows', () => {
  it('words the breaker pause, a reopened decision and a shipped feature instead of printing the row type', () => {
    expect(activityText('autopilot_paused', { reason: '3 tasks in a row failed' })).toBe(
      'Autopilot paused itself: 3 tasks in a row failed',
    );
    expect(activityText('autopilot_reopened', { stage: 'verify' })).toBe(
      'took back Autopilot\'s decision on the "verify" step',
    );
    expect(activityText('feature_shipped', { pull_requests: 2, base: 'main' })).toBe(
      'the feature shipped: 2 pull requests merged into main',
    );
    expect(activityText('feature_shipped', { pull_requests: 1, without_pull_request: 2, base: 'main' })).toBe(
      'the feature shipped: 1 pull request merged into main, 2 approved without a pull request',
    );
    expect(activityText('feature_shipped', { pull_requests: 0, without_pull_request: 1, base: 'main' })).toBe(
      'the feature shipped: 1 task approved without a pull request',
    );
  });
});
