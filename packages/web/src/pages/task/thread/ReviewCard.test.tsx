import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { FIX_CONFLICTS_INSTRUCTION, type ProposedFollowUp, type TaskDetail } from '../../../api';
import { anchors } from '../tabs/types';
import { ThreadView } from './ThreadView';
import { buildThread } from './buildThread';
import { done, inReview, investigationWithFollowUp, makeProjectDetail } from './fixtures';
import { makeTask } from './fixtureRows';

// The review card: the moment the work is handed back. docs/task-tabs-plan.md's
// "Chat tab" moved what proves it and the diff to the Evidence and Runs tabs in
// full, so this card only carries what changed, the PR, Fix conflicts, and
// Approve/Send back - the evidence and the diff are links to where the record
// now lives, not a copy of it.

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

function renderThread(
  detail: TaskDetail,
  onActed?: () => void,
  onGoTo?: (tab: string, anchor?: string) => void,
  onFollowUp?: (proposal: ProposedFollowUp) => void,
) {
  const finish = vi.fn<(action: 'approve' | 'reopen') => Promise<void>>().mockResolvedValue(undefined);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ThreadView
        items={buildThread(detail)}
        detail={detail}
        project={makeProjectDetail()}
        onOpenTask={vi.fn()}
        patch={vi.fn().mockResolvedValue(undefined)}
        finish={finish}
        start={vi.fn().mockResolvedValue(undefined)}
        starting={false}
        onActed={onActed}
        onGoTo={onGoTo}
        onFollowUp={onFollowUp}
      />
    </QueryClientProvider>,
  );
  return { finish };
}

const reviewCard = () => document.getElementById('thread-review-100') as HTMLElement;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the review card', () => {
  it('says what was done as a tick list, in the words the steps recorded', () => {
    stubFetch();
    renderThread(inReview());

    const card = reviewCard();
    expect(within(card).getByText('Ready for your review')).toBeInTheDocument();
    expect(within(card).getByText('Implement:')).toBeInTheDocument();
    expect(within(card).getByText('Added the button and the CSV formatter.')).toBeInTheDocument();
    expect(within(card).getByText('Recorded exporting a report end to end.')).toBeInTheDocument();
  });

  it('links the change ready to merge', () => {
    stubFetch();
    renderThread(inReview());

    const card = reviewCard();
    expect(within(card).getByRole('link', { name: /The change, ready to merge/ })).toHaveAttribute(
      'href',
      'https://github.com/acme/reports/pull/42',
    );
  });

  it('approves and sends back through the task, not through a copy of its own', async () => {
    const user = userEvent.setup();
    stubFetch();
    const { finish } = renderThread(inReview());

    const card = reviewCard();
    await user.click(within(card).getByRole('button', { name: /Approve/ }));
    expect(finish).toHaveBeenCalledWith('approve');

    await user.click(within(card).getByRole('button', { name: /Send back/ }));
    expect(finish).toHaveBeenCalledWith('reopen');
  });

  it('calls onActed once Approve resolves', async () => {
    const user = userEvent.setup();
    stubFetch();
    const onActed = vi.fn();
    renderThread(inReview(), onActed);

    await user.click(within(reviewCard()).getByRole('button', { name: /Approve/ }));

    await waitFor(() => expect(onActed).toHaveBeenCalledTimes(1));
  });

  it('calls onActed once Send back resolves', async () => {
    const user = userEvent.setup();
    stubFetch();
    const onActed = vi.fn();
    renderThread(inReview(), onActed);

    await user.click(within(reviewCard()).getByRole('button', { name: /Send back/ }));

    await waitFor(() => expect(onActed).toHaveBeenCalledTimes(1));
  });

  it('reads as Approved, with no buttons left to press, once the task is done', () => {
    stubFetch();
    renderThread(done());

    const card = reviewCard();
    expect(within(card).getByText('Approved')).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: /^Approve$/ })).not.toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: /Send back/ })).not.toBeInTheDocument();
  });

  it('sends "See the evidence" to the Evidence tab', async () => {
    const user = userEvent.setup();
    stubFetch();
    const onGoTo = vi.fn();
    renderThread(inReview(), undefined, onGoTo);

    await user.click(within(reviewCard()).getByRole('button', { name: /See the evidence/ }));
    expect(onGoTo).toHaveBeenCalledWith('evidence');
  });

  it('offers no evidence link when the run produced none', () => {
    stubFetch();
    renderThread(inReview({ attachments: [], evidence_sets: [] }));

    expect(within(reviewCard()).queryByRole('button', { name: /See the evidence/ })).not.toBeInTheDocument();
  });

  it('sends "See the code" to the Runs tab, at this run', async () => {
    const user = userEvent.setup();
    stubFetch();
    const onGoTo = vi.fn();
    renderThread(inReview(), undefined, onGoTo);

    await user.click(within(reviewCard()).getByRole('button', { name: /See the code/ }));
    expect(onGoTo).toHaveBeenCalledWith('runs', anchors.run(100));
  });

  it('leaves the approval buttons off a run that finished on a task nobody has sent to review', () => {
    stubFetch();
    renderThread(inReview({ task: makeTask({ status: 'ready' }) }));

    const card = reviewCard();
    expect(within(card).queryByRole('button', { name: /^Approve$/ })).not.toBeInTheDocument();
  });

  it('offers Fix conflicts next to the PR link, and sends the same instruction a typed quick change would', async () => {
    const user = userEvent.setup();
    const calls = stubFetch();
    renderThread(inReview());

    const card = reviewCard();
    await user.click(within(card).getByRole('button', { name: /Fix conflicts/ }));

    await waitFor(() => expect(calls.some(c => c.url === '/api/tasks/1/followup')).toBe(true));
    const call = calls.find(c => c.url === '/api/tasks/1/followup')!;
    expect(JSON.parse(String(call.init.body))).toEqual({ instruction: FIX_CONFLICTS_INSTRUCTION });
  });

  it('hides Fix conflicts while a run is in progress on the task', () => {
    stubFetch();
    renderThread(inReview({ task: makeTask({ status: 'running' }) }));

    const card = reviewCard();
    expect(within(card).queryByRole('button', { name: /Fix conflicts/ })).not.toBeInTheDocument();
  });
});

