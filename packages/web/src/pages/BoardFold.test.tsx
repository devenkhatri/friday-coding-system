import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Board from './Board';
import type { BoardData, FoldProposal, ProjectDetail, Task, TaskUpdate } from '../api';

// The Review row's "N updates not in the spec yet" nudge and the two-pane fold
// dialog it opens. The nudge is decoration, never a gate: Approve must stay usable
// whether or not it is ever clicked, and Cancel must leave the task untouched.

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
    title: 'Fix the login loop',
    description: 'the original spec',
    status: 'review',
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

function installFetchMock(opts: {
  tasks: Task[];
  openUpdateCounts?: Record<string, number>;
  updates?: TaskUpdate[];
  proposal?: FoldProposal;
}) {
  const board: BoardData = {
    tasks: opts.tasks,
    drafts: [],
    activeRuns: [],
    questions: [],
    lastRunByTask: {},
    prsByTask: {},
    subtaskCounts: {},
    commentCounts: {},
    openUpdateCounts: opts.openUpdateCounts ?? {},
    mergeAllJob: null,
    depsByTask: {},
    planDocByTask: {},
    leads: [],
  };
  const fetchMock = vi.fn(async (url: string, init: any = {}) => {
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    const method = init.method ?? 'GET';
    if (url === '/api/projects/7/board') return json(board);
    if (/^\/api\/tasks\/\d+\/updates$/.test(url)) return json(opts.updates ?? []);
    if (/^\/api\/tasks\/\d+\/fold-updates$/.test(url) && method === 'POST') {
      const body = JSON.parse(init.body);
      if (body.save) return json({ version: opts.proposal?.next_version ?? 1, description: body.description });
      return json(opts.proposal);
    }
    if (/^\/api\/tasks\/\d+\/finish$/.test(url) && method === 'POST') return json({ ok: true });
    throw new Error(`unhandled fetch: ${method} ${url}`);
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Board - fold updates nudge', () => {
  it('shows the count only when there are unfolded updates, and never blocks approving', async () => {
    installFetchMock({ tasks: [makeTask()], openUpdateCounts: { 1: 2 } });
    renderBoard();

    expect(await screen.findByText('2 updates not in the spec yet')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Fold/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Approve/ })).toBeEnabled();
  });

  it('hides the nudge once every update is folded', async () => {
    installFetchMock({ tasks: [makeTask()], openUpdateCounts: { 1: 0 } });
    renderBoard();

    await screen.findByText('Fix the login loop');
    expect(screen.queryByText(/not in the spec yet/)).not.toBeInTheDocument();
  });

  it('opens the two-pane dialog with the current and proposed spec, and saves the edited text', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock({
      tasks: [makeTask()],
      openUpdateCounts: { 1: 1 },
      updates: [
        {
          id: 9,
          task_id: 1,
          body: 'also support dark mode',
          source: 'manual',
          run_id: null,
          status: 'open',
          folded_into_version: null,
          created_by: null,
          created_at: new Date().toISOString(),
          folded_at: null,
        },
      ],
      proposal: {
        current_description: 'the original spec',
        proposed_description: 'the original spec, now covering dark mode',
        update_ids: [9],
        next_version: 4,
      },
    });
    renderBoard();

    await user.click(await screen.findByRole('button', { name: /Fold/ }));

    expect(await screen.findByText('the original spec')).toBeInTheDocument();
    const textarea = await screen.findByDisplayValue('the original spec, now covering dark mode');
    const saveButton = screen.getByRole('button', { name: 'Save as v4' });
    expect(saveButton).toBeEnabled();

    await user.clear(textarea);
    await user.type(textarea, 'the original spec, now covering dark mode, edited by hand');
    await user.click(saveButton);

    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(c => {
          if (c[0] !== '/api/tasks/1/fold-updates') return false;
          const body = JSON.parse(c[1]?.body ?? '{}');
          return (
            body.save === true &&
            body.update_ids?.[0] === 9 &&
            body.description === 'the original spec, now covering dark mode, edited by hand'
          );
        }),
      ).toBe(true),
    );

    // The dialog closes once the save lands.
    await waitFor(() => expect(screen.queryByText('Fold updates into spec')).not.toBeInTheDocument());
  });

  it('cancelling writes nothing: no save call is ever made', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock({
      tasks: [makeTask()],
      openUpdateCounts: { 1: 1 },
      updates: [
        {
          id: 9,
          task_id: 1,
          body: 'note',
          source: 'manual',
          run_id: null,
          status: 'open',
          folded_into_version: null,
          created_by: null,
          created_at: new Date().toISOString(),
          folded_at: null,
        },
      ],
      proposal: {
        current_description: 'the original spec',
        proposed_description: 'rewritten',
        update_ids: [9],
        next_version: 2,
      },
    });
    renderBoard();

    await user.click(await screen.findByRole('button', { name: /Fold/ }));
    await screen.findByDisplayValue('rewritten');

    await user.click(screen.getByRole('button', { name: 'Cancel' }));

    expect(screen.queryByDisplayValue('rewritten')).not.toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(c => {
        if (c[0] !== '/api/tasks/1/fold-updates') return false;
        const body = JSON.parse(c[1]?.body ?? '{}');
        return body.save === true;
      }),
    ).toBe(false);
  });
});
