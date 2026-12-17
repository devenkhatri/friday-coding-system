import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { RunEvent, RunMessageStatus, TaskDetail } from '../../../api';
import { ThreadView } from './ThreadView';
import { buildThread } from './buildThread';
import { makeProjectDetail, quickChangeQueuedAndApplied, workingLive, workingLiveEvents } from './fixtures';
import { at, makeFollowup, makeRunMessage } from './fixtureRows';

// The two ways a person talks to work already in flight, and what comes back:
// a message to the agent with its receipt, and a quick change with its chip.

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

function renderThread(detail: TaskDetail, events: RunEvent[] = []) {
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
      />
    </QueryClientProvider>,
  );
}

// workingLive() carries one delivered message; this restates it in whichever
// state the receipt is being read for.
function withMessage(status: RunMessageStatus, overrides: Record<string, unknown> = {}): TaskDetail {
  const detail = workingLive();
  detail.messages = [
    makeRunMessage({
      id: 5,
      run_id: 100,
      stage_id: 'implement',
      status,
      created_at: at(132),
      sent_at: status === 'pending' ? null : at(132),
      delivered_at: status === 'delivered' ? at(132) : null,
      ...overrides,
    }),
  ];
  return detail;
}

const messageCard = () => document.getElementById('thread-message-5') as HTMLElement;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a message sent while Friday works', () => {
  it("reads as the person's own bubble, with what they wrote", () => {
    stubFetch();
    renderThread(withMessage('delivered'));

    const card = messageCard();
    expect(within(card).getByText('Ana')).toBeInTheDocument();
    expect(within(card).getByText('Also make the button blue please.')).toBeInTheDocument();
  });

  it.each<[RunMessageStatus, string]>([
    ['pending', 'sending'],
    ['sent', 'sent'],
    ['delivered', 'delivered'],
    ['expired', 'did not reach the agent; it was added to the task instead'],
  ])('says what became of a %s message', (status, receipt) => {
    stubFetch();
    renderThread(withMessage(status));
    expect(within(messageCard()).getByText(receipt)).toBeInTheDocument();
  });

  it('can be called back while it is still only sending', async () => {
    const user = userEvent.setup();
    const calls = stubFetch();
    renderThread(withMessage('pending'));

    await user.click(within(messageCard()).getByRole('button', { name: 'Cancel message' }));
    await waitFor(() => expect(calls.some(c => c.url === '/api/runs/100/messages/5/cancel')).toBe(true));
  });

  it('offers no cancel once it has reached the agent', () => {
    stubFetch();
    renderThread(withMessage('delivered'));
    expect(within(messageCard()).queryByRole('button', { name: 'Cancel message' })).not.toBeInTheDocument();
  });

  it("shows the agent's next words under it as Friday's reply", () => {
    stubFetch();
    renderThread(withMessage('delivered'), workingLiveEvents());

    const card = messageCard();
    expect(within(card).getByText('Friday')).toBeInTheDocument();
    expect(within(card).getByText('Sure, adding a blue Export CSV button next to Print.')).toBeInTheDocument();
  });

  it('is its own bubble, never a second copy inside the step it was sent during', () => {
    stubFetch();
    renderThread(withMessage('delivered'));
    expect(screen.getAllByText('Also make the button blue please.')).toHaveLength(1);
  });
});

describe('a quick change', () => {
  it('reads as the instruction, then Friday saying where it got to', () => {
    stubFetch();
    renderThread(quickChangeQueuedAndApplied());

    const applied = document.getElementById('thread-followup-1') as HTMLElement;
    expect(within(applied).getByText('Make the Export CSV button blue.')).toBeInTheDocument();
    expect(within(applied).getByText('applied')).toBeInTheDocument();
    expect(within(applied).getByText('Made the button blue.')).toBeInTheDocument();
  });

  it('says a change nothing has picked up yet is queued', () => {
    stubFetch();
    renderThread(quickChangeQueuedAndApplied());

    const queued = document.getElementById('thread-followup-2') as HTMLElement;
    expect(within(queued).getByText('Also update the empty-report copy.')).toBeInTheDocument();
    expect(within(queued).getByText('queued')).toBeInTheDocument();
    expect(within(queued).getByText(/applies as soon as the work in flight finishes/)).toBeInTheDocument();
  });

  it.each([
    ['applying', 'applying'],
    ['failed', 'failed'],
  ] as const)('chips a %s change as "%s"', (status, chip) => {
    stubFetch();
    const detail = quickChangeQueuedAndApplied();
    detail.followups = [makeFollowup({ id: 3, status, instruction: 'Rename the column', created_at: at(1200) })];
    renderThread(detail);
    expect(within(document.getElementById('thread-followup-3') as HTMLElement).getByText(chip)).toBeInTheDocument();
  });

  it('shows the flows it re-recorded under the answer', () => {
    stubFetch();
    renderThread(quickChangeQueuedAndApplied());

    const applied = document.getElementById('thread-followup-1') as HTMLElement;
    expect(within(applied).getByRole('region', { name: /Recorded flow/ })).toBeInTheDocument();
  });

  it("keeps the revise session's transcript under Details", async () => {
    const user = userEvent.setup();
    stubFetch();
    renderThread(quickChangeQueuedAndApplied());

    const applied = document.getElementById('thread-followup-1') as HTMLElement;
    expect(within(applied).queryByText('Transcript')).not.toBeInTheDocument();
    await user.click(within(applied).getByText('Details'));
    expect(within(applied).getByText('Transcript')).toBeInTheDocument();
  });
});
