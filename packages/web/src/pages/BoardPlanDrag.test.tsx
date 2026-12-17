import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Board from './Board';
import type { BoardData, ProjectDetail, Task } from '../api';

// Task #127: dragging a Backlog card into Up Next on the Plan column with
// auto-run on. The drop is wired on the Up Next block itself, so what a
// person sees as "Up Next" - everything above the ready line, the line
// included - and what actually accepts a drop are not the same area. The two
// controls pin down the paths that work; the other two are the bug.

const project: ProjectDetail = {
  project: {
    id: 7,
    name: 'Smoke',
    role: 'admin',
    auto_run: true,
    max_concurrent: 2,
    max_run_cost: 0,
    auto_approve_plans: false,
    path: '/tmp/smoke',
    prefix: null,
    default_repo_id: null,
    github_account: null,
  },
  repos: [],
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
    title: 'A real ticket',
    description: '',
    status: 'backlog',
    priority: 'P2',
    assignee_id: null,
    workflow_id: 20,
    repo_ids: [],
    due_date: null,
    position: 1000,
    label_ids: [],
    created_at: new Date().toISOString(),
    updated_at: null,
    spec_version: 1,
    ...over,
  };
}

function installFetchMock(tasks: Task[], subtaskCounts: BoardData['subtaskCounts'] = {}) {
  const board: BoardData = {
    tasks,
    drafts: [],
    activeRuns: [],
    questions: [],
    lastRunByTask: {},
    prsByTask: {},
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
    if (url.startsWith('/api/tasks/') && opts.method === 'PATCH') return json({});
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

// jsdom has no drag machinery: dataTransfer is a stub and the handlers on the
// element under the pointer decide where the card lands, exactly as in the
// browser.
const dataTransfer = () => ({ setData: vi.fn(), getData: vi.fn(), effectAllowed: '', dropEffect: '' });

const patchFor = (fetchMock: ReturnType<typeof installFetchMock>, id: number) => {
  const call = fetchMock.mock.calls.find(c => c[0] === `/api/tasks/${id}` && c[1]?.method === 'PATCH');
  return call ? (JSON.parse(call[1].body) as { status: string; position: number }) : null;
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Board - dragging a Backlog card into Up Next (auto-run on)', () => {
  it('control: dropped on the Up Next hint text, the card is queued as ready', async () => {
    const fetchMock = installFetchMock([makeTask({ id: 2, title: 'Backlog card', status: 'backlog', position: 500 })]);
    renderBoard();

    const card = (await screen.findByText('Backlog card')).closest('[draggable="true"]') as HTMLElement;
    const hint = screen.getByText('Drag tasks here to queue them.');
    const dt = dataTransfer();
    fireEvent.dragStart(card, { dataTransfer: dt });
    fireEvent.dragOver(hint, { dataTransfer: dt });
    fireEvent.drop(hint, { dataTransfer: dt });

    await waitFor(() => expect(patchFor(fetchMock, 2)).not.toBeNull());
    expect(patchFor(fetchMock, 2)?.status).toBe('ready');
  });

  // The dashed "ready line" is what separates Up Next from Backlog on screen,
  // so it is the natural place to let go of a card being pulled up; with Up
  // Next empty the block above it is two short text lines tall. Today the
  // line and the gap above it belong to neither block and a drop there is
  // silently ignored.
  it('dropped on the ready line, the card is queued as ready', async () => {
    const fetchMock = installFetchMock([makeTask({ id: 2, title: 'Backlog card', status: 'backlog', position: 500 })]);
    renderBoard();

    const card = (await screen.findByText('Backlog card')).closest('[draggable="true"]') as HTMLElement;
    const readyLine = screen.getByText('ready line');
    const dt = dataTransfer();
    fireEvent.dragStart(card, { dataTransfer: dt });
    fireEvent.dragOver(readyLine, { dataTransfer: dt });
    fireEvent.drop(readyLine, { dataTransfer: dt });

    await waitFor(() => expect(patchFor(fetchMock, 2)).not.toBeNull());
    expect(patchFor(fetchMock, 2)?.status).toBe('ready');
  });

  // While the pointer is over the ready line nothing accepts the drop, yet the
  // Backlog block keeps the highlight it got a moment earlier - the board says
  // "this will land in Backlog" about a spot where letting go does nothing.
  it('the Backlog highlight clears once the card is pulled up onto the ready line', async () => {
    installFetchMock([makeTask({ id: 2, title: 'Backlog card', status: 'backlog', position: 500 })]);
    renderBoard();

    const card = (await screen.findByText('Backlog card')).closest('[draggable="true"]') as HTMLElement;
    const backlogBlock = screen.getByText('Backlog').parentElement as HTMLElement;
    const dt = dataTransfer();
    fireEvent.dragStart(card, { dataTransfer: dt });
    fireEvent.dragOver(screen.getByText('Backlog'), { dataTransfer: dt });
    expect(backlogBlock.className).toContain('bg-accent-soft');

    fireEvent.dragOver(screen.getByText('ready line'), { dataTransfer: dt });
    expect(backlogBlock.className).not.toContain('bg-accent-soft');
  });

  // Control: UmbrellaCard wires its drag handlers only for the plan zone, which
  // is its default, so a product task with subtasks drags like a plain row.
  it('control: an umbrella card in Backlog is draggable and can be dropped on Up Next', async () => {
    const fetchMock = installFetchMock(
      [
        makeTask({ id: 3, title: 'Ship the onboarding flow', status: 'backlog', position: 500 }),
        makeTask({ id: 4, title: 'Onboarding step one', status: 'backlog', position: 600, parent_id: 3 }),
      ],
      { 3: { total: 1, done: 0 } },
    );
    renderBoard();

    const title = await screen.findByText('Ship the onboarding flow');
    // The aggregate card, not a plain row: it carries the progress count.
    expect(screen.getByText('0 of 1 done')).toBeInTheDocument();
    const card = title.closest('[draggable="true"]');
    expect(card).not.toBeNull();
    if (!card) return;

    const hint = screen.getByText('Drag tasks here to queue them.');
    const dt = dataTransfer();
    fireEvent.dragStart(card, { dataTransfer: dt });
    fireEvent.dragOver(hint, { dataTransfer: dt });
    fireEvent.drop(hint, { dataTransfer: dt });

    await waitFor(() => expect(patchFor(fetchMock, 3)).not.toBeNull());
    expect(patchFor(fetchMock, 3)?.status).toBe('ready');
  });
});
