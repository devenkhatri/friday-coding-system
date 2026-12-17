import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Board from './Board';
import type { BoardData, BoardRun, ProjectDetail, Repo, StageState, Task } from '../api';

// docs/product-tasks-plan.md's grouped run console: a product task in a
// multi-repo project runs as one lead run (scope 'project') plus one child
// run per repository. Before this, the console showed the task twice - once
// as a parked lead saying "Waiting for the repositories", once per child -
// which read as the ticket having been started twice by accident. Now it is
// one LeadCard, and the console's "active" count follows agents at work
// rather than runs in flight.

const repo = (id: number, name: string): Repo => ({
  id,
  project_id: 7,
  name,
  path: `/tmp/${name}`,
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
});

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
  repos: [repo(1, 'nvocc-backend'), repo(2, 'nvocc-frontend')],
  labels: [],
  members: [],
  workflows: [{ id: 20, name: 'Feature', description: '', source: 'builtin' }],
  spend: 0,
};

function makeStage(over: Partial<StageState> = {}): StageState {
  return {
    id: 'implement',
    title: 'Implement',
    status: 'running',
    summary: '',
    session_id: null,
    attempts: 1,
    model: 'opus',
    ...over,
  };
}

function makeTask(over: Partial<Task> = {}): Task {
  return {
    effort_level: 'standard',
    autopilot: false,
    id: 1,
    project_id: 7,
    parent_id: null,
    title: 'Add a company from the topbar switcher',
    description: '',
    status: 'running',
    priority: 'P2',
    assignee_id: null,
    workflow_id: 20,
    repo_ids: [1, 2],
    due_date: null,
    position: 1000,
    label_ids: [],
    created_at: new Date().toISOString(),
    updated_at: null,
    task_number: 1,
    ...over,
  };
}

function makeLeadRun(over: Partial<BoardRun> = {}): BoardRun {
  return {
    id: 100,
    task_id: 1,
    workflow_name: 'Feature',
    status: 'running',
    stages: [makeStage({ id: 'scope', title: 'Scope', status: 'done' }), makeStage({ status: 'running' })],
    stage_index: 1,
    cost_usd: 0,
    started_at: new Date().toISOString(),
    last_line: '',
    repo_id: null,
    repo_name: null,
    scope: 'project',
    parked: true,
    ...over,
  };
}

function makeChildRun(over: Partial<BoardRun> = {}): BoardRun {
  return {
    id: 101,
    task_id: 1,
    workflow_name: 'Feature',
    status: 'running',
    stages: [makeStage({ id: 'implement', title: 'Implement', status: 'running' })],
    stage_index: 0,
    cost_usd: 0,
    started_at: new Date().toISOString(),
    last_line: '> Bash sed -n "80,100p" src/file.ts',
    repo_id: 1,
    repo_name: 'nvocc-backend',
    scope: 'repo',
    parked: false,
    ...over,
  };
}

function emptyBoard(over: Partial<BoardData> = {}): BoardData {
  return {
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
    ...over,
  };
}

function installBoardFetch(board: BoardData) {
  const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    if (url === '/api/projects/7/board') return json(board);
    if (/^\/api\/runs\/\d+\/cancel$/.test(url) && (opts.method ?? 'GET') === 'POST') return json({ ok: true });
    throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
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
});

describe('Board - the grouped run console', () => {
  it('shows one card for the task, counts it once, and cancels the lead run', async () => {
    const user = userEvent.setup();
    const task = makeTask();
    const lead = makeLeadRun();
    const child = makeChildRun();
    const fetchMock = installBoardFetch(
      emptyBoard({
        tasks: [task],
        activeRuns: [lead, child],
        leads: [
          {
            run_id: lead.id,
            task_id: task.id,
            repos: [
              {
                repo_id: 1,
                repo_name: 'nvocc-backend',
                state: 'running',
                run_id: child.id,
                pr_url: null,
                waiting_on: [],
              },
              {
                repo_id: 2,
                repo_name: 'nvocc-frontend',
                state: 'queued',
                run_id: null,
                pr_url: null,
                waiting_on: ['nvocc-backend'],
              },
            ],
          },
        ],
      }),
    );
    renderBoard();

    // The title appears once, not once per run.
    expect(await screen.findAllByText(task.title)).toHaveLength(1);
    expect(screen.getByText('1 active')).toBeInTheDocument();
    // The lead is parked, so only the child counts as an agent at work.
    expect(screen.getByText('● 1/2 running')).toBeInTheDocument();

    await user.click(screen.getByTitle('Cancel task run'));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/runs/${lead.id}/cancel`,
        expect.objectContaining({ method: 'POST' }),
      ),
    );
  });

  it('still renders a plain strip for a single-repo task with no lead', async () => {
    const task = makeTask({ repo_ids: [1], id: 2, task_number: 2 });
    const run = makeChildRun({ id: 200, task_id: 2, scope: 'repo' });
    installBoardFetch(emptyBoard({ tasks: [task], activeRuns: [run], leads: [] }));
    renderBoard();

    expect(await screen.findAllByText(task.title)).toHaveLength(1);
    // A lone strip has its own cancel button titled "Cancel run", not "Cancel task run".
    expect(screen.getByTitle('Cancel run')).toBeInTheDocument();
  });
});
