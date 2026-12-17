import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Decision, FeatureDecision, FeatureDetail } from '../../../api';
import { FeatureSection } from './FeatureSection';
import { DecisionRow } from './DecisionRow';

// docs/autopilot-plan.md, Chunk G2/G3: the feature page's section and a decision
// row with its "why" toggle and Reopen.

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
  Toaster: () => null,
}));

function decision(over: Partial<FeatureDecision> = {}): FeatureDecision {
  return {
    id: 1,
    task_id: 11,
    run_id: 5,
    question_id: 8,
    stage_id: 'plan',
    kind: 'gate',
    verdict: 'approve',
    answer: null,
    reasoning: 'The plan matches the ticket and names its checks.',
    cost_usd: 0.42,
    created_at: '2026-09-01T09:00:00.000Z',
    decided_at: '2026-09-01T09:01:00.000Z',
    reopened_at: null,
    reopenable: true,
    task_number: 3,
    task_title: 'Drain it',
    ...over,
  };
}

const feature: FeatureDetail = {
  umbrella_id: 10,
  driving: true,
  plan_doc: { id: 4, title: 'Queue plan', slug: 'queue-plan', handoffs: 2 },
  children: [
    {
      id: 12,
      task_number: 2,
      title: 'Add the table',
      status: 'done',
      pr_urls: ['https://github.com/o/r/pull/7'],
      waits_for: [],
      decision_count: 1,
    },
    { id: 11, task_number: 3, title: 'Drain it', status: 'running', pr_urls: [], waits_for: [12], decision_count: 2 },
  ],
  decisions: [
    decision(),
    decision({
      id: 2,
      kind: 'merge',
      verdict: 'merge',
      reopenable: false,
      task_id: 12,
      task_number: 2,
      task_title: 'Add the table',
    }),
  ],
  spend: { turns: 42, hours: 1.5, max_turns: 100, max_hours: null },
  shipped_at: null,
};

function mockApi(payload: FeatureDetail = feature) {
  const posts: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
    if (init?.method === 'POST') {
      posts.push(url);
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  return posts;
}

function renderSection() {
  const onOpenTask = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <FeatureSection taskId={10} projectId={7} prefix="FRI" onOpenTask={onOpenTask} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return onOpenTask;
}

afterEach(() => vi.restoreAllMocks());

describe('FeatureSection', () => {
  it('shows the plan, the tasks in order with their PRs and waits, the spend, and the decisions', async () => {
    mockApi();
    renderSection();

    const plan = await screen.findByRole('link', { name: 'Queue plan' });
    expect(plan).toHaveAttribute('href', '/projects/7/docs/queue-plan');
    expect(screen.getByText(/2 handoffs/)).toBeInTheDocument();
    expect(screen.getByText('Autopilot on')).toBeInTheDocument();

    const rows = screen.getAllByRole('button', { name: /FRI-\d/ }).map(b => b.textContent);
    expect(rows[0]).toContain('Add the table');
    expect(rows[1]).toContain('Drain it');
    expect(screen.getByRole('link', { name: 'Open pull request' })).toHaveAttribute(
      'href',
      'https://github.com/o/r/pull/7',
    );
    expect(screen.getByText(/waits for FRI-2/)).toBeInTheDocument();

    // Spend against the caps: a cap draws a bar, no cap says so.
    expect(screen.getByRole('progressbar', { name: 'Agent turns' })).toHaveAttribute('aria-valuenow', '42');
    expect(screen.getByText(/42 of 100 turns/)).toBeInTheDocument();
    expect(screen.getByText(/no cap/)).toBeInTheDocument();

    expect(screen.getByText(/Decisions · 2/)).toBeInTheDocument();
    expect(screen.getByText('Approved')).toBeInTheDocument();
    expect(screen.getByText('Merged')).toBeInTheDocument();
  });

  it('opens a child from its row', async () => {
    const user = userEvent.setup();
    mockApi();
    const onOpenTask = renderSection();
    await user.click(await screen.findByRole('button', { name: /Drain it/ }));
    expect(onOpenTask).toHaveBeenCalledWith(11);
  });

  it('reopens a settled gate from the feature page after one confirmation', async () => {
    const user = userEvent.setup();
    const posts = mockApi();
    renderSection();

    await screen.findByText('Approved');
    // Only the gate offers it; the merge does not.
    expect(screen.getAllByRole('button', { name: /Reopen/ })).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: /Reopen/ }));
    expect(posts).toEqual([]);
    await user.click(screen.getByRole('button', { name: 'Reopen' }));

    await waitFor(() => expect(posts).toEqual(['/api/tasks/10/decisions/1/reopen']));
  });

  it('says the feature is shipped', async () => {
    mockApi({ ...feature, shipped_at: '2026-09-02T00:00:00.000Z', driving: false });
    renderSection();
    expect(await screen.findByText('Shipped')).toBeInTheDocument();
    expect(screen.getByText('Autopilot off')).toBeInTheDocument();
  });
});

describe('DecisionRow', () => {
  const base: Decision = { ...decision() };

  function renderRow(d: Decision) {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <DecisionRow d={d} taskId={11} prefix="FRI" />
      </QueryClientProvider>,
    );
  }

  it('folds the reasoning under a why toggle', async () => {
    const user = userEvent.setup();
    renderRow({ ...base, answer: 'Use the existing helper.' });
    expect(screen.queryByText(/matches the ticket/)).not.toBeInTheDocument();
    const toggle = screen.getByRole('button', { name: /Why/ });
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(/matches the ticket/)).toBeInTheDocument();
    expect(screen.getByText(/Use the existing helper/)).toBeInTheDocument();
  });

  it('names the agent and the cost, and offers no Reopen on a decision that is not reopenable', () => {
    renderRow({ ...base, kind: 'merge', verdict: 'merge', reopenable: false });
    expect(screen.getByText(/Merge agent · \$0\.42/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reopen/ })).not.toBeInTheDocument();
  });

  it('shows a reopened decision as taken back, with no second Reopen', () => {
    renderRow({ ...base, reopened_at: '2026-09-02T00:00:00.000Z', reopenable: false });
    expect(screen.getByText('Reopened')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Reopen/ })).not.toBeInTheDocument();
  });

  it('disables Reopen with the reason while its run is active', async () => {
    const user = userEvent.setup();
    const posts = mockApi();
    renderRow({ ...base, run_active: true });
    const button = screen.getByRole('button', { name: /Reopen/ });
    expect(button).toBeDisabled();
    expect(screen.getByText(/Stop this run before reopening/)).toBeInTheDocument();
    await user.click(button);
    expect(posts).toEqual([]);
  });

  it('Cancel backs out of the confirmation without sending anything', async () => {
    const user = userEvent.setup();
    const posts = mockApi();
    renderRow(base);
    await user.click(screen.getByRole('button', { name: /Reopen/ }));
    expect(within(document.body).getByText(/The stage runs again/)).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(posts).toEqual([]);
    expect(screen.getByRole('button', { name: /Reopen/ })).toBeInTheDocument();
  });
});
