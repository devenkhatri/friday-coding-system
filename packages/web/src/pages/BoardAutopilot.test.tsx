import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Board from './Board';
import type { BoardData, BoardQuestion, BoardRun, ProjectDetail, Repo, Task } from '../api';

// Task #122: the board's "needs an answer" badge, the Console zone's alert dot
// and the run strip's "Needs you" header are the main board's three summons.
// A question the counter agent is deciding on Autopilot is Friday's for now,
// so none of the three may fire for it; the moment the agent parks it, all
// three do, exactly as for any other open question.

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
  repos: [repo(1, 'web')],
  labels: [],
  members: [],
  workflows: [{ id: 20, name: 'Feature', description: '', source: 'builtin' }],
  spend: 0,
};

const task: Task = {
  effort_level: 'standard',
  autopilot: true,
  id: 1,
  project_id: 7,
  parent_id: null,
  title: 'Add the dropdown',
  description: '',
  status: 'waiting',
  priority: 'P2',
  assignee_id: null,
  workflow_id: 20,
  repo_ids: [1],
  due_date: null,
  position: 1000,
  label_ids: [],
  created_at: new Date().toISOString(),
  updated_at: null,
  task_number: 1,
};

const run: BoardRun = {
  id: 11,
  task_id: 1,
  workflow_name: 'Feature',
  status: 'waiting',
  stages: [
    {
      id: 'plan',
      title: 'Plan',
      status: 'waiting',
      summary: 'Planned the dropdown.',
      session_id: null,
      attempts: 0,
      model: 'opus',
    },
  ],
  stage_index: 0,
  cost_usd: 0,
  started_at: new Date().toISOString(),
  last_line: '',
  repo_id: 1,
  repo_name: 'web',
  scope: 'repo',
  parked: false,
};

const question = (deciding: boolean): BoardQuestion => ({
  id: 9,
  task_id: 1,
  run_id: 11,
  question: 'Review the "Plan" stage output.',
  options: ['Approve and continue', 'Request changes (add a note)', 'Abort run'],
  context: 'Gate on stage "Plan"',
  kind: 'gate',
  stage_id: 'plan',
  created_at: new Date().toISOString(),
  deciding,
});

function installBoardFetch(questions: BoardQuestion[]) {
  const board: BoardData = {
    tasks: [task],
    drafts: [],
    activeRuns: [run],
    questions,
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
    if (url.startsWith('/api/runs/') && url.endsWith('/events')) return json([]);
    throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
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

describe('Board - a question the counter agent is deciding on Autopilot', () => {
  it('shows the strip as Friday deciding, and neither the badge nor the alert dot summons a person', async () => {
    installBoardFetch([question(true)]);
    renderBoard();

    expect(await screen.findByText(/Friday is deciding ·/)).toBeInTheDocument();
    expect(screen.queryByText(/Needs you/)).not.toBeInTheDocument();
    expect(screen.queryByText(/needs? an answer/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve and continue' })).not.toBeInTheDocument();
    // The Console zone's tab (shown below xl) carries a pulsing dot only while
    // someone is needed; it is the one element on the page with that class.
    expect(document.querySelector('.bg-warn.pulse-dot')).toBeNull();
  });

  it('summons the person on every surface once the agent has parked it', async () => {
    installBoardFetch([question(false)]);
    renderBoard();

    expect(await screen.findByText(/Needs you ·/)).toBeInTheDocument();
    expect(screen.getByText('1 needs an answer')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approve and continue' })).toBeInTheDocument();
    expect(document.querySelector('.bg-warn.pulse-dot')).not.toBeNull();
  });
});

// docs/autopilot-plan.md, Chunk G2: the exceptions queue. The toolbar counts the
// tasks Autopilot parked or held, pressing it filters the board to them, and each
// card says why in one line.
describe('Board - the "N need you" queue', () => {
  const other: Task = { ...task, id: 2, title: 'Rename the label', status: 'ready', task_number: 2 };

  function installQueueFetch(needsYouId = '1') {
    const board: BoardData = {
      tasks: [task, other],
      drafts: [],
      activeRuns: [run],
      questions: [question(false)],
      lastRunByTask: {},
      prsByTask: {},
      subtaskCounts: {},
      commentCounts: {},
      openUpdateCounts: {},
      mergeAllJob: null,
      depsByTask: {},
      planDocByTask: {},
      leads: [],
      needYou: { count: 1, tasks: { [needsYouId]: { kind: 'decision', why: 'Parked: two readings of the ticket.' } } },
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
        if (url === '/api/projects/7/board') return json(board);
        if (url.startsWith('/api/runs/') && url.endsWith('/events')) return json([]);
        throw new Error(`unhandled fetch: ${url}`);
      }),
    );
  }

  it('counts the parked task, says why on its card, and filters the board when pressed', async () => {
    const user = userEvent.setup();
    installQueueFetch();
    renderBoard();

    const badge = await screen.findByRole('button', { name: /1 needs you/ });
    expect(screen.getByRole('note')).toHaveTextContent('Parked: two readings of the ticket.');
    expect(screen.getByText('Rename the label')).toBeInTheDocument();

    await user.click(badge);
    expect(badge).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByText('Rename the label')).not.toBeInTheDocument();
    expect(screen.getAllByText('Add the dropdown').length).toBeGreaterThan(0);

    await user.click(badge);
    expect(screen.getByText('Rename the label')).toBeInTheDocument();
  });

  it('says why on a Plan card too, not only on the console and review cards', async () => {
    installQueueFetch('2');
    renderBoard();

    await screen.findByText('Rename the label');
    expect(screen.getByRole('note')).toHaveTextContent('Parked: two readings of the ticket.');
  });

  it('keeps the title of a live run in the console while the filter hides its task from the columns', async () => {
    const user = userEvent.setup();
    installQueueFetch('2');
    renderBoard();

    await user.click(await screen.findByRole('button', { name: /1 needs you/ }));
    // Task 1 is running and does not need a person: its run strip still names it.
    expect(screen.getAllByText('Add the dropdown').length).toBeGreaterThan(0);
  });
});
