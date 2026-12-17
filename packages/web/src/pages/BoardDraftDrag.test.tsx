import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Board from './Board';
import type { AiDraft, BoardData, ProjectDetail, Task } from '../api';

// Task #137: a drafted plan in the "Drafting" section at the foot of Plan could
// not be dragged at all. A real card (PlanRow) carries draggable plus the drag
// handlers Board wires through PlanColumn; DraftRow carried none of them, so the
// browser never started a drag and nothing on the board reacted to one. The
// control pins the path that works for a real card; the rest was the bug.
//
// The reporter settled what a drop should mean: letting a finished draft go in
// Backlog or Up next confirms it into a real task at that spot, without the
// review dialog. So the drop asserts the two requests that make that true - the
// create from the draft's own ticket, then the move that puts it where it
// landed - plus the draft row being retired.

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

function makeDraft(over: Partial<AiDraft> = {}): AiDraft {
  return {
    id: 3,
    project_id: 7,
    status: 'ready',
    from_scratch: true,
    input: {
      title: '',
      description: 'login breaks on expired sessions',
      priority: 'P2',
      workflow_id: 20,
      repo_ids: [],
      label_ids: [],
    },
    draft: {
      title: 'Send expired sessions back to login',
      description: 'Improved description',
      priority: 'P2',
      workflow_id: 20,
      repo_ids: [],
      label_ids: [],
    },
    error: null,
    cost_usd: 0,
    attachment_bucket: null,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    last_event: null,
    ...over,
  };
}

