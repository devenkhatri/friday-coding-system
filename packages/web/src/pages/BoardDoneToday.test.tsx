import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Board from './Board';
import type { BoardData, ProjectDetail, Task } from '../api';

// Task #96: the "Done today" control opens the finished-tasks view, but it is a
// bare <button> around a <Badge>, so it paints exactly like the static badges
// beside it. In a real browser, the whole of its hover state was a text-colour
// change: no fill, no border, no ring, while every sibling toolbar control
// repaints its box.
//
// jsdom does not compute Tailwind, so the guard here is the class contract: the
// control must carry a hover treatment that paints its *box*, and it must stay
// badge-sized. The browser repro is what proves the pixels.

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
  repos: [],
  labels: [],
  members: [],
  workflows: [{ id: 20, name: 'Feature', description: '', source: 'builtin' }],
  spend: 0,
};

const DONE: Task = {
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
  repo_ids: [],
  due_date: null,
  position: 1000,
  label_ids: [],
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
};

function installFetchMock() {
  const board: BoardData = {
    tasks: [DONE],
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
  const fetchMock = vi.fn(async (url: string, init: any = {}) => {
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    if (url === '/api/projects/7/board') return json(board);
    throw new Error(`unhandled fetch: ${init.method ?? 'GET'} ${url}`);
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

// Everything the control paints with, wherever it sits: the styling may live on
// the button or on the badge it wraps.
const classesOf = (el: HTMLElement) =>
  [el.className, ...Array.from(el.querySelectorAll('*')).map(n => (n as HTMLElement).className)]
    .filter(c => typeof c === 'string')
    .join(' ');

const doneToday = () => screen.findByTitle('Show finished tasks');

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Board toolbar - the "Done today" control', () => {
  it('repaints its box on hover, the way the toolbar controls beside it do', async () => {
    installFetchMock();
    renderBoard();
    const classes = classesOf(await doneToday());

    // A text-colour hover is what a static badge does. A control changes its
    // fill or its border, like "New task" (hover:bg-accent-hover), "Import task"
    // (hover:border-accent/60) and the Auto-run toggle (hover:bg-panel2).
    expect(classes).toMatch(/hover:(bg|border)-/);
  });

  it('paints on the element that takes focus, so the focus ring hugs the badge', async () => {
    installFetchMock();
    renderBoard();
    const control = await doneToday();

    // index.css rings every :focus-visible element, so the ring itself is not
    // missing - it is drawn around this bare <button>, an inline box 2px taller
    // than the badge inside it (97x21 around 97x19 in the browser repro). The
    // box the user sees and the box that takes focus have to be the same one.
    expect(control.className).toMatch(/rounded/);
    expect(control.className).toMatch(/hover:(bg|border)-/);
  });

  it('stays a compact badge, not a full-height toolbar button', async () => {
    installFetchMock();
    renderBoard();
    const control = await doneToday();

    // The toolbar's density depends on this one staying badge-sized: no Button
    // size class (h-7 / h-8.5) may creep in.
    expect(classesOf(control)).not.toMatch(/\bh-(7|8\.5)\b/);
    expect(control.textContent).toContain('History: 1');
  });

  it('still opens the finished-tasks view when clicked', async () => {
    const user = userEvent.setup();
    installFetchMock();
    renderBoard();

    await user.click(await doneToday());

    const dialog = await screen.findByRole('dialog');
    expect(dialog).toHaveTextContent('A finished ticket');
  });
});
