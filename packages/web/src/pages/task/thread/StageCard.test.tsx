import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { RunEvent, TaskDetail } from '../../../api';
import { anchors } from '../tabs/types';
import { ThreadView } from './ThreadView';
import { buildThread } from './buildThread';
import {
  makeProjectDetail,
  waitingOnAgentQuestion,
  waitingOnFailure,
  workingLive,
  workingLiveEvents,
} from './fixtures';
import { at, makeRun, makeStage, makeTask } from './fixtureRows';
import { emptyDetail } from './fixtures/shared';

// One step of the work as its card: what it is doing right now, what it did, what
// it wants from you, and the technical record folded away underneath. Ports the
// question-answering pages/OverviewTab.test.tsx covered and the storyboard and
// baseline pages/EvidenceTab.test.tsx covered, both of which now live here.

// Everything the cards fetch: transcripts and message lists are arrays, the live
// frame and every write are plain objects.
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

function renderThread(detail: TaskDetail, events: RunEvent[] = [], onGoTo?: (tab: string, anchor?: string) => void) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ThreadView
        items={buildThread(detail, events)}
        detail={detail}
        project={makeProjectDetail()}
        onOpenTask={vi.fn()}
        patch={vi.fn().mockResolvedValue(undefined)}
        finish={vi.fn().mockResolvedValue(undefined)}
        start={vi.fn().mockResolvedValue(undefined)}
        starting={false}
        onGoTo={onGoTo}
      />
      <div data-task-box>
        <textarea aria-label="Talk to this task" />
      </div>
    </QueryClientProvider>,
  );
}

const stepCard = (title: string) => screen.getByText(title).closest('[id^="thread-stage-"]') as HTMLElement;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a step that is working', () => {
  it("shows Friday's latest sentence and, quietly, what it is doing this second", () => {
    stubFetch();
    renderThread(workingLive(), workingLiveEvents());

    const card = stepCard('Implement');
    expect(within(card).getByText('working now')).toBeInTheDocument();
    expect(within(card).getByText('Running the tests now.')).toBeInTheDocument();
    expect(within(card).getByText('Write src/pages/Report.test.tsx')).toBeInTheDocument();
  });

  it('says "done" in plain words on a step that finished, with what it did', () => {
    stubFetch();
    renderThread(workingLive(), workingLiveEvents());

    const card = stepCard('Plan');
    expect(within(card).getByText('done')).toBeInTheDocument();
    expect(within(card).getByText('Plan: add a CSV export next to Print.')).toBeInTheDocument();
  });
});

describe('a step that failed', () => {
  it('says what went wrong in the words the step recorded', () => {
    stubFetch();
    renderThread(waitingOnFailure());

    const card = stepCard('Test');
    expect(within(card).getByText('failed')).toBeInTheDocument();
    expect(within(card).getByText('npm test failed: 2 suites red.')).toBeInTheDocument();
  });
});