// Task #140: an investigation's recommendation, as something to press rather
// than something to retype.
describe('the follow-up a report recommended', () => {
  it('names what the report recommends doing next, and hands it over on the press', async () => {
    const user = userEvent.setup();
    stubFetch();
    const onFollowUp = vi.fn();
    renderThread(investigationWithFollowUp(), undefined, undefined, onFollowUp);

    const card = reviewCard();
    expect(within(card).getByText('Batch the board refetch into one query')).toBeInTheDocument();
    await user.click(within(card).getByRole('button', { name: /Create the follow-up task/ }));

    expect(onFollowUp).toHaveBeenCalledWith({
      title: 'Batch the board refetch into one query',
      description: 'Today every card refetches on its own. Fold them into one query keyed by the project.',
    });
  });

  it('stays off a finished run whose report recommended nothing to act on', () => {
    stubFetch();
    renderThread(inReview(), undefined, undefined, vi.fn());

    expect(within(reviewCard()).queryByRole('button', { name: /Create the follow-up task/ })).not.toBeInTheDocument();
  });

  it('is still there once the task is approved: the recommendation outlives the review', () => {
    stubFetch();
    renderThread(
      investigationWithFollowUp({ task: makeTask({ status: 'done', title: 'Why is the board slow to open?' }) }),
      undefined,
      undefined,
      vi.fn(),
    );

    expect(within(reviewCard()).getByRole('button', { name: /Create the follow-up task/ })).toBeInTheDocument();
  });
});

describe('the review card on a video task', () => {
  it('renders a step summary as Markdown, not as raw text', () => {
    stubFetch();
    const detail = inReview();
    detail.runs[0].stages[0].summary = '## Open questions\n\nNone - **all clear**.';
    renderThread(detail);

    const card = reviewCard();
    expect(within(card).getByRole('heading', { name: 'Open questions' })).toBeInTheDocument();
    expect(within(card).queryByText(/\*\*all clear\*\*/)).not.toBeInTheDocument();
  });

  it('shows the See the code link for a code task and hides it for a video task', () => {
    stubFetch();
    renderThread(inReview());
    expect(within(reviewCard()).getByRole('button', { name: /See the code/ })).toBeInTheDocument();
    document.body.innerHTML = '';

    renderThread(inReview({ target: 'video' }));
    expect(within(reviewCard()).queryByRole('button', { name: /See the code/ })).not.toBeInTheDocument();
  });
});
