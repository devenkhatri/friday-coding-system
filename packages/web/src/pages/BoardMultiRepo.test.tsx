import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Board from './Board';
import TaskModal from './TaskModal';
import type { BoardData, ProjectDetail, Repo, Task, TaskDetail } from '../api';

// A ticket attached to two repositories starts two runs, not one - each in its own
// worktree, on its own branch, ending in its own PR. Nothing on the way to the Run
// button said so, so the pair that came back read as one task accidentally created
// twice, and two agents worked the same ticket in parallel. Both start paths now
// say the number first.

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

function makeTask(over: Partial<Task> = {}): Task {
  return {
    effort_level: 'standard',
    autopilot: false,
    id: 1,
    project_id: 7,
    parent_id: null,
    title: 'Build the API and integrate the frontend',
    description: '',
    status: 'ready',
    priority: 'P2',
    assignee_id: null,
    workflow_id: 20,
    repo_ids: [1, 2],
    due_date: null,
    position: 1000,
    label_ids: [],
    created_at: new Date().toISOString(),
    updated_at: null,
    ...over,
  };
}

const startCalls = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls.filter(([url, opts]: any) => /\/start$/.test(url) && opts?.method === 'POST');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ---------- the board's Run now button ----------

function installBoardFetch(tasks: Task[]) {
  const board: BoardData = {
    tasks,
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
  const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    if (url === '/api/projects/7/board') return json(board);
    if (/^\/api\/tasks\/\d+\/start$/.test(url) && (opts.method ?? 'GET') === 'POST') return json({ ok: true });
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

describe('Board - starting a task attached to several repositories', () => {
  it('says how many runs will start and names the repositories, and starts nothing when called off', async () => {
    const user = userEvent.setup();
    const fetchMock = installBoardFetch([makeTask()]);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderBoard();

    await user.click(await screen.findByTitle('Run now'));

    const warning = confirmSpy.mock.calls[0][0] as string;
    // The count is the point: a reader who skims still sees "2 repositories".
    expect(warning).toContain('2 repositories');
    expect(warning).toContain('nvocc-backend, nvocc-frontend');
    // And what makes it costly rather than merely surprising.
    expect(warning).toMatch(/own run, branch, and pull request/);
    expect(startCalls(fetchMock)).toHaveLength(0);
  });

  it('starts the task once the warning is accepted', async () => {
    const user = userEvent.setup();
    const fetchMock = installBoardFetch([makeTask()]);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderBoard();

    await user.click(await screen.findByTitle('Run now'));

    await waitFor(() => expect(startCalls(fetchMock)).toHaveLength(1));
  });

  it('does not ask at all for a single-repo task', async () => {
    const user = userEvent.setup();
    const fetchMock = installBoardFetch([makeTask({ repo_ids: [1] })]);
    const confirmSpy = vi.spyOn(window, 'confirm');
    renderBoard();

    await user.click(await screen.findByTitle('Run now'));

    expect(confirmSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(startCalls(fetchMock)).toHaveLength(1));
  });

  it('still counts a repository that has been deleted out from under the task', async () => {
    const user = userEvent.setup();
    installBoardFetch([makeTask({ repo_ids: [1, 99] })]);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderBoard();

    await user.click(await screen.findByTitle('Run now'));

    // The run is started from task_repos, so a missing repo row still gets one.
    // Warning about "1 repository" there would be the same silent surprise, one repo down.
    const warning = confirmSpy.mock.calls[0][0] as string;
    expect(warning).toContain('2 repositories');
    expect(warning).toContain('repo #99');
  });
});

// ---------- the ticket's own Run button ----------

function makeTaskDetail(over: Partial<TaskDetail['task']> = {}): TaskDetail {
  return {
    task: {
      effort_level: 'standard',
      autopilot: false,
      id: 42,
      project_id: 7,
      parent_id: null,
      title: 'Build the API and integrate the frontend',
      description: 'Do the work.',
      status: 'ready',
      priority: 'P2',
      assignee_id: null,
      workflow_id: 20,
      repo_ids: [1, 2],
      due_date: null,
      position: 0,
      label_ids: [],
      created_at: '2026-08-28T00:00:00.000Z',
      updated_at: null,
      spec_version: 1,
      ...over,
    },
    parent: null,
    subtasks: [],
    comments: [],
    questions: [],
    activity: [],
    runs: [],
    followups: [],
    updates: [],
    activeRun: null,
    blockers: [],
    blocking: [],
    target: 'code',
  };
}

function renderModal(detail: TaskDetail) {
  const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    if (url === '/api/tasks/42') return json(detail);
    if (url === '/api/tasks/42/start' && (opts.method ?? 'GET') === 'POST') return json({ ok: true });
    return json({}, 404);
  });
  vi.stubGlobal('fetch', fetchMock);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <TaskModal taskId={42} project={project} onClose={() => {}} onOpenTask={() => {}} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return fetchMock;
}

describe('TaskModal - starting a task attached to several repositories', () => {
  it('warns before starting, and starts nothing when called off', async () => {
    const user = userEvent.setup();
    const fetchMock = renderModal(makeTaskDetail());
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);

    await user.click(await screen.findByRole('button', { name: /Start working/ }));

    expect(confirmSpy.mock.calls[0][0]).toContain('2 repositories');
    expect(startCalls(fetchMock)).toHaveLength(0);
  });

  it('does not ask for a single-repo task', async () => {
    const user = userEvent.setup();
    const fetchMock = renderModal(makeTaskDetail({ repo_ids: [1] }));
    const confirmSpy = vi.spyOn(window, 'confirm');

    await user.click(await screen.findByRole('button', { name: /Start working/ }));

    expect(confirmSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(startCalls(fetchMock)).toHaveLength(1));
  });
});
