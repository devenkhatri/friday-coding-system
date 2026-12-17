import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { TaskProposal, TaskProposals } from '../../../../api';
import { ProposedTasks } from './ProposedTasks';

// The "Proposed tasks" panel on an umbrella's Spec tab (docs/autopilot-plan.md,
// Chunk E2): Accept, Edit and Reject act through the proposals routes, and a
// feature with nothing pending shows no panel at all.

function proposal(overrides: Partial<TaskProposal> = {}): TaskProposal {
  return {
    id: 1,
    project_id: 1,
    umbrella_id: 10,
    source_task_id: 11,
    source_run_id: 5,
    source_stage_id: 'implement',
    source: 'stage',
    title: 'Add the retry helper',
    description: 'The dropdown needs it.',
    depends_on: [],
    blocks_me: false,
    status: 'pending',
    created_task_id: null,
    merged_into_task_id: null,
    decided_by: null,
    decided_via: null,
    reason: '',
    created_at: '2026-09-01T09:00:00.000Z',
    decided_at: null,
    ...overrides,
  };
}

function mockApi(payload: TaskProposals) {
  const posts: { url: string; body: unknown }[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
    if (init?.method === 'POST') {
      posts.push({ url, body: JSON.parse(init.body as string) as unknown });
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  return posts;
}

function renderPanel() {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <ProposedTasks taskId={10} prefix="FRI" />
    </QueryClientProvider>,
  );
}

afterEach(() => vi.restoreAllMocks());

describe('the Proposed tasks panel', () => {
  it('lists pending proposals with where they came from, what they wait for and what they block', async () => {
    mockApi({
      umbrella_id: 10,
      children: 2,
      ceiling: 20,
      proposals: [
        proposal({ depends_on: [12], blocks_me: true }),
        proposal({ id: 2, title: 'Already decided', status: 'rejected' }),
      ],
    });
    renderPanel();
    expect(await screen.findByText('Add the retry helper')).toBeInTheDocument();
    expect(screen.getByText(/1 waiting for you/)).toBeInTheDocument();
    expect(screen.getByText(/from FRI-11 · implement/)).toBeInTheDocument();
    expect(screen.getByText(/waits for FRI-12/)).toBeInTheDocument();
    expect(screen.getByText(/blocks FRI-11/)).toBeInTheDocument();
    expect(screen.queryByText('Already decided')).not.toBeInTheDocument();
  });

  it('renders nothing when nothing is pending', async () => {
    const posts = mockApi({ umbrella_id: 10, children: 2, ceiling: 20, proposals: [proposal({ status: 'accepted' })] });
    renderPanel();
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
    expect(screen.queryByText('Proposed tasks')).not.toBeInTheDocument();
    expect(posts).toEqual([]);
  });

  it('accepts as proposed', async () => {
    const user = userEvent.setup();
    const posts = mockApi({ umbrella_id: 10, children: 2, ceiling: 20, proposals: [proposal()] });
    renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(posts).toEqual([{ url: '/api/tasks/10/proposals/1/accept', body: {} }]));
  });

  it('edits the words first, then accepts with them', async () => {
    const user = userEvent.setup();
    const posts = mockApi({ umbrella_id: 10, children: 2, ceiling: 20, proposals: [proposal()] });
    renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Edit' }));
    const title = screen.getByRole('textbox', { name: 'Title' });
    await user.clear(title);
    await user.type(title, 'Retry helper');
    await user.click(screen.getByRole('button', { name: 'Accept with these edits' }));
    await waitFor(() =>
      expect(posts).toEqual([
        {
          url: '/api/tasks/10/proposals/1/accept',
          body: { title: 'Retry helper', description: 'The dropdown needs it.' },
        },
      ]),
    );
  });

  it('rejects with an optional reason', async () => {
    const user = userEvent.setup();
    const posts = mockApi({ umbrella_id: 10, children: 2, ceiling: 20, proposals: [proposal()] });
    renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Reject' }));
    await user.type(screen.getByRole('textbox', { name: 'Reason' }), 'Out of scope');
    await user.click(screen.getByRole('button', { name: 'Reject' }));
    await waitFor(() =>
      expect(posts).toEqual([{ url: '/api/tasks/10/proposals/1/reject', body: { reason: 'Out of scope' } }]),
    );
  });

  it('turns Accept off and says why once the feature holds the most tasks it may', async () => {
    mockApi({ umbrella_id: 10, children: 20, ceiling: 20, proposals: [proposal()] });
    renderPanel();
    expect(await screen.findByRole('button', { name: 'Accept' })).toBeDisabled();
    expect(screen.getByText(/already holds 20 tasks/)).toBeInTheDocument();
  });
});
