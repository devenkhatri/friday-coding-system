import { describe, it, expect, vi, afterEach, beforeAll } from 'vitest';
import { render, screen, cleanup, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Board from './Board';
import { FIX_CONFLICTS_INSTRUCTION, type BoardData, type ProjectDetail, type Task } from '../api';

// Task #45: Done is an archive people read and act on, not a list they scroll.
// It filters (search, sort, date, type), it is big enough to read, and a finished
// task can still be rerun or given one small fix from the row it sits on.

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
    prefix: 'FRI',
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
  workflows: [
    { id: 20, name: 'Feature', description: '', source: 'builtin' },
    { id: 21, name: 'Bugfix', description: '', source: 'builtin' },
  ],
  spend: 0,
};

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

function makeTask(over: Partial<Task> = {}): Task {
  return {
    effort_level: 'standard',
    autopilot: false,
    id: 1,
    project_id: 7,
    parent_id: null,
    title: 'A finished ticket',
    description: '',
    status: 'done',
    priority: 'P2',
    assignee_id: null,
    workflow_id: 20,
    repo_ids: [1],
    due_date: null,
    position: 1000,
    label_ids: [],
    created_at: daysAgo(1),
    updated_at: daysAgo(1),
    spec_version: 1,
    ...over,
  };
}

// Three finished tickets that differ on every axis the dialog filters by, so one
// filter never accidentally proves another.
const DONE: Task[] = [
  makeTask({
    id: 1,
    task_number: 1,
    title: 'CSV export column names',
    description: 'rename total to total_cost',
    workflow_id: 20,
    priority: 'P1',
    updated_at: new Date().toISOString(),
  }),
  makeTask({
    id: 2,
    task_number: 2,
    title: 'Login loop on expired session',
    description: 'send people back to login',
    workflow_id: 21,
    priority: 'P0',
    updated_at: daysAgo(3),
  }),
  makeTask({
    id: 3,
    task_number: 3,
    title: 'Archive page pagination',
    description: 'pages beyond the first were empty',
    workflow_id: 21,
    priority: 'P3',
    updated_at: daysAgo(40),
  }),
];

function installFetchMock(
  tasks: Task[],
  prsByTask: Record<string, string[]> = {},
  subtaskCounts: BoardData['subtaskCounts'] = {},
) {
  const board: BoardData = {
    tasks,
    drafts: [],
    activeRuns: [],
    questions: [],
    lastRunByTask: {},
    prsByTask,
    subtaskCounts,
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
    if (/\/api\/tasks\/\d+\/start$/.test(url)) return json({ run_id: 5 });
    if (/\/api\/tasks\/\d+\/followup$/.test(url)) return json({ queued: false });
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

async function openDone(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await screen.findByTitle('Show finished tasks'));
  return screen.findByRole('dialog');
}

// The dropdowns are Radix listboxes; jsdom has none of the pointer plumbing they
// check for before opening.
async function pick(user: ReturnType<typeof userEvent.setup>, label: string, option: string | RegExp) {
  await user.click(screen.getByRole('combobox', { name: label }));
  await user.click(await screen.findByRole('option', { name: option }));
}

// Which finished tickets the dialog is showing, in the order it shows them.
const titles = (dialog: HTMLElement): string[] => {
  const text = dialog.textContent ?? '';
  return DONE.map(t => t.title)
    .filter(title => text.includes(title))
    .sort((a, b) => text.indexOf(a) - text.indexOf(b));
};

beforeAll(() => {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
  Element.prototype.scrollIntoView = () => {};
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Done dialog - filters', () => {
  it('searches title and description, and clearing restores the whole list', async () => {
    const user = userEvent.setup();
    installFetchMock(DONE);
    renderBoard();
    const dialog = await openDone(user);

    expect(titles(dialog)).toHaveLength(3);

    await user.type(within(dialog).getByLabelText('Search completed tasks'), 'total_cost');
    await waitFor(() => expect(titles(dialog)).toEqual(['CSV export column names']));

    await user.click(within(dialog).getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(titles(dialog)).toHaveLength(3));
  });

  it('filters by type and by date, and combines them with search', async () => {
    const user = userEvent.setup();
    installFetchMock(DONE);
    renderBoard();
    const dialog = await openDone(user);

    await pick(user, 'Filter by type', 'Bugfix');
    await waitFor(() => expect(titles(dialog)).toEqual(['Login loop on expired session', 'Archive page pagination']));

    // AND, not OR: the 40-day-old bugfix drops out once the range narrows.
    await pick(user, 'Filter by date finished', 'Last 7 days');
    await waitFor(() => expect(titles(dialog)).toEqual(['Login loop on expired session']));

    // ...and a search that matches only the other workflow's ticket leaves nothing.
    await user.type(within(dialog).getByLabelText('Search completed tasks'), 'CSV');
    await waitFor(() => expect(within(dialog).getByText(/No finished task matches/)).toBeInTheDocument());

    await user.click(within(dialog).getByRole('button', { name: 'Clear filters' }));
    await waitFor(() => expect(titles(dialog)).toHaveLength(3));
  });

  it('sorts by what was asked for, newest finished first by default', async () => {
    const user = userEvent.setup();
    installFetchMock(DONE);
    renderBoard();
    const dialog = await openDone(user);

    expect(titles(dialog)).toEqual([
      'CSV export column names',
      'Login loop on expired session',
      'Archive page pagination',
    ]);

    await pick(user, 'Sort completed tasks', 'Title A-Z');
    await waitFor(() =>
      expect(titles(dialog)).toEqual([
        'Archive page pagination',
        'CSV export column names',
        'Login loop on expired session',
      ]),
    );

    await pick(user, 'Sort completed tasks', 'Priority');
    await waitFor(() =>
      expect(titles(dialog)).toEqual([
        'Login loop on expired session',
        'CSV export column names',
        'Archive page pagination',
      ]),
    );

    await pick(user, 'Sort completed tasks', /oldest first/);
    await waitFor(() =>
      expect(titles(dialog)).toEqual([
        'Archive page pagination',
        'Login loop on expired session',
        'CSV export column names',
      ]),
    );
  });
});

describe('Done dialog - acting on a finished task', () => {
  it('reruns a finished task from its row', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock(DONE);
    renderBoard();
    const dialog = await openDone(user);

    await user.click(within(dialog).getAllByRole('button', { name: /Rerun/ })[0]);
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url, o]: any) => url === '/api/tasks/1/start' && o.method === 'POST')).toBe(
        true,
      ),
    );
  });

  it('sends a small fix from the row, as the same follow-up the ticket would', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock(DONE);
    renderBoard();
    const dialog = await openDone(user);

    await user.click(within(dialog).getAllByRole('button', { name: /Quick fix/ })[0]);
    await user.type(
      within(dialog).getByLabelText('Quick fix for CSV export column names'),
      'Rename the column to total_cost',
    );
    await user.click(within(dialog).getByRole('button', { name: 'Send' }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]: any) => url === '/api/tasks/1/followup');
      expect(call && JSON.parse(call[1].body)).toEqual({ instruction: 'Rename the column to total_cost' });
    });
  });
});

