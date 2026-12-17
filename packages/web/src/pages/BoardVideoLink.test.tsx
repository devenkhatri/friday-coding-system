import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { MemoryRouter, Outlet, Route, Routes, useLocation } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Board from './Board';
import type { BoardData, ProjectDetail } from '../api';

// Video tasks live on the Videos tab, never the board. A link that names one on
// the board (the dashboard's Waiting on you rows all point at /board?task=) is
// sent to the Videos tab instead of opening the task over the board.

vi.mock('./TaskModal', () => ({
  default: ({ taskId }: { taskId: number }) => <div data-testid="task-modal">task {taskId}</div>,
}));

const project = {
  project: { id: 7, name: 'Smoke', role: 'admin', prefix: null },
  repos: [],
  labels: [],
  members: [],
  workflows: [],
  spend: 0,
} as unknown as ProjectDetail;

function install(target: 'code' | 'video') {
  const board: BoardData = {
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
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
      if (url === '/api/projects/7/board') return json(board);
      if (url === '/api/tasks/42') return json({ target });
      return json({});
    }),
  );
}

function Where() {
  const l = useLocation();
  return <div data-testid="where">{l.pathname + l.search}</div>;
}

function renderAt(path: string) {
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter initialEntries={[path]}>
        <Where />
        <Routes>
          <Route path="/projects/:projectId" element={<Outlet context={project} />}>
            <Route path="board" element={<Board />} />
            <Route path="videos" element={<div>videos page</div>} />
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

describe('a board link that names a task', () => {
  it('sends a video task to the Videos tab', async () => {
    install('video');
    renderAt('/projects/7/board?task=42');
    await waitFor(() => expect(screen.getByTestId('where')).toHaveTextContent('/projects/7/videos?task=42'));
    expect(screen.queryByTestId('task-modal')).toBeNull();
  });

  it('opens a code task over the board as before', async () => {
    install('code');
    renderAt('/projects/7/board?task=42');
    expect(await screen.findByTestId('task-modal')).toBeInTheDocument();
    expect(screen.getByTestId('where')).toHaveTextContent('/projects/7/board?task=42');
  });
});
