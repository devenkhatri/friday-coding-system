import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ProjectShell } from './ProjectShell';
import type { PlanSession, ProjectDetail } from '../api';

// Task #74: Whiteboard is a tab, not a fresh page every time - if a session is
// already running under it, clicking the tab should land back on that session
// instead of the empty "what do you want to build?" screen.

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
  workflows: [],
  spend: 0,
};

function session(over: Partial<PlanSession> = {}): PlanSession {
  return {
    id: 1,
    project_id: 7,
    name: 'Whiteboard',
    model: 'sonnet',
    effort: 'medium',
    status: 'idle',
    live: false,
    cost_usd: 0,
    created_at: '',
    updated_at: '',
    ...over,
  };
}

function renderShell(sessions: PlanSession[]) {
  const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
    const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
    if (url === '/api/projects/7') return json(project);
    if (url === '/api/projects/7/plan/sessions') return json(sessions);
    throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);

  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/projects/7/board']}>
        <Routes>
          <Route path="/projects/:projectId" element={<ProjectShell />}>
            <Route path="board" element={<div>board content</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return fetchMock;
}

// The tab renders as soon as the project loads; the sessions list that decides its
// href and dot lands from a second, independent fetch, so tests wait for that one
// too before reading the tab - otherwise a "no dot yet" read is just a race.
async function whiteboardTab(fetchMock: ReturnType<typeof vi.fn>) {
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/projects/7/plan/sessions', expect.anything()));
  return screen.findByRole('link', { name: /Whiteboard/ });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ProjectShell Whiteboard tab', () => {
  it('links to a bare plan tab with no dot when nothing is running', async () => {
    const fetchMock = renderShell([session({ status: 'idle' })]);

    const tab = await whiteboardTab(fetchMock);
    expect(tab).toHaveAttribute('href', '/projects/7/plan');
    expect(tab.querySelector('.bg-ember')).toBeFalsy();
  });

  it('shows a running dot and resumes the most recently updated running session', async () => {
    const fetchMock = renderShell([
      session({ id: 1, status: 'running', updated_at: '2026-08-30T10:00:00.000Z' }),
      session({ id: 2, status: 'running', updated_at: '2026-08-30T12:00:00.000Z' }),
      session({ id: 3, status: 'idle', updated_at: '2026-08-30T13:00:00.000Z' }),
    ]);

    const tab = await whiteboardTab(fetchMock);
    // Session 2 is the running one updated most recently - session 3 updated later
    // still, but it is not running, so it does not compete.
    expect(tab).toHaveAttribute('href', '/projects/7/plan?session=2');
    expect(tab.querySelector('.bg-ember')).toBeTruthy();
  });

  it('ignores an error session and links to a bare plan tab', async () => {
    const fetchMock = renderShell([session({ id: 1, status: 'error', updated_at: '2026-08-30T10:00:00.000Z' })]);

    const tab = await whiteboardTab(fetchMock);
    expect(tab).toHaveAttribute('href', '/projects/7/plan');
    expect(tab.querySelector('.bg-ember')).toBeFalsy();
  });
});

// The Memory tab's dot: a repository changed since it was last read into memory
// or was never read, or a refresh is running. The action itself lives on the
// Memory page, not in the header.
describe('Memory tab dot', () => {
  function renderWithRepos(context: { running: boolean; repos: any[] }) {
    const withRepos: ProjectDetail = {
      ...project,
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
    };
    const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
      const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
      if (url === '/api/projects/7') return json(withRepos);
      if (url === '/api/projects/7/plan/sessions') return json([]);
      if (url === '/api/projects/7/context' && (opts.method ?? 'GET') === 'GET') return json(context);
      if (url === '/api/projects/7/context/sync' && opts.method === 'POST') return json({ ...context, running: true });
      throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={['/projects/7/board']}>
          <Routes>
            <Route path="/projects/:projectId" element={<ProjectShell />}>
              <Route path="board" element={<div>board content</div>} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return fetchMock;
  }

  it('marks the Memory tab while a repository has never been read into memory, without a header button', async () => {
    renderWithRepos({
      running: false,
      repos: [{ repo_id: 1, name: 'web', synced_at: null, stale: true, error: null, cost_usd: 0, inventory: null }],
    });
    const tab = await screen.findByRole('link', { name: /Memory/ });
    const dot = await vi.waitFor(() => screen.getByTestId('memory-dot'));
    expect(tab).toContainElement(dot);
    expect(dot).toHaveAttribute('title', 'the repositories have not been read into memory yet');
    expect(screen.queryByRole('button', { name: /repo/i })).not.toBeInTheDocument();
  });

  it('says what changed, is quiet once memory is up to date, and pulses while a refresh runs', async () => {
    const read = {
      repo_id: 1,
      name: 'web',
      synced_at: '2026-09-03T00:00:00Z',
      error: null,
      cost_usd: 0.04,
      inventory: null,
    };
    renderWithRepos({ running: false, repos: [{ ...read, stale: true }] });
    const dot = await vi.waitFor(() => screen.getByTestId('memory-dot'));
    expect(dot).toHaveAttribute('title', '1 repository changed since memory was last refreshed');
    cleanup();

    const fetchMock = renderWithRepos({ running: false, repos: [{ ...read, stale: false }] });
    await screen.findByRole('link', { name: /Memory/ });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/api/projects/7/context', expect.anything()));
    expect(screen.queryByTestId('memory-dot')).not.toBeInTheDocument();
    cleanup();

    renderWithRepos({ running: true, repos: [] });
    const busy = await vi.waitFor(() => screen.getByTestId('memory-dot'));
    expect(busy).toHaveClass('pulse-dot');
  });
});
