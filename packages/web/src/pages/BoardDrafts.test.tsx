import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, act, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Board from './Board';
import { emitLive } from '../live';
import type { AiDraft, BoardData, ProjectDetail, RunEvent, Task } from '../api';

// Drafting an AI ticket runs on the server, not in an open request, so the board is
// where it is visible: a row in Plan while it is written, and the same row as the way
// in to the review once it lands. Nothing about it takes the screen.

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

function makeDraft(over: Partial<AiDraft> = {}): AiDraft {
  return {
    id: 3,
    project_id: 7,
    status: 'running',
    from_scratch: true,
    input: {
      title: '',
      description: 'login breaks on expired sessions',
      priority: 'P2',
      workflow_id: 20,
      repo_ids: [1],
      label_ids: [],
    },
    draft: null,
    error: null,
    cost_usd: 0,
    attachment_bucket: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    last_event: null,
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
    title: 'A real ticket',
    description: '',
    status: 'backlog',
    priority: 'P2',
    assignee_id: null,
    workflow_id: 20,
    repo_ids: [1],
    due_date: null,
    position: 1000,
    label_ids: [],
    created_at: new Date().toISOString(),
    updated_at: null,
    spec_version: 1,
    ...over,
  };
}

function installFetchMock(drafts: AiDraft[], tasks: Task[] = []) {
  const board: BoardData = {
    tasks,
    drafts,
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
    if (url.startsWith('/api/task-drafts/')) return json({ ok: true });
    if (url.startsWith('/api/tasks/') && opts.method === 'PATCH') return json({});
    throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderBoard(initialPath = '/projects/7/board', ctx: ProjectDetail = project) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[initialPath]}>
        <Routes>
          <Route path="/projects/:projectId" element={<Outlet context={ctx} />}>
            <Route path="board" element={<Board />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

// The stream reaches the board through live.ts now, not a window CustomEvent, so the
// test pushes an SSE message the way LiveUpdates does.
const emitDraftEvent = (draftId: number, event: RunEvent) =>
  emitLive({ type: 'draft_event', draft_id: draftId, project_id: 7, event });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Board - AI drafts in Plan', () => {
  it('narrates a running draft in place, and leaves the rest of the board usable', async () => {
    installFetchMock([makeDraft({ last_event: { type: 'tool', name: 'Read', detail: 'src/auth.ts' } })]);
    renderBoard();

    // The step the server recorded is on screen straight away, which is what a tab
    // that just reloaded sees - the work is not tied to the press that started it.
    expect(await screen.findByText('Reading src/auth.ts')).toBeInTheDocument();
    expect(screen.getByText('1 drafting')).toBeInTheDocument();
    expect(screen.getByText('login breaks on expired sessions')).toBeInTheDocument();

    // Live steps take over from there.
    act(() => emitDraftEvent(3, { type: 'text', text: 'Checking how sessions expire' }));
    expect(await screen.findByText('Checking how sessions expire')).toBeInTheDocument();
    // Another draft's activity must not land on this row.
    act(() => emitDraftEvent(99, { type: 'tool', name: 'Read', detail: 'src/other.ts' }));
    expect(screen.queryByText('Reading src/other.ts')).not.toBeInTheDocument();

    // Nothing is covering the page: another ticket can be started while this runs.
    expect(screen.getByRole('button', { name: /New task/ })).toBeEnabled();
  });

  // The dialog is a window onto the same draft row, so a draft still being written can
  // be opened and watched rather than only waited out on the board.
  it('opens a draft that is still being written, and narrates it there too', async () => {
    const user = userEvent.setup();
    installFetchMock([makeDraft({ last_event: { type: 'tool', name: 'Read', detail: 'src/auth.ts' } })]);
    renderBoard();

    await user.click(await screen.findByText('login breaks on expired sessions'));

    expect(await screen.findByText('Friday is writing your ticket')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create task' })).not.toBeInTheDocument();
    // The row and the dialog read the one stream, so both move on the next step.
    act(() => emitDraftEvent(3, { type: 'text', text: 'Checking how sessions expire' }));
    expect(await screen.findAllByText('Checking how sessions expire')).toHaveLength(2);
  });

  it('offers a finished draft for review, pre-filled, through the normal form', async () => {
    const user = userEvent.setup();
    installFetchMock([
      makeDraft({
        status: 'ready',
        draft: {
          title: 'Send expired sessions back to login',
          description: 'Improved description',
          priority: 'P0',
          workflow_id: 20,
          repo_ids: [1],
          label_ids: [],
        },
      }),
    ]);
    renderBoard();

    const row = await screen.findByText('Send expired sessions back to login');
    expect(screen.getByText('1 ticket waiting for you')).toBeInTheDocument();
    await user.click(row);

    expect(await screen.findByDisplayValue('Send expired sessions back to login')).toBeInTheDocument();
    // The ticket reads as a document now: the description is rendered, not an editor.
    expect(screen.getByText('Improved description')).toBeInTheDocument();
    // Step 3 of the task-creation plan: the old single Create task button is now
    // Save for later and Start working.
    expect(screen.getByRole('button', { name: 'Save for later' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Start working' })).toBeEnabled();
  });

  // Task #50: the assistant's "open_draft" action lands the browser on the board
  // with the target draft named in the URL, same as "open_task" does with ?task=.
  // The board must pop the review dialog itself - the assistant has no other way
  // to reach into a component it does not render.
  it('opens the review dialog for the draft named in the URL, same as ?task= does for tasks', async () => {
    installFetchMock([
      makeDraft({
        status: 'ready',
        draft: {
          title: 'Send expired sessions back to login',
          description: 'Improved description',
          priority: 'P0',
          workflow_id: 20,
          repo_ids: [1],
          label_ids: [],
        },
      }),
    ]);
    renderBoard('/projects/7/board?draft=3');

    expect(await screen.findByDisplayValue('Send expired sessions back to login')).toBeInTheDocument();
    // The ticket reads as a document now: the description is rendered, not an editor.
    expect(screen.getByText('Improved description')).toBeInTheDocument();
  });

  // A draft is not a ticket yet, so it must never sit among the ones that are.
  it('keeps drafts at the foot of Plan, below every real ticket', async () => {
    installFetchMock(
      [makeDraft()],
      [makeTask({ id: 1, title: 'Queued ticket', status: 'ready' }), makeTask({ id: 2, title: 'Backlog ticket' })],
    );
    renderBoard();

    const draftRow = await screen.findByText('login breaks on expired sessions');
    const backlogRow = screen.getByText('Backlog ticket');
    const readyRow = screen.getByText('Queued ticket');
    const before = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

    expect(before(readyRow, backlogRow)).toBe(true);
    expect(before(backlogRow, draftRow)).toBe(true);
  });

  it('shows why a draft failed and lets it be dismissed', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock([makeDraft({ status: 'error', error: 'the editor failed: boom' })]);
    renderBoard();

    // Step 4 of the task-creation plan: a failed draft's row says to open it to
    // retry, not just what went wrong.
    expect(await screen.findByText('the editor failed: boom. Open it to try again.')).toBeInTheDocument();
    await user.click(screen.getByTitle('Discard this draft'));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(c => c[0] === '/api/task-drafts/3' && c[1]?.method === 'DELETE')).toBe(true),
    );
  });
});

// Step 4 of the task-creation plan: the Ready/Backlog split only means something
// when Auto-run is on (that is the only time anything pulls from Ready), so with
// it off Plan collapses to one list ordered by position alone.
describe('Board - Plan column, single list vs two lists', () => {
  it('auto-run off: one list in position order, no Up next / Backlog headings', async () => {
    installFetchMock(
      [],
      [
        // Positions interleave across statuses on purpose: a status-grouped
        // rendering would put both ready tasks first, a position-only one would not.
        makeTask({ id: 1, title: 'Ready, later', status: 'ready', position: 300 }),
        makeTask({ id: 2, title: 'Backlog, first', status: 'backlog', position: 50 }),
        makeTask({ id: 3, title: 'Ready, first', status: 'ready', position: 100 }),
      ],
    );
    renderBoard();

    const first = await screen.findByText('Backlog, first');
    const second = screen.getByText('Ready, first');
    const third = screen.getByText('Ready, later');
    const before = (a: Element, b: Element) => !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    expect(before(first, second)).toBe(true);
    expect(before(second, third)).toBe(true);

    expect(screen.queryByText('Up next')).not.toBeInTheDocument();
    expect(screen.queryByText('Backlog')).not.toBeInTheDocument();
    expect(screen.queryByText('ready line')).not.toBeInTheDocument();
  });

  it('auto-run off, nothing planned: the single-list empty state', async () => {
    installFetchMock([], []);
    renderBoard();
    expect(
      await screen.findByText('Nothing planned yet. Press New task and say what you want done.'),
    ).toBeInTheDocument();
  });

  it('auto-run on: both headings render', async () => {
    installFetchMock(
      [],
      [makeTask({ id: 1, title: 'Ready one', status: 'ready' }), makeTask({ id: 2, title: 'Backlog one' })],
    );
    renderBoard('/projects/7/board', { ...project, project: { ...project.project, auto_run: true } });

    expect(await screen.findByText('Up next')).toBeInTheDocument();
    expect(screen.getByText('Backlog')).toBeInTheDocument();
    expect(screen.getByText('ready line')).toBeInTheDocument();
  });

  it('auto-run off: dragging a backlog task to the top keeps its status and reorders it', async () => {
    const fetchMock = installFetchMock(
      [],
      [
        makeTask({ id: 1, title: 'Top task', status: 'ready', position: 100 }),
        makeTask({ id: 2, title: 'Dragged backlog task', status: 'backlog', position: 500 }),
      ],
    );
    renderBoard();

    const dragged = (await screen.findByText('Dragged backlog task')).closest('[draggable]') as HTMLElement;
    const top = screen.getByText('Top task').closest('[draggable]') as HTMLElement;

    // jsdom has no drag machinery: dataTransfer is a stub, and the row's own
    // handlers (not a drop-target rect) decide where the task lands.
    const dataTransfer = { setData: vi.fn(), getData: vi.fn(), effectAllowed: '', dropEffect: '' };
    fireEvent.dragStart(dragged, { dataTransfer });
    fireEvent.dragOver(top, { dataTransfer });
    fireEvent.drop(top, { dataTransfer });

    await waitFor(() => expect(fetchMock.mock.calls.some(c => c[0] === '/api/tasks/2')).toBe(true));
    const call = fetchMock.mock.calls.find(c => c[0] === '/api/tasks/2')!;
    expect(call[1].method).toBe('PATCH');
    const body = JSON.parse(call[1].body);
    // Its own status, not the row it landed before - nothing silently moves
    // between backlog and ready in the single-list mode.
    expect(body.status).toBe('backlog');
    expect(body.position).toBeLessThan(100);
  });
});

// Step 4: the toolbar's three draft badges collapse into one, a failed draft
// outranking a ready one outranking one still being written.
describe('Board - one draft badge', () => {
  it('a failed draft wins over a ready one and a running one', async () => {
    installFetchMock([
      makeDraft({ id: 1, status: 'error', error: 'boom' }),
      makeDraft({ id: 2, status: 'ready' }),
      makeDraft({ id: 3, status: 'running' }),
    ]);
    renderBoard();

    expect(await screen.findByText('1 draft failed')).toBeInTheDocument();
    expect(screen.queryByText(/ticket.*waiting for you/)).not.toBeInTheDocument();
    expect(screen.queryByText(/drafting/)).not.toBeInTheDocument();
  });

  it('a ready draft wins over a running one when none has failed', async () => {
    installFetchMock([makeDraft({ id: 2, status: 'ready' }), makeDraft({ id: 3, status: 'running' })]);
    renderBoard();

    expect(await screen.findByText('1 ticket waiting for you')).toBeInTheDocument();
    expect(screen.queryByText('1 draft failed')).not.toBeInTheDocument();
    expect(screen.queryByText('1 drafting')).not.toBeInTheDocument();
  });

  it('shows the running count when nothing has failed or is ready', async () => {
    installFetchMock([makeDraft({ id: 3, status: 'running' })]);
    renderBoard();
    expect(await screen.findByText('1 drafting')).toBeInTheDocument();
  });

  it('shows no badge at all when there are no drafts', async () => {
    installFetchMock([]);
    renderBoard();
    await screen.findByRole('button', { name: /New task/ });
    expect(screen.queryByText('1 drafting')).not.toBeInTheDocument();
    expect(screen.queryByText(/draft/)).not.toBeInTheDocument();
  });
});
