import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Board from './Board';
import type { BoardData, BoardRun, ProjectDetail, Task } from '../api';

// Task #79: a Ready ticket whose task_deps blocker is not done yet never starts
// through the scheduler's own queue (services/scheduler.ts). Manual "Run now" is a
// deliberate override, so the board must say why the card looks stuck and confirm
// before overriding it, rather than either silently blocking or silently starting.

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
    title: 'Wire the worker',
    description: '',
    status: 'ready',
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

function makeActiveRun(over: Partial<BoardRun> = {}): BoardRun {
  return {
    id: 1,
    task_id: 1,
    workflow_name: 'Feature',
    status: 'running',
    stages: [],
    stage_index: 0,
    cost_usd: 0,
    started_at: new Date().toISOString(),
    last_line: '',
    repo_id: 1,
    repo_name: 'repo',
    scope: 'repo',
    parked: false,
    ...over,
  };
}

function installFetchMock(
  tasks: Task[],
  depsByTask: BoardData['depsByTask'] = {},
  subtaskCounts: BoardData['subtaskCounts'] = {},
  activeRuns: BoardData['activeRuns'] = [],
) {
  const board: BoardData = {
    tasks,
    drafts: [],
    activeRuns,
    questions: [],
    lastRunByTask: {},
    prsByTask: {},
    subtaskCounts,
    commentCounts: {},
    openUpdateCounts: {},
    mergeAllJob: null,
    depsByTask,
    planDocByTask: {},
    leads: [],
  };
  const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    if (url === '/api/projects/7/board') return json(board);
    if (/^\/api\/tasks\/\d+\/start$/.test(url) && (opts.method ?? 'GET') === 'POST') return json({ ok: true });
    if (/^\/api\/tasks\/\d+\/finish$/.test(url) && (opts.method ?? 'GET') === 'POST') return json({ ok: true });
    // The umbrella card's expand list opens a child the same way any other row
    // does (onOpenTask), which is TaskModal's own GET - answered here with a
    // minimal detail built from the same fixture task, so the dialog it opens
    // shows the child it was asked for.
    const taskMatch = /^\/api\/tasks\/(\d+)$/.exec(url);
    if (taskMatch && (opts.method ?? 'GET') === 'GET') {
      const t = tasks.find(x => x.id === Number(taskMatch[1]));
      if (t) {
        return json({
          task: t,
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
        });
      }
    }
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

const startCalls = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls.filter(([url, opts]: any) => /\/start$/.test(url) && opts?.method === 'POST');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Board - task_deps blockers', () => {
  it('shows a "Blocked by" badge naming the unfinished sibling, and none when there is no blocker', async () => {
    installFetchMock(
      [makeTask({ id: 1, title: 'Wire the worker' }), makeTask({ id: 2, title: 'Add the queue table' })],
      { 1: [{ id: 2, task_number: 2, title: 'Add the queue table' }] },
    );
    renderBoard();

    const badge = await screen.findByTitle('Waits for Add the queue table');
    expect(badge).toHaveTextContent('Blocked by');
    // The blocker's own row has no badge of its own.
    expect(screen.getByText('Add the queue table').closest('div')).not.toHaveTextContent('Blocked by');
  });

  it('names every extra blocker with a "+N" tally beyond the first', async () => {
    installFetchMock([makeTask({ id: 1 })], {
      1: [
        { id: 2, task_number: 2, title: 'Add the queue table' },
        { id: 3, task_number: 3, title: 'Wire the schema' },
      ],
    });
    renderBoard();

    expect(await screen.findByTitle(/Waits for Add the queue table, Wire the schema/)).toHaveTextContent('+1');
  });

  it('warns before a manual start on a blocked task, and does not start it once the warning is dismissed', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock([makeTask({ id: 1 })], {
      1: [{ id: 2, task_number: 2, title: 'Add the queue table' }],
    });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderBoard();

    await user.click(await screen.findByTitle('Run now'));

    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('waits for Add the queue table'));
    expect(startCalls(fetchMock)).toHaveLength(0);
  });

  it('starts a blocked task anyway once the warning is confirmed', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock([makeTask({ id: 1 })], {
      1: [{ id: 2, task_number: 2, title: 'Add the queue table' }],
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderBoard();

    await user.click(await screen.findByTitle('Run now'));

    await waitFor(() => expect(startCalls(fetchMock)).toHaveLength(1));
  });

  it('starts a task with no blockers immediately, without asking for confirmation', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock([makeTask({ id: 1 })]);
    const confirmSpy = vi.spyOn(window, 'confirm');
    renderBoard();

    await user.click(await screen.findByTitle('Run now'));

    expect(confirmSpy).not.toHaveBeenCalled();
    await waitFor(() => expect(startCalls(fetchMock)).toHaveLength(1));
  });
});