function installFetchMock(tasks: Task[], drafts: AiDraft[]) {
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
    if (url === '/api/projects/7/tasks' && opts.method === 'POST')
      return json({ ...makeTask({ id: 9, title: 'Send expired sessions back to login' }), task_number: 9 });
    if (url.startsWith('/api/tasks/') && opts.method === 'PATCH') return json({});
    if (url.startsWith('/api/task-drafts/')) return json({ ok: true });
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
// element under the pointer decide what happens, exactly as in the browser.
const dataTransfer = () => ({ setData: vi.fn(), getData: vi.fn(), effectAllowed: '', dropEffect: '' });

// The card a person grabs: the row element the title sits in.
const rowOf = (el: HTMLElement) => el.closest('.rounded-lg') as HTMLElement;

const bodyOf = (fetchMock: ReturnType<typeof installFetchMock>, url: string, method: string) => {
  const call = fetchMock.mock.calls.find(c => c[0] === url && c[1]?.method === method);
  return call ? (JSON.parse(call[1].body) as Record<string, unknown>) : null;
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Board - dragging a drafted plan out of the Drafting section', () => {
  it('control: a real Backlog card can be picked up', async () => {
    installFetchMock([makeTask({ id: 2, title: 'Backlog card' })], [makeDraft()]);
    renderBoard();

    const card = rowOf(await screen.findByText('Backlog card'));
    expect(card.getAttribute('draggable')).toBe('true');
  });

  // Without the draggable attribute the browser never starts a drag on the row,
  // so the card could not be picked up at all - the bug's first half.
  it('a finished draft in the Drafting section can be picked up', async () => {
    installFetchMock([makeTask({ id: 2, title: 'Backlog card' })], [makeDraft()]);
    renderBoard();

    const draft = rowOf(await screen.findByText('Send expired sessions back to login'));
    expect(draft.getAttribute('draggable')).toBe('true');
  });

  // Even with a drag forced onto the row (as a test can), Board's drag state
  // only ever held a Task and PlanColumn handed DraftRow no drag handlers, so no
  // drop target on the board acknowledged the card being over it - the bug's
  // second half. A real card lights up the Backlog block the moment it is
  // dragged over it, and now a draft does too.
  it('once picked up, dragging a draft over Backlog shows a drop target', async () => {
    installFetchMock([makeTask({ id: 2, title: 'Backlog card' })], [makeDraft()]);
    renderBoard();

    const draft = rowOf(await screen.findByText('Send expired sessions back to login'));
    const backlogBlock = screen.getByText('Backlog').parentElement as HTMLElement;
    const dt = dataTransfer();
    fireEvent.dragStart(draft, { dataTransfer: dt });
    fireEvent.dragOver(screen.getByText('Backlog'), { dataTransfer: dt });

    expect(backlogBlock.className).toContain('bg-accent-soft');
  });

  // The confirmed behaviour: letting go in Backlog creates the ticket the agent
  // wrote, at the spot it was dropped, and the draft row is spent.
  it('dropped in Backlog, the draft becomes a task at that spot and the draft is gone', async () => {
    const fetchMock = installFetchMock([makeTask({ id: 2, title: 'Backlog card', position: 500 })], [makeDraft()]);
    renderBoard();

    const draft = rowOf(await screen.findByText('Send expired sessions back to login'));
    const backlog = screen.getByText('Backlog');
    const dt = dataTransfer();
    fireEvent.dragStart(draft, { dataTransfer: dt });
    fireEvent.dragOver(backlog, { dataTransfer: dt });
    fireEvent.drop(backlog, { dataTransfer: dt });

    await waitFor(() => expect(bodyOf(fetchMock, '/api/projects/7/tasks', 'POST')).not.toBeNull());
    const created = bodyOf(fetchMock, '/api/projects/7/tasks', 'POST');
    // The agent's ticket, not the words the person typed into the box.
    expect(created?.title).toBe('Send expired sessions back to login');
    expect(created?.description).toBe('Improved description');
    // The spec's v1 has to record that the drafter wrote it, exactly as the
    // review dialog's own Create does.
    expect(created?.spec_source).toBe('improve');

    await waitFor(() => expect(bodyOf(fetchMock, '/api/tasks/9', 'PATCH')).not.toBeNull());
    // Dropped on the block itself, so it lands past the last Backlog card.
    expect(bodyOf(fetchMock, '/api/tasks/9', 'PATCH')).toEqual({ status: 'backlog', position: 1500 });

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(c => c[0] === '/api/task-drafts/3' && c[1]?.method === 'DELETE')).toBe(true),
    );
  });

  // Dropped above a card rather than on the block, it takes that card's place.
  it('dropped on a Backlog card, the new task lands above it', async () => {
    const fetchMock = installFetchMock([makeTask({ id: 2, title: 'Backlog card', position: 500 })], [makeDraft()]);
    renderBoard();

    const draft = rowOf(await screen.findByText('Send expired sessions back to login'));
    const card = rowOf(screen.getByText('Backlog card'));
    const dt = dataTransfer();
    fireEvent.dragStart(draft, { dataTransfer: dt });
    fireEvent.dragOver(card, { dataTransfer: dt });
    fireEvent.drop(card, { dataTransfer: dt });

    await waitFor(() => expect(bodyOf(fetchMock, '/api/tasks/9', 'PATCH')).not.toBeNull());
    expect(bodyOf(fetchMock, '/api/tasks/9', 'PATCH')).toEqual({ status: 'backlog', position: 250 });
  });

  // Up next is the machine's own queue, so a draft dropped there is created and
  // queued in one go.
  it('dropped in Up next, the new task is queued as ready', async () => {
    const fetchMock = installFetchMock([makeTask({ id: 2, title: 'Backlog card', position: 500 })], [makeDraft()]);
    renderBoard();

    const draft = rowOf(await screen.findByText('Send expired sessions back to login'));
    const hint = screen.getByText('Drag tasks here to queue them.');
    const dt = dataTransfer();
    fireEvent.dragStart(draft, { dataTransfer: dt });
    fireEvent.dragOver(hint, { dataTransfer: dt });
    fireEvent.drop(hint, { dataTransfer: dt });

    await waitFor(() => expect(bodyOf(fetchMock, '/api/tasks/9', 'PATCH')).not.toBeNull());
    expect(bodyOf(fetchMock, '/api/tasks/9', 'PATCH')?.status).toBe('ready');
  });

  // A draft still being written has no ticket to create, and a failed one never
  // got one either - the dialog is the only way on with those.
  it('an unfinished or failed draft cannot be picked up', async () => {
    installFetchMock(
      [],
      [
        makeDraft({ id: 4, status: 'running', draft: null }),
        makeDraft({ id: 5, status: 'error', draft: null, error: 'the agent gave up' }),
      ],
    );
    renderBoard();

    // Neither has a written ticket, so both rows fall back to the same heading:
    // the first line of what the person typed.
    const rows = await screen.findAllByText('login breaks on expired sessions');
    expect(rows).toHaveLength(2);
    expect(rowOf(rows[0]).getAttribute('draggable')).toBe('false');
    expect(rowOf(rows[1]).getAttribute('draggable')).toBe('false');
  });
});
