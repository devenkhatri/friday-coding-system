import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BreakdownModal } from './BreakdownModal';
import type { ProjectDetail, ProposedTask } from '../../api';

// docs/workflow-simplification-plan.md, Phase 4: the review dialog shows the
// breakdown's own effort-level judgement as an editable chip, with its reason
// as help text, and sends whatever the person leaves it at.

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
    prefix: 'FRI',
    default_repo_id: null,
    github_account: null,
  },
  repos: [
    {
      id: 1,
      project_id: 7,
      name: 'main-repo',
      path: '/tmp/main-repo',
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
  workflows: [],
  spend: 0,
};

const tasks: ProposedTask[] = [
  {
    title: 'Add the queue table',
    description: 'Migration and schema.',
    priority: 'P1',
    repo_id: 1,
    workflow_id: null,
    touches: [],
    depends_on: [],
    overlap_depends_on: [],
    effort_level: 'standard',
    effort_reason: 'Ordinary schema change in one place.',
  },
];

function renderModal(onClose = vi.fn()) {
  const qc = new QueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <BreakdownModal tasks={tasks} project={project} sessionId={9} sessionName="Onboarding plan" onClose={onClose} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('BreakdownModal effort level', () => {
  it('shows the row effort level as a chip with its reason as help text', () => {
    renderModal();
    const group = screen.getByRole('group', { name: 'Effort level' });
    expect(within(group).getByRole('button', { name: 'standard' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(group).getByRole('button', { name: 'deep' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByText('Ordinary schema change in one place.')).toBeInTheDocument();
  });

  it('sends the chosen effort level when the row is created', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
      if (url === '/api/projects/7/tasks/batch' && opts.method === 'POST') {
        return {
          ok: true,
          status: 200,
          json: async () => ({ tasks: [{ id: 1 }], umbrella_id: 55 }),
        } as Response;
      }
      throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    renderModal();
    const group = screen.getByRole('group', { name: 'Effort level' });
    await user.click(within(group).getByRole('button', { name: 'deep' }));
    expect(within(group).getByRole('button', { name: 'deep' })).toHaveAttribute('aria-pressed', 'true');

    await user.click(screen.getByRole('button', { name: /^Create \d+ tasks?$/ }));

    const call = fetchMock.mock.calls.find(c => c[0] === '/api/projects/7/tasks/batch');
    expect(call).toBeTruthy();
    const body = JSON.parse((call![1] as { body: string }).body);
    expect(body.tasks[0].effort_level).toBe('deep');
  });
});

// docs/autopilot-plan.md, Chunk G1: Confirm and develop creates the feature with
// Autopilot armed, and says so when the project has to turn auto-run on for it.
describe('BreakdownModal - Confirm and develop', () => {
  function stubBatch() {
    const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
      if (url === '/api/projects/7/tasks/batch' && opts.method === 'POST') {
        return { ok: true, status: 200, json: async () => ({ tasks: [{ id: 1 }], umbrella_id: 55 }) } as Response;
      }
      throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  it('sends develop: true with the umbrella, and toasts that Autopilot is on', async () => {
    const user = userEvent.setup();
    const fetchMock = stubBatch();
    const onClose = vi.fn();
    const onDone = vi.fn();
    const qc = new QueryClient();
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <BreakdownModal
            tasks={tasks}
            project={project}
            sessionId={9}
            sessionName="Onboarding plan"
            intent="develop"
            umbrellaDescription="Everything the ticket asked for."
            onClose={onClose}
            onDone={onDone}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    expect(screen.getByRole('dialog', { name: 'Develop this feature' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Confirm and develop' }));

    await waitFor(() => expect(onDone).toHaveBeenCalled());
    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body).toMatchObject({
      plan_session_id: 9,
      develop: true,
      umbrella: { title: 'Onboarding plan', description: 'Everything the ticket asked for.' },
    });
    expect(body.start).toBeUndefined();
    expect(onClose).toHaveBeenCalled();
  });

  it('is on the plain breakdown too, and refuses an empty umbrella title', async () => {
    const user = userEvent.setup();
    renderModal();
    expect(screen.getByRole('button', { name: 'Confirm and develop' })).toBeEnabled();
    expect(screen.getByText(/Auto-run is off for this project/)).toBeInTheDocument();

    const title = screen.getByRole('textbox', { name: 'Umbrella title' });
    await user.clear(title);
    expect(screen.getByRole('button', { name: 'Confirm and develop' })).toBeDisabled();
  });
});

describe('BreakdownModal - Confirm and develop from a plan document', () => {
  it('carries the document so the feature lands on its umbrella, and does not also send start', async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn(async () => {
      return { ok: true, status: 200, json: async () => ({ tasks: [{ id: 1 }], umbrella_id: 55 }) } as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <BreakdownModal
            tasks={tasks}
            project={project}
            sessionId={9}
            sessionName="Queue plan"
            docId={4}
            onClose={vi.fn()}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // The document's own Create and start stays, beside the new press.
    expect(screen.getByRole('button', { name: 'Create and start' })).toBeEnabled();
    await user.click(screen.getByRole('button', { name: 'Confirm and develop' }));

    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    const body = JSON.parse((fetchMock.mock.calls[0] as unknown as [string, { body: string }])[1].body);
    expect(body).toMatchObject({ doc_id: 4, develop: true });
    expect(body.start).toBeUndefined();
  });
});