describe('Fix conflicts', () => {
  // Finished work is not in play, so the conflict button does not belong on it.
  // Undo takes the approval back first, and the review row is where fixing lives.
  it('is not offered on a finished task, even one with a PR', async () => {
    const user = userEvent.setup();
    installFetchMock(DONE, { 2: ['https://github.com/acme/web/pull/12'] });
    renderBoard();
    const dialog = await openDone(user);

    expect(within(dialog).queryByRole('button', { name: /Fix conflicts/ })).not.toBeInTheDocument();
    expect(within(dialog).getAllByRole('button', { name: /Undo/ }).length).toBeGreaterThan(0);
  });

  it('is on the review row of a task whose run opened a PR', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock(
      [makeTask({ id: 9, task_number: 9, title: 'Waiting on review', status: 'review' })],
      { 9: ['https://github.com/acme/web/pull/44'] },
    );
    renderBoard();

    await user.click(await screen.findByRole('button', { name: /Fix conflicts/ }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]: any) => url === '/api/tasks/9/followup');
      expect(call && JSON.parse(call[1].body)).toEqual({ instruction: FIX_CONFLICTS_INSTRUCTION });
    });
  });
});

describe('Undo on a finished task', () => {
  it('takes back the approval so the task lands in review, not back in the queue', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock(DONE, { 2: ['https://github.com/acme/web/pull/12'] });
    renderBoard();
    const dialog = await openDone(user);

    await user.click(within(dialog).getAllByRole('button', { name: /Undo/ })[0]);

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]: any) => String(url).endsWith('/finish'));
      // 'unapprove', not 'reopen': reopen sends work back to Ready to be redone,
      // which is a different decision from un-approving it.
      expect(call && JSON.parse(call[1].body)).toEqual({ action: 'unapprove' });
    });
  });
});

// Product tasks plan, Phase 5b: an umbrella closes exactly like any other task -
// done once its last child is - so its Done row adds only the subtask count;
// everything else (rerun, quick fix, undo) stays whatever an ordinary row offers.
describe('An umbrella on the Done list', () => {
  it('shows its subtask count and nothing else special', async () => {
    const user = userEvent.setup();
    installFetchMock(
      [makeTask({ id: 1, task_number: 1, title: 'Ship background jobs' })],
      {},
      { 1: { total: 3, done: 3 } },
    );
    renderBoard();
    const dialog = await openDone(user);

    expect(within(dialog).getByText('3 subtasks')).toBeInTheDocument();
  });
});
