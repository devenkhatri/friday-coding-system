import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TaskDetail } from '../../../api';
import { ThreadView } from './ThreadView';
import { buildThread } from './buildThread';
import { makeProjectDetail, waitingOnPlanGate } from './fixtures';
import { PLAN_OVERVIEW_TEXT } from './fixtures/shared';
import { at, makeQuestion, makeRun, makeStage } from './fixtureRows';

// The plan card: the one decision Friday asks for on almost every task, as one
// click. Ports what pages/PlansTab.test.tsx covered - approving, picking a plan
// option, editing the plan, and a version that has already been answered turning
// read-only - now that the plan lives on the thread rather than a tab.

function stubFetch() {
  const calls: { url: string; init: Record<string, unknown> }[] = [];
  const mock = vi.fn(async (url: string, init: any = {}) => {
    calls.push({ url, init });
    const list = /\/(events|messages)$/.test(url);
    return { ok: true, status: 200, json: async () => (list ? [] : {}) } as Response;
  });
  vi.stubGlobal('fetch', mock);
  return calls;
}

function renderThread(detail: TaskDetail, onActed?: () => void) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ThreadView
        items={buildThread(detail)}
        detail={detail}
        project={makeProjectDetail()}
        onOpenTask={vi.fn()}
        patch={vi.fn().mockResolvedValue(undefined)}
        finish={vi.fn().mockResolvedValue(undefined)}
        start={vi.fn().mockResolvedValue(undefined)}
        starting={false}
        onActed={onActed}
      />
      <div data-task-box>
        <textarea aria-label="Talk to this task" />
      </div>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the plan card', () => {
  it('opens on the overview a non-technical reviewer can approve from, not the step-by-step plan', () => {
    stubFetch();
    renderThread(waitingOnPlanGate());

    expect(screen.getByText('Add CSV export to the reports page')).toBeInTheDocument();
    expect(screen.getByText('Key decisions')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Files' })).not.toBeInTheDocument();
  });

  it('approves in one click, sending the gate its option exactly', async () => {
    const user = userEvent.setup();
    const calls = stubFetch();
    renderThread(waitingOnPlanGate());

    await user.click(screen.getByRole('button', { name: /Looks good, go ahead/ }));

    await waitFor(() => expect(calls.some(c => c.url === '/api/questions/10/answer')).toBe(true));
    const answer = calls.find(c => c.url === '/api/questions/10/answer');
    expect(answer?.init.method).toBe('POST');
    expect(JSON.parse(String(answer?.init.body))).toEqual({ answer: 'Approve and continue' });
  });

  it('sends "Change something" to the box rather than opening an editor', async () => {
    const user = userEvent.setup();
    stubFetch();
    renderThread(waitingOnPlanGate());

    await user.click(screen.getByRole('button', { name: 'Change something' }));
    expect(screen.getByRole('textbox', { name: 'Talk to this task' })).toHaveFocus();
  });

  it('calls onActed once the approval lands, but not for Change something', async () => {
    const user = userEvent.setup();
    stubFetch();
    const onActed = vi.fn();
    renderThread(waitingOnPlanGate(), onActed);

    await user.click(screen.getByRole('button', { name: 'Change something' }));
    expect(onActed).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: /Looks good, go ahead/ }));
    await waitFor(() => expect(onActed).toHaveBeenCalledTimes(1));
  });

  it('calls onActed once Stop here lands', async () => {
    const user = userEvent.setup();
    stubFetch();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const onActed = vi.fn();
    renderThread(waitingOnPlanGate(), onActed);

    await user.click(screen.getByText('Details'));
    await user.click(screen.getByRole('button', { name: /Stop here/ }));

    await waitFor(() => expect(onActed).toHaveBeenCalledTimes(1));
  });

  it("shows the plan's own open questions with the recommendation already made, and re-folds on a pick", async () => {
    const user = userEvent.setup();
    const calls = stubFetch();
    renderThread(waitingOnPlanGate());

    expect(screen.getByText('Should the export include archived reports?')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /No, current reports only/ })).toHaveTextContent('recommended');

    await user.click(screen.getByRole('button', { name: /Yes, include them/ }));
    await waitFor(() => expect(calls.some(c => c.url === '/api/questions/10/plan-answers')).toBe(true));
    const pick = calls.find(c => c.url === '/api/questions/10/plan-answers');
    expect(pick?.init.method).toBe('PATCH');
    expect(JSON.parse(String(pick?.init.body))).toEqual({ selections: [0] });
  });

  it('collapses to what you said once the gate is answered, and freezes the options', () => {
    stubFetch();
    const detail = waitingOnPlanGate();
    detail.questions[0].answer = 'Approve and continue';
    detail.questions[0].answered_by = 2;
    detail.questions[0].answered_at = at(70);
    renderThread(detail);

    expect(screen.getByText('You:')).toBeInTheDocument();
    expect(screen.getByText(/Approved/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Looks good, go ahead/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Yes, include them/ })).toBeDisabled();
  });

  // Task #122: a gate the counter agent decided on Autopilot has nobody's id on
  // its answer, and must never read as something the person said.
  it('says Friday, not You, when the gate was answered on Autopilot', () => {
    stubFetch();
    const detail = waitingOnPlanGate();
    detail.questions[0].answer = 'Approve and continue';
    detail.questions[0].answered_by = null;
    detail.questions[0].answered_at = at(70);
    renderThread(detail);

    expect(screen.getByText('Friday:')).toBeInTheDocument();
    expect(screen.queryByText('You:')).not.toBeInTheDocument();
    expect(screen.getByText(/Approved/)).toBeInTheDocument();
  });

  it('says the counter agent is deciding while a pending decision names the open gate, and keeps the buttons', () => {
    stubFetch();
    const detail = waitingOnPlanGate({
      decisions: [
        {
          id: 1,
          task_id: 1,
          run_id: 100,
          question_id: 10,
          stage_id: 'plan',
          kind: 'gate',
          verdict: 'pending',
          answer: null,
          reasoning: '',
          cost_usd: 0,
          created_at: at(61),
          decided_at: null,
        },
      ],
    });
    renderThread(detail);

    expect(screen.getByText('Friday is deciding this on Autopilot')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Looks good, go ahead/ })).toBeEnabled();
  });

  // Task #120: on task #99 the first run was canceled at the plan gate with the
  // gate unanswered, and a second run started. The canceled run's plan card
  // kept offering "Looks good, go ahead" / "Change something" as if the gate
  // were still live - the card only looks at `!current.answer`, never at
  // whether its own run is still there to resume.
  it('does not offer to approve a gate whose run was canceled before anyone answered it', () => {
    stubFetch();
    const detail = waitingOnPlanGate();
    detail.runs[0].status = 'canceled';
    detail.runs[0].finished_at = at(90);
    detail.runs[0].error = 'canceled by the human. Held after you canceled the run - start it again to resume.';
    detail.activeRun = null;
    detail.task.status = 'ready';
    renderThread(detail);

    expect(screen.queryByRole('button', { name: /Looks good, go ahead/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Change something' })).not.toBeInTheDocument();
  });

  it("reads a canceled run's plan as closed even once a later run is working on the task", () => {
    stubFetch();
    const detail = waitingOnPlanGate();
    const first = detail.runs[0];
    first.status = 'canceled';
    first.finished_at = at(90);
    first.error = 'canceled by the human';
    const second = makeRun({
      id: 101,
      run_number: 2,
      workflow_name: 'Dynamic',
      status: 'running',
      started_at: at(120),
      stages: [makeStage({ id: 'work', title: 'Work', status: 'running', started_at: at(120) })],
    });
    detail.runs = [first, second];
    detail.activeRun = second;
    detail.task.status = 'running';
    renderThread(detail);

    expect(screen.queryByRole('button', { name: /Looks good, go ahead/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Change something' })).not.toBeInTheDocument();
  });

  it.each([
    ['Request changes (add a note)', 'asked for changes'],
    ['Abort run', 'stopped it'],
  ])('reads an answer of "%s" as "%s"', (answer, reads) => {
    stubFetch();
    const detail = waitingOnPlanGate();
    detail.questions[0].answer = answer;
    renderThread(detail);
    expect(screen.getByText(new RegExp(reads))).toBeInTheDocument();
  });

  it('keeps the full plan, editing it and stopping the run under Details', async () => {
    const user = userEvent.setup();
    const calls = stubFetch();
    renderThread(waitingOnPlanGate());

    expect(screen.queryByRole('button', { name: /Edit plan/ })).not.toBeInTheDocument();
    await user.click(screen.getByText('Details'));

    expect(screen.getByRole('heading', { name: 'Files' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /Edit plan/ }));

    const box = screen.getByRole('textbox', { name: 'Plan Markdown source' });
    expect(screen.getByRole('button', { name: 'Save plan' })).toBeDisabled();
    await user.clear(box);
    await user.type(box, '# Revised');
    await user.click(screen.getByRole('button', { name: 'Save plan' }));

    await waitFor(() => expect(calls.some(c => c.url === '/api/questions/10')).toBe(true));
    const save = calls.find(c => c.url === '/api/questions/10');
    expect(save?.init.method).toBe('PATCH');
    expect(JSON.parse(String(save?.init.body))).toEqual({ full_text: '# Revised' });
  });

  it('stops the run from Details, after a confirm, by aborting the gate', async () => {
    const user = userEvent.setup();
    const calls = stubFetch();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderThread(waitingOnPlanGate());

    await user.click(screen.getByText('Details'));
    await user.click(screen.getByRole('button', { name: /Stop here/ }));

    expect(window.confirm).toHaveBeenCalledWith(expect.stringContaining('The run ends now.'));
    await waitFor(() => expect(calls.some(c => c.url === '/api/questions/10/answer')).toBe(true));
    const answer = calls.find(c => c.url === '/api/questions/10/answer');
    expect(JSON.parse(String(answer?.init.body))).toEqual({ answer: 'Abort run' });
  });

  it('switches between earlier versions of the plan under Details', async () => {
    const user = userEvent.setup();
    stubFetch();
    const detail = waitingOnPlanGate();
    detail.questions = [
      makeQuestion({
        id: 8,
        run_id: 100,
        stage_id: 'plan',
        full_text: 'The first plan',
        answer: 'Request changes',
        answered_by: 2,
      }),
      makeQuestion({ id: 10, run_id: 100, stage_id: 'plan', full_text: 'The second plan', created_at: at(120) }),
    ];
    renderThread(detail);

    expect(screen.getByText('The second plan')).toBeInTheDocument();
    await user.click(screen.getByText('Details'));
    await user.click(screen.getByRole('button', { name: /Version 1/ }));
    expect(screen.getAllByText('The first plan').length).toBeGreaterThan(0);
  });

  it('is only the plan card once there is a gate to decide: an auto-approved plan is an ordinary step', () => {
    stubFetch();
    const detail = waitingOnPlanGate();
    detail.questions = [];
    renderThread(detail);

    expect(screen.queryByRole('button', { name: /Looks good, go ahead/ })).not.toBeInTheDocument();
    expect(screen.getByText('Add a CSV export next to Print.')).toBeInTheDocument();
  });
});

// The live instance showed "0 attempts" on a step that was still working: the
// runner's own `attempts` column counts failed attempts only, so a step on its
// first try - or one that never failed at all - had never incremented it. The
// plan card is the one place left on the chat that still shows this (Runs tab
// territory now covers it for an ordinary step), via StageRecord under Details.
describe('the plan card: the attempt under Details', () => {
  it('counts every attempt, including the one that finished the stage', async () => {
    const user = userEvent.setup();
    stubFetch();
    const detail = waitingOnPlanGate();
    detail.runs[0].stages[0].attempts = 2; // two failed tries before this one landed
    renderThread(detail);

    await user.click(screen.getByText('Details'));
    expect(screen.getByText('3 attempts')).toBeInTheDocument();
  });

  it("shows the attempt in progress, not the runner's raw failure count, while the stage has not finished", async () => {
    const user = userEvent.setup();
    stubFetch();
    const detail = waitingOnPlanGate();
    detail.runs[0].stages[0].status = 'running';
    detail.runs[0].stages[0].attempts = 1;
    renderThread(detail);

    await user.click(screen.getByText('Details'));
    expect(screen.getByText('attempt 2')).toBeInTheDocument();
    expect(screen.queryByText(/^\d+ attempts?$/)).not.toBeInTheDocument();
  });
});

// The plan a person reads is the plan the agent wrote, and nothing the runner
// wrote to itself along the way.
describe('the plan card: the words on it', () => {
  const FOLDED = [
    PLAN_OVERVIEW_TEXT,
    '',
    '<!-- FRIDAY_PLAN_ANSWERS -->',
    '',
    '## Open questions, resolved',
    '- **Should the export include archived reports?** No, current reports only',
  ].join('\n');

  it("keeps the runner's own marker out of the plan, in every view of it", async () => {
    const user = userEvent.setup();
    stubFetch();
    const detail = waitingOnPlanGate();
    detail.questions[0].full_text = FOLDED;
    renderThread(detail);

    expect(screen.queryByText(/FRIDAY_PLAN_ANSWERS/)).not.toBeInTheDocument();

    await user.click(screen.getByText('Details'));
    expect(screen.getByRole('heading', { name: 'Open questions, resolved' })).toBeInTheDocument();
    expect(screen.queryByText(/FRIDAY_PLAN_ANSWERS/)).not.toBeInTheDocument();

    // Raw shows the plan's own source, which is where an unstripped marker would
    // survive even after the rendered view stopped showing it.
    await user.click(screen.getByRole('button', { name: 'raw' }));
    expect(screen.queryByText(/FRIDAY_PLAN_ANSWERS/)).not.toBeInTheDocument();
  });

  it('reads an older gate with no plan text as the summary it is', () => {
    stubFetch();
    const detail = waitingOnPlanGate();
    detail.questions[0].full_text = null;
    detail.questions[0].question = 'Review the "Plan" stage output. Planned a CSV export next to Print.';
    renderThread(detail);

    expect(screen.getByText('Planned a CSV export next to Print.')).toBeInTheDocument();
    expect(screen.queryByText(/stage output/)).not.toBeInTheDocument();
  });
});