// Product tasks plan, Phase 5b: a task with subtasks is an umbrella - its status
// already mirrors theirs (services/tasks.ts triggers), so it never offers Run, and
// shows the aggregate plus, one click away, every child instead. subtaskCounts
// keyed by parent id is what marks a task as an umbrella; the children themselves
// keep appearing in their own columns exactly as they do today.
describe('Board - umbrella cards', () => {
  const umbrellaTasks = [
    makeTask({ id: 1, title: 'Ship background jobs', status: 'ready', parent_id: null }),
    makeTask({ id: 2, title: 'Add the schema', status: 'done', parent_id: 1 }),
    makeTask({ id: 3, title: 'Wire the queue', status: 'running', parent_id: 1 }),
    makeTask({ id: 4, title: 'Unrelated ready task', status: 'ready', parent_id: null }),
  ];

  it('shows the aggregate count and an Umbrella tag, and offers no play button of its own', async () => {
    installFetchMock(umbrellaTasks, {}, { 1: { total: 2, done: 1 } });
    renderBoard();

    expect(await screen.findByText('1 of 2 done')).toBeInTheDocument();
    expect(screen.getByText('Umbrella')).toBeInTheDocument();
    // Only the one unrelated ready task offers Run - the umbrella card does not.
    expect(screen.getAllByTitle('Run now')).toHaveLength(1);
  });

  it('starts collapsed, and expands to list its children without adding a play button for them', async () => {
    const user = userEvent.setup();
    installFetchMock(umbrellaTasks, {}, { 1: { total: 2, done: 1 } });
    renderBoard();
    await screen.findByText('1 of 2 done');

    expect(screen.queryByText('Add the schema')).not.toBeInTheDocument();
    expect(screen.queryByText('Wire the queue')).not.toBeInTheDocument();

    await user.click(screen.getByTitle('Expand subtasks'));

    expect(screen.getByText('Add the schema')).toBeInTheDocument();
    expect(screen.getByText('Wire the queue')).toBeInTheDocument();
    expect(screen.getAllByTitle('Run now')).toHaveLength(1);

    await user.click(screen.getByTitle('Collapse subtasks'));
    expect(screen.queryByText('Add the schema')).not.toBeInTheDocument();
  });

  it('opens a child in its own ticket when its expanded row is clicked', async () => {
    const user = userEvent.setup();
    installFetchMock(umbrellaTasks, {}, { 1: { total: 2, done: 1 } });
    renderBoard();
    await screen.findByText('1 of 2 done');

    await user.click(screen.getByTitle('Expand subtasks'));
    await user.click(screen.getByText('Add the schema'));

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('Add the schema');
  });
});

// An umbrella's status is derived from its children (services/tasks.ts triggers),
// so it goes to 'running' the moment one of them does and to 'review' once every
// child is review or done - landing it in the console and review zones exactly as
// any other task's status would. Neither zone's plain row fits it (a running row
// expects a run strip of its own, a review row a PR or diff of its own), so both
// render the same UmbrellaCard the plan columns do, with a zone-specific line.
describe('Board - umbrella cards in the console and review zones', () => {
  const runningUmbrella = [
    makeTask({ id: 1, title: 'Ship background jobs', status: 'running', parent_id: null }),
    makeTask({ id: 2, title: 'Add the schema', status: 'done', parent_id: 1 }),
    makeTask({ id: 3, title: 'Wire the queue', status: 'running', parent_id: 1 }),
  ];

  it('shows the console card naming the children running right now, with no cancel button', async () => {
    installFetchMock(runningUmbrella, {}, { 1: { total: 2, done: 1 } });
    renderBoard();

    expect(await screen.findByText('1 of 2 done')).toBeInTheDocument();
    expect(screen.getByText('Running: Wire the queue')).toBeInTheDocument();
    // A run strip's own cancel button, which this card does not have.
    expect(screen.queryByTitle('Cancel run')).not.toBeInTheDocument();
  });

  it('names a child waiting on a person instead, once it is the one holding things up', async () => {
    installFetchMock(
      [
        makeTask({ id: 1, title: 'Ship background jobs', status: 'running', parent_id: null }),
        makeTask({ id: 2, title: 'Add the schema', status: 'done', parent_id: 1 }),
        makeTask({ id: 3, title: 'Wire the queue', status: 'waiting', parent_id: 1 }),
      ],
      {},
      { 1: { total: 2, done: 1 } },
    );
    renderBoard();

    expect(await screen.findByText('1 of 2 done')).toBeInTheDocument();
    expect(screen.getByText('Waiting on a person: Wire the queue')).toBeInTheDocument();
  });

  it('expands to list its children from the console zone, the same as from Plan', async () => {
    const user = userEvent.setup();
    installFetchMock(runningUmbrella, {}, { 1: { total: 2, done: 1 } });
    renderBoard();
    await screen.findByText('1 of 2 done');

    expect(screen.queryByText('Add the schema')).not.toBeInTheDocument();

    await user.click(screen.getByTitle('Expand subtasks'));

    expect(screen.getByText('Add the schema')).toBeInTheDocument();
    // Exact text: the console subtitle above already contains this title inside
    // a longer "Running: ..." line, which this must not be confused with.
    expect(screen.getByText('Wire the queue')).toBeInTheDocument();
  });

  it('shows the review card with the review line and marks it done through the same handler as an ordinary row', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock(
      [
        makeTask({ id: 1, title: 'Ship background jobs', status: 'review', parent_id: null }),
        makeTask({ id: 2, title: 'Add the schema', status: 'done', parent_id: 1 }),
        makeTask({ id: 3, title: 'Wire the queue', status: 'review', parent_id: 1 }),
      ],
      {},
      { 1: { total: 2, done: 1 } },
    );
    renderBoard();

    expect(await screen.findByText('All subtasks are in review or done')).toBeInTheDocument();

    await user.click(screen.getByTitle('Mark this task done'));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]: any) => url === '/api/tasks/1/finish');
      expect(call && JSON.parse(call[1].body)).toEqual({ action: 'approve' });
    });
  });
});

// Bug: a lead parked at a repository block still reads status 'running', so
// the HUD's "N/M running" badge counted it as one of the project's
// concurrency slots in use even though no agent was doing anything for it.
describe('Board - running badge', () => {
  it('counts only non-parked runs toward the concurrency badge', async () => {
    installFetchMock([makeTask({ id: 1 })], {}, {}, [
      makeActiveRun({ id: 11, task_id: 1, parked: false }),
      makeActiveRun({ id: 12, task_id: 1, parked: true, scope: 'project', repo_id: null, repo_name: null }),
    ]);
    renderBoard();

    expect(await screen.findByText(/1\/2 running/)).toBeInTheDocument();
  });
});
