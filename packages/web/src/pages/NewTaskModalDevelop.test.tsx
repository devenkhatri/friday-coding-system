import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast as sonnerToast } from 'sonner';
import { NewTaskModal } from './Board';
import type { AiDraft, ProjectDetail, TicketBreakdownResult } from '../api';

// docs/autopilot-plan.md, Chunk G1: "Develop as a feature" beside Save for later and
// Start working. It breaks the drafted ticket down through a plan session Friday
// opens for it, then lands in the same review dialog the Whiteboard uses, where
// "Confirm and develop" creates the feature, arms Autopilot on it, and starts it.

vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
  Toaster: () => null,
}));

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

const draft: AiDraft = {
  id: 3,
  project_id: 7,
  status: 'ready',
  from_scratch: true,
  input: { title: '', description: 'a job queue', priority: 'P2', workflow_id: 20, repo_ids: [], label_ids: [] },
  draft: {
    title: 'Add a job queue',
    description: 'Jobs run in the background and retry.',
    priority: 'P1',
    workflow_id: 20,
    repo_ids: [],
    label_ids: [],
  },
  error: null,
  cost_usd: 0.02,
  attachment_bucket: null,
  created_at: '2026-08-28T00:00:00.000Z',
  updated_at: '2026-08-28T00:01:00.000Z',
  last_event: null,
};

const breakdown: TicketBreakdownResult = {
  session_id: 41,
  cost_usd: 0.03,
  tasks: [
    {
      title: 'Add the queue table',
      description: 'Migration and schema.',
      priority: 'P1',
      repo_id: null,
      workflow_id: null,
      touches: [],
      depends_on: [],
      overlap_depends_on: [],
      effort_level: 'standard',
      effort_reason: '',
    },
    {
      title: 'Drain the queue',
      description: 'A worker.',
      priority: 'P2',
      repo_id: null,
      workflow_id: null,
      touches: [],
      depends_on: [0],
      overlap_depends_on: [],
      effort_level: 'standard',
      effort_reason: '',
    },
  ],
};

function install(fromTicketOk = true) {
  const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    if (url === '/api/projects/7/plan/from-ticket') {
      return fromTicketOk ? json(breakdown) : json({ error: 'the breakdown failed: boom' }, 400);
    }
    if (url === '/api/projects/7/tasks/batch') return json({ tasks: [{ id: 1 }, { id: 2 }], umbrella_id: 55 });
    if (url.startsWith('/api/task-drafts/')) return json({ ok: true });
    throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderDialog(props: { parentId?: number; onClose?: () => void } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/projects/7/board']}>
        <Routes>
          <Route
            path="/projects/7/board"
            element={
              <NewTaskModal
                open
                onClose={props.onClose ?? (() => {})}
                project={project}
                source={draft}
                parentId={props.parentId}
              />
            }
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const bodyOf = (fetchMock: ReturnType<typeof install>, url: string) =>
  JSON.parse(fetchMock.mock.calls.find(c => c[0] === url)![1].body);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('New task dialog - Develop as a feature', () => {
  it('breaks the ticket down through a plan session and opens the review dialog on Develop this feature', async () => {
    const user = userEvent.setup();
    const fetchMock = install();
    renderDialog();

    await user.click(screen.getByRole('button', { name: 'Develop as a feature' }));

    const dialog = await screen.findByRole('dialog', { name: 'Develop this feature' });
    expect(bodyOf(fetchMock, '/api/projects/7/plan/from-ticket')).toEqual({
      title: 'Add a job queue',
      description: 'Jobs run in the background and retry.',
    });
    // The proposed tickets are there to be reviewed; nothing has been created.
    expect(within(dialog).getByRole('textbox', { name: 'Title of task 1' })).toHaveValue('Add the queue table');
    expect(within(dialog).getByRole('textbox', { name: 'Title of task 2' })).toHaveValue('Drain the queue');
    expect(within(dialog).getByRole('textbox', { name: 'Umbrella title' })).toHaveValue('Add a job queue');
    expect(fetchMock.mock.calls.some(c => c[0] === '/api/projects/7/tasks/batch')).toBe(false);
    // The ticket dialog steps aside while the review is up.
    expect(screen.queryByRole('dialog', { name: 'New task' })).not.toBeInTheDocument();
  });

  it('Confirm and develop creates the feature with Autopilot armed, and closes the whole dialog', async () => {
    const user = userEvent.setup();
    const fetchMock = install();
    const onClose = vi.fn();
    renderDialog({ onClose });

    await user.click(screen.getByRole('button', { name: 'Develop as a feature' }));
    const dialog = await screen.findByRole('dialog', { name: 'Develop this feature' });
    // Auto-run is off on this project, and the dialog says the press turns it on.
    expect(within(dialog).getByText(/Auto-run is off for this project/)).toBeInTheDocument();
    await user.click(within(dialog).getByRole('button', { name: 'Confirm and develop' }));

    await waitFor(() => expect(fetchMock.mock.calls.some(c => c[0] === '/api/projects/7/tasks/batch')).toBe(true));
    expect(bodyOf(fetchMock, '/api/projects/7/tasks/batch')).toMatchObject({
      plan_session_id: 41,
      develop: true,
      umbrella: { title: 'Add a job queue', description: 'Jobs run in the background and retry.' },
      tasks: [
        { title: 'Add the queue table', depends_on: [] },
        { title: 'Drain the queue', depends_on: [0] },
      ],
    });
    await waitFor(() =>
      expect(sonnerToast).toHaveBeenCalledWith(
        'Developing "Add a job queue": 2 tasks started with Autopilot on',
        expect.anything(),
      ),
    );
    // The draft the ticket came from has served, and the ticket dialog closed too.
    expect(fetchMock.mock.calls.some(c => c[0] === '/api/task-drafts/3' && c[1]?.method === 'DELETE')).toBe(true);
    expect(onClose).toHaveBeenCalled();
  });

  it('Cancel on the review returns to the ticket as it was, nothing created', async () => {
    const user = userEvent.setup();
    const fetchMock = install();
    renderDialog();

    await user.click(screen.getByRole('button', { name: 'Develop as a feature' }));
    const dialog = await screen.findByRole('dialog', { name: 'Develop this feature' });
    await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

    expect(await screen.findByRole('dialog', { name: 'New task' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: 'Title' })).toHaveValue('Add a job queue');
    expect(fetchMock.mock.calls.some(c => c[0] === '/api/projects/7/tasks/batch')).toBe(false);
  });

  it('a failed breakdown keeps the ticket on screen', async () => {
    const user = userEvent.setup();
    install(false);
    renderDialog();

    await user.click(screen.getByRole('button', { name: 'Develop as a feature' }));

    await waitFor(() => expect(sonnerToast.error).toHaveBeenCalled());
    expect(screen.getByRole('dialog', { name: 'New task' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Develop this feature' })).not.toBeInTheDocument();
  });

  it('lets the action buttons wrap inside the dialog instead of overflowing at phone width', () => {
    install();
    renderDialog();
    const actions = screen.getByTestId('review-actions');
    expect(actions).toHaveClass('flex-wrap', 'max-w-full');
    expect(actions).not.toHaveClass('shrink-0');
  });

  it('a subtask is never an umbrella, so the dialog does not offer it there', () => {
    install();
    renderDialog({ parentId: 5 });
    expect(screen.queryByRole('button', { name: 'Develop as a feature' })).not.toBeInTheDocument();
  });
});
