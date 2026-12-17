import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Board from './Board';
import type { BoardData, BulkMergeJob, ProjectDetail, Task } from '../api';

// The Review column's "Merge All" button: it merges every Review task's PR in
// board order, resolving conflicts along the way. Covers the button itself,
// its confirmation prompt, the live/finished progress panel, and dismissing it.

const project: ProjectDetail = {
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
  },
  repos: [
    {
      id: 1,
      project_id: 7,
      name: 'web',
      path: '/tmp/web',
      default_branch: 'main',
      has_remote: 0,
      full_name: null,
      clone_url: null,
      source: 'local',
      is_reference: 0,
      last_synced_at: null,
      role: null,
      role_source: 'proposed',
      consumes: [],
    },
  ],
  labels: [],
  members: [],
  workflows: [{ id: 20, name: 'Feature', description: '', source: 'builtin' }],
  spend: 0,
};

function makeTask(over: Partial<Task> = {}): Task {
  return {
    effort_level: 'standard',
    autopilot: false,
    id: 1,
    project_id: 7,
    parent_id: null,
    title: 'Fix the login loop',
    description: 'the original spec',
    status: 'review',
    priority: 'P2',
    assignee_id: null,
    workflow_id: 20,
    repo_ids: [1],
    due_date: null,
    position: 1000,
    label_ids: [],
    created_at: new Date().toISOString(),
    updated_at: null,
    ...over,
  };
}

function installFetchMock(opts: { tasks: Task[]; mergeAllJob?: BulkMergeJob | null }) {
  const board: BoardData = {
    tasks: opts.tasks,
    drafts: [],
    activeRuns: [],
    questions: [],
    lastRunByTask: {},
    prsByTask: {},
    subtaskCounts: {},
    commentCounts: {},
    openUpdateCounts: {},
    depsByTask: {},
    planDocByTask: {},
    leads: [],
    mergeAllJob: opts.mergeAllJob ?? null,
  };
  const fetchMock = vi.fn(async (url: string, init: any = {}) => {
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    const method = init.method ?? 'GET';
    if (url === '/api/projects/7/board') return json(board);
    if (url === '/api/projects/7/merge-all' && method === 'POST') {
      return json({ status: 'running', items: [], started_at: new Date().toISOString(), finished_at: null });
    }
    throw new Error(`unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderBoard() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/projects/7/board']}>
        <Routes>
          <Route path="/projects/:projectId" element={<Outlet context={project} />}>
            <Route path="board" element={<Board />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Board - Merge All', () => {
  it('is hidden when the Review column is empty', async () => {
    installFetchMock({ tasks: [] });
    renderBoard();

    await screen.findByText('Inbox zero.');
    expect(screen.queryByRole('button', { name: /Merge all/ })).not.toBeInTheDocument();
  });

  it('confirms before calling the API, naming how many PRs will merge and scoping the request to them', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const fetchMock = installFetchMock({
      tasks: [makeTask({ id: 1, title: 'First' }), makeTask({ id: 2, title: 'Second' })],
    });
    renderBoard();

    await user.click(await screen.findByRole('button', { name: /Merge all/ }));

    expect(window.confirm).toHaveBeenCalledWith('Merge all 2 pull requests from Review, one at a time?');
    await vi.waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([u, i]: any) => u === '/api/projects/7/merge-all' && i?.method === 'POST',
      );
      expect(call).toBeTruthy();
      expect(JSON.parse(call![1].body)).toEqual({ task_ids: [1, 2] });
    });
  });

  it('makes no request when the confirmation is declined', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const fetchMock = installFetchMock({ tasks: [makeTask()] });
    renderBoard();

    await user.click(await screen.findByRole('button', { name: /Merge all/ }));

    expect(window.confirm).toHaveBeenCalled();
    expect(fetchMock.mock.calls.some(([u]: any) => u === '/api/projects/7/merge-all')).toBe(false);
  });

  it('shows live per-task progress and disables the button while a run is going', async () => {
    const job: BulkMergeJob = {
      status: 'running',
      started_at: new Date().toISOString(),
      finished_at: null,
      items: [
        { task_id: 1, title: 'First', status: 'merged', error: null },
        { task_id: 2, title: 'Second', status: 'resolving', error: null },
        { task_id: 3, title: 'Third', status: 'pending', error: null },
      ],
    };
    installFetchMock({
      tasks: [
        makeTask({ id: 1, title: 'First' }),
        makeTask({ id: 2, title: 'Second' }),
        makeTask({ id: 3, title: 'Third' }),
      ],
      mergeAllJob: job,
    });
    renderBoard();

    expect(await screen.findByText('Merging Review PRs, one at a time...')).toBeInTheDocument();
    expect(screen.getByText('resolving conflict')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Merge all/ })).toBeDisabled();
  });

  it('shows a finished summary with failure reasons, and dismissing hides it', async () => {
    const user = userEvent.setup();
    const job: BulkMergeJob = {
      status: 'done',
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      items: [
        { task_id: 1, title: 'First', status: 'merged', error: null },
        { task_id: 2, title: 'Second', status: 'failed', error: 'required status check has not succeeded' },
      ],
    };
    installFetchMock({
      tasks: [makeTask({ id: 1, title: 'First' }), makeTask({ id: 2, title: 'Second' })],
      mergeAllJob: job,
    });
    renderBoard();

    expect(await screen.findByText('Merge all done: 1 merged, 1 failed')).toBeInTheDocument();
    expect(screen.getByText('required status check has not succeeded')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Merge all/ })).toBeEnabled();

    await user.click(screen.getByTitle('Dismiss'));

    expect(screen.queryByText('Merge all done: 1 merged, 1 failed')).not.toBeInTheDocument();
  });
});
