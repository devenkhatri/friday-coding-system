import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { FeatureDetail, TaskDetail } from '../../../../api';
import { makeProjectDetail, notStarted } from '../../thread/fixtures';
import { makeTask } from '../../thread/fixtureRows';
import type { TabProps } from '../types';
import { SpecTab } from './SpecTab';

// docs/autopilot-plan.md, Chunk G2: an umbrella's page opens on the Feature
// section; a plain task's, or a subtask's, does not ask for one at all.

const feature: FeatureDetail = {
  umbrella_id: 1,
  driving: true,
  plan_doc: null,
  children: [
    { id: 2, task_number: 2, title: 'Add the table', status: 'done', pr_urls: [], waits_for: [], decision_count: 0 },
  ],
  decisions: [],
  spend: { turns: 3, hours: 0.2, max_turns: null, max_hours: null },
  shipped_at: null,
};

function renderTab(detail: TaskDetail) {
  const props: TabProps = {
    data: detail,
    project: makeProjectDetail(),
    patch: vi.fn().mockResolvedValue(undefined),
    start: vi.fn().mockResolvedValue(undefined),
    starting: false,
    finish: vi.fn().mockResolvedValue(undefined),
    onOpenTask: vi.fn(),
    onNewSubtask: vi.fn(),
    onFollowUp: vi.fn(),
    depsByTask: {},
    goTo: vi.fn(),
    anchor: null,
  };
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <SpecTab {...props} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function stubFeature() {
  return vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.pathname : input.url;
    if (url.endsWith('/feature')) {
      return new Response(JSON.stringify(feature), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ proposals: [], children: 1, ceiling: 20, umbrella_id: 1 }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
}

afterEach(() => vi.restoreAllMocks());

describe('the Spec tab of a feature', () => {
  it('opens on the Feature section when the task has subtasks', async () => {
    stubFeature();
    const child = makeTask({ id: 2, parent_id: 1, title: 'Add the table' });
    renderTab(notStarted({ subtasks: [child] }));
    expect(await screen.findByRole('region', { name: 'Feature' })).toBeInTheDocument();
    expect(screen.getByText('Autopilot on')).toBeInTheDocument();
  });

  it('shows no Feature section on a plain task', () => {
    const fetchMock = stubFeature();
    renderTab(notStarted());
    expect(screen.queryByRole('region', { name: 'Feature' })).not.toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([input]) => typeof input === 'string' && input.endsWith('/feature'))).toBe(false);
  });
});
