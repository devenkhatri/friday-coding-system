import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Board from './Board';
import type { BoardData, ProjectDetail } from '../api';

// The Board toolbar's Paused / Auto-run / Autopilot control, end to end: it
// shows the project's state and each press PATCHes both flags to the project.

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
  Toaster: () => null,
}));

const projectOf = (flags: Partial<ProjectDetail['project']>): ProjectDetail => ({
  project: {
    id: 7,
    name: 'Smoke',
    role: 'admin',
    auto_run: false,
    max_concurrent: 2,
    max_run_cost: 0,
    auto_approve_plans: false,
    path: '/tmp/smoke',
    prefix: null,
    default_repo_id: null,
    github_account: null,
    ...flags,
  },
  repos: [],
  labels: [],
  members: [],
  workflows: [],
  spend: 0,
});

const board: BoardData = {
  tasks: [],
  drafts: [],
  activeRuns: [],
  questions: [],
  lastRunByTask: {},
  prsByTask: {},
  subtaskCounts: {},
  commentCounts: {},
  openUpdateCounts: {},
  mergeAllJob: null,
  depsByTask: {},
  planDocByTask: {},
  leads: [],
};

function renderBoard(flags: Partial<ProjectDetail['project']>) {
  const patches: unknown[] = [];
  const fetchMock = vi.fn(async (url: string, opts: { method?: string; body?: string } = {}) => {
    const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
    if (url === '/api/projects/7/board') return json(board);
    if (url === '/api/projects/7' && opts.method === 'PATCH') {
      patches.push(JSON.parse(opts.body ?? '{}'));
      return json({ ok: true });
    }
    throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/projects/7/board']}>
        <Routes>
          <Route path="/projects/:projectId" element={<Outlet context={projectOf(flags)} />}>
            <Route path="board" element={<Board />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return patches;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Board - the run control', () => {
  it('shows the project on Paused, Auto-run or Autopilot', async () => {
    renderBoard({ auto_run: true, autopilot: true });
    await screen.findByRole('radiogroup', { name: 'Run mode' });
    expect(screen.getByRole('radio', { name: 'Autopilot' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('radio', { name: 'Auto-run' })).toHaveAttribute('aria-checked', 'false');
    expect(screen.getByRole('radio', { name: 'Paused' })).toHaveAttribute('aria-checked', 'false');
  });

  it('PATCHes Autopilot on with auto-run, and Auto-run without Autopilot, from Paused', async () => {
    const user = userEvent.setup();
    const patches = renderBoard({ auto_run: false });

    await user.click(await screen.findByRole('radio', { name: 'Autopilot' }));
    await waitFor(() => expect(patches).toHaveLength(1));
    await user.click(screen.getByRole('radio', { name: 'Auto-run' }));
    await waitFor(() => expect(patches).toHaveLength(2));

    expect(patches).toEqual([
      { auto_run: true, autopilot: true },
      { auto_run: true, autopilot: false },
    ]);
  });

  it('PATCHes both flags off when Paused is pressed on an Autopilot project', async () => {
    const user = userEvent.setup();
    const patches = renderBoard({ auto_run: true, autopilot: true });

    await user.click(await screen.findByRole('radio', { name: 'Paused' }));
    await waitFor(() => expect(patches).toHaveLength(1));

    expect(patches).toEqual([{ auto_run: false, autopilot: false }]);
  });

  it('says why when the breaker paused Autopilot', async () => {
    renderBoard({ auto_run: true, autopilot: true, autopilot_paused_reason: 'Three tasks in a row parked.' });
    expect(await screen.findByRole('radio', { name: 'Autopilot paused' })).toHaveAttribute(
      'title',
      expect.stringContaining('Three tasks in a row parked.'),
    );
  });
});