describe('a step with a question open', () => {
  it('puts the options on the card and answers with the option exactly', async () => {
    const user = userEvent.setup();
    const calls = stubFetch();
    renderThread(waitingOnFailure());

    expect(screen.getByText('The "Test" stage failed: npm test failed: 2 suites red.')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Retry stage' }));

    await waitFor(() => expect(calls.some(c => c.url === '/api/questions/11/answer')).toBe(true));
    const answer = calls.find(c => c.url === '/api/questions/11/answer');
    expect(answer?.init.method).toBe('POST');
    expect(JSON.parse(String(answer?.init.body))).toEqual({ answer: 'Retry stage' });
  });

  it('sends anyone who wants to say more to the box, rather than growing a second textarea', async () => {
    const user = userEvent.setup();
    stubFetch();
    renderThread(waitingOnAgentQuestion());

    expect(screen.getByText('Should the export button say "Export CSV" or just "Export"?')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'or answer in your own words below' }));
    expect(screen.getByRole('textbox', { name: 'Talk to this task' })).toHaveFocus();
  });

  it('collapses to one line once it has been answered', () => {
    stubFetch();
    const detail = waitingOnAgentQuestion();
    detail.questions[0].answer = 'Export CSV';
    detail.questions[0].answered_by = 2;
    detail.questions[0].answered_at = detail.questions[0].created_at;
    renderThread(detail);

    expect(screen.queryByRole('button', { name: 'Export CSV' })).not.toBeInTheDocument();
    expect(screen.getByText('You:')).toBeInTheDocument();
    expect(screen.getByText(/Export CSV/)).toBeInTheDocument();
  });

  // Task #122: an answer with nobody's id on it is Friday's own - the counter
  // agent deciding on Autopilot - and reads as such rather than as "You".
  it('credits Friday, not you, with an answer the counter agent wrote', () => {
    stubFetch();
    const detail = waitingOnAgentQuestion();
    detail.questions[0].answer = 'Export CSV';
    detail.questions[0].answered_by = null;
    detail.questions[0].answered_at = detail.questions[0].created_at;
    renderThread(detail);

    expect(screen.getByText('Friday:')).toBeInTheDocument();
    expect(screen.queryByText('You:')).not.toBeInTheDocument();
  });

  it('says Friday is deciding, and keeps the options, while a pending decision names the open question', () => {
    stubFetch();
    const detail = waitingOnAgentQuestion({
      decisions: [
        {
          id: 1,
          task_id: 1,
          run_id: 100,
          question_id: 12,
          stage_id: 'implement',
          kind: 'question',
          verdict: 'pending',
          answer: null,
          reasoning: '',
          cost_usd: 0,
          created_at: at(130),
          decided_at: null,
        },
      ],
    });
    renderThread(detail);

    expect(screen.getByText(/Friday is deciding this on Autopilot/)).toBeInTheDocument();
    expect(screen.queryByText(/Friday needs you/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeEnabled();
  });
});

// A stage that has finished is the record's job now (docs/task-tabs-plan.md,
// "Chat tab"): the transcript, the model, the check rounds, Rerun from here and
// the storyboards all moved to the Runs and Evidence tabs, so a finished card on
// the chat itself only has a title, a state, a duration, a summary, and a link
// to the rest. The rounds, the rerun button and the recorded flow this block
// used to cover under a Details disclosure are Runs/Evidence tab territory now;
// this only has to prove the link they left behind carries the right anchor.
describe('a step that has finished', () => {
  const doneStage = () => {
    const run = makeRun({
      status: 'failed',
      finished_at: '2026-09-01T09:10:00.000Z',
      stages: [
        makeStage({
          id: 'implement',
          title: 'Implement',
          status: 'done',
          summary: 'Added the button.',
          model: 'opus',
          attempts: 2,
          started_at: '2026-09-01T09:00:00.000Z',
          finished_at: '2026-09-01T09:05:00.000Z',
        }),
      ],
    });
    return emptyDetail({ task: makeTask({ status: 'ready' }), runs: [run], activeRun: null });
  };

  it('shows the title, the duration and the summary, with no Details left to open', () => {
    stubFetch();
    renderThread(doneStage());

    const card = stepCard('Implement');
    expect(within(card).getByText('done')).toBeInTheDocument();
    expect(within(card).getByText('5m')).toBeInTheDocument();
    expect(within(card).getByText('Added the button.')).toBeInTheDocument();
    expect(within(card).queryByText('Details')).not.toBeInTheDocument();
    expect(within(card).queryByText(/attempt/)).not.toBeInTheDocument();
  });

  it('opens the Runs tab at this stage from "Open in Runs"', async () => {
    const user = userEvent.setup();
    stubFetch();
    const onGoTo = vi.fn();
    renderThread(doneStage(), [], onGoTo);

    await user.click(within(stepCard('Implement')).getByRole('button', { name: /Open in Runs/ }));
    expect(onGoTo).toHaveBeenCalledWith('runs', anchors.stage(100, 0));
  });

  it('offers the same link on a failed stage, alongside its error and its choice buttons', async () => {
    const user = userEvent.setup();
    stubFetch();
    const onGoTo = vi.fn();
    renderThread(waitingOnFailure(), [], onGoTo);

    const card = stepCard('Test');
    expect(within(card).getByText('npm test failed: 2 suites red.')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'Retry stage' })).toBeInTheDocument();

    await user.click(within(card).getByRole('button', { name: /Open in Runs/ }));
    expect(onGoTo).toHaveBeenCalledWith('runs', anchors.stage(100, 1));
  });
});

describe('a step that is still live: the record leaves the card entirely', () => {
  it('offers no Open in Runs link or Details while the stage itself is running', () => {
    stubFetch();
    renderThread(workingLive(), workingLiveEvents());

    const card = stepCard('Implement');
    expect(within(card).queryByRole('button', { name: /Open in Runs/ })).not.toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: /Rerun from here/ })).not.toBeInTheDocument();
    expect(within(card).queryByText('Details')).not.toBeInTheDocument();
  });

  // A stage of the same run that already finished (Plan, here) reads as any
  // other finished card, whether or not a sibling stage is still working -
  // "finished" is a property of the stage, not of the run around it.
  it('still links a sibling stage that already finished to the Runs tab', async () => {
    const user = userEvent.setup();
    stubFetch();
    const onGoTo = vi.fn();
    renderThread(workingLive(), workingLiveEvents(), onGoTo);

    await user.click(within(stepCard('Plan')).getByRole('button', { name: /Open in Runs/ }));
    expect(onGoTo).toHaveBeenCalledWith('runs', anchors.stage(100, 0));
  });
});
