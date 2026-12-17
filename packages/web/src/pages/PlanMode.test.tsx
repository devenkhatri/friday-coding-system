import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { toast as sonnerToast } from 'sonner';
import { BreakdownModal, StartPanel, SessionPanel } from './PlanMode';
import type { PlanFile, PlanSessionDetail, ProjectDetail, ProposedTask } from '../api';

// The dialog toasts through sonner directly (ui.tsx's useToast), so asserting what
// a press told the person needs the module mocked - see NewTaskModal.test.tsx.
vi.mock('sonner', () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
  Toaster: () => null,
}));

// The end of a plan session: the agent proposes tickets, the human keeps, edits or
// drops them, and only then do they reach the board. What matters is that nothing is
// created until Create, that edits and drops are honoured, and that a failure partway
// through cannot create the same ticket twice on a retry.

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

const tasks: ProposedTask[] = [
  {
    title: 'Add the queue table',
    description: 'Migration and schema.',
    priority: 'P1',
    repo_id: 1,
    workflow_id: null,
    touches: ['packages/server/src/db.ts'],
    depends_on: [],
    overlap_depends_on: [],
    effort_level: 'standard',
    effort_reason: 'Adds a migration and a schema change.',
  },
  {
    title: 'Wire the worker',
    description: 'Consume the queue.',
    priority: 'P3',
    repo_id: null,
    workflow_id: null,
    touches: [],
    depends_on: [0],
    overlap_depends_on: [],
    effort_level: 'light',
    effort_reason: '',
  },
];

// fails: true rejects the one batch request instead of succeeding it.
function installFetchMock(opts: { fails?: boolean } = {}) {
  const fetchMock = vi.fn(async (url: string, init: any = {}) => {
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    if (url === '/api/projects/7/tasks/batch') {
      if (opts.fails) return json({ error: 'repo not found in this project' }, 400);
      const body = JSON.parse(init.body);
      return json(body.tasks.map((t: any, i: number) => ({ id: 100 + i, ...t })));
    }
    throw new Error(`unhandled fetch: ${init.method ?? 'GET'} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderModal(onClose = () => {}, sessionName = 'Job queue') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <BreakdownModal tasks={tasks} project={project} sessionId={3} sessionName={sessionName} onClose={onClose} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const umbrellaTitleBox = () => screen.getByRole('textbox', { name: 'Umbrella title' });

const createButton = () => screen.getByRole('button', { name: /^Create \d+ tasks?$/ });
const bodies = (fetchMock: ReturnType<typeof installFetchMock>) =>
  fetchMock.mock.calls.map(([, opts]: any) => JSON.parse(opts.body));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // StartPanel persists its idea box to localStorage, keyed by project id; tests
  // share project 7, so a leftover draft would bleed into the next test.
  localStorage.clear();
});

// Task #27: the agent's questions used to be prose the teammate had to answer by
// typing every position out. A reply now offers its plausible answers as options -
// picked, not typed, batched into one message, and never at the cost of writing an
// answer nobody suggested.
describe('suggested answers', () => {
  const detail: PlanSessionDetail = {
    session: {
      id: 3,
      project_id: 7,
      name: 'Job queue',
      model: 'sonnet',
      effort: 'medium',
      status: 'idle',
      live: false,
      cost_usd: 0.02,
      created_at: '',
      updated_at: '',
    },
    files: [],
    messages: [
      {
        id: 1,
        role: 'user',
        content: 'Ship a background job queue',
        created_at: '',
        questions: [],
        ready: false,
        injected: false,
      },
      {
        id: 2,
        role: 'assistant',
        created_at: '',
        ready: false,
        injected: false,
        content: '1. What happens when the queue backs up?\n2. Who owns retries?',
        questions: [
          {
            question: 'Queue backpressure?',
            options: ['Drop the oldest', 'Reject new work'],
            recommended: null,
            why: '',
          },
          { question: 'Who owns retries?', options: ['The producer', 'The worker'], recommended: null, why: '' },
        ],
      },
    ],
  };

  function renderPanel(session: PlanSessionDetail = detail) {
    const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
      const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
      if (url === '/api/plan/sessions/3') return json(session);
      if (url === '/api/plan/sessions/3/messages') return json({ ok: true });
      if (url === '/api/plan/sessions/3/events') return json([]);
      if (url === '/api/models') return json({ models: [], syncAvailable: false });
      throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <SessionPanel sessionId={3} project={project} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return fetchMock;
  }

  const sent = (fetchMock: ReturnType<typeof renderPanel>) =>
    fetchMock.mock.calls
      .filter(([url]: any) => url === '/api/plan/sessions/3/messages')
      .map(([, opts]: any) => JSON.parse(opts.body).text);

  it('renders every option of the reply awaiting an answer, and sends nothing on its own', async () => {
    const fetchMock = renderPanel();
    expect(await screen.findByText('2 things are your call')).toBeInTheDocument();
    for (const label of ['Drop the oldest', 'Reject new work', 'The producer', 'The worker']) {
      expect(screen.getByRole('button', { name: label })).toBeInTheDocument();
    }
    expect(sent(fetchMock)).toEqual([]);
  });

  it('batches the picks into one numbered message', async () => {
    const user = userEvent.setup();
    const fetchMock = renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Reject new work' }));
    await user.click(screen.getByRole('button', { name: 'The worker' }));

    await user.click(screen.getByRole('button', { name: 'Send 2 answers' }));
    await waitFor(() => expect(sent(fetchMock)).toEqual(['1. Reject new work\n2. The worker']));
  });

  it('re-picks and un-picks a question without sending', async () => {
    const user = userEvent.setup();
    const fetchMock = renderPanel();
    await user.click(await screen.findByRole('button', { name: 'Drop the oldest' }));
    // A second option for the same question replaces the first: one answer per question.
    await user.click(screen.getByRole('button', { name: 'Reject new work' }));
    expect(screen.getByRole('button', { name: 'Drop the oldest' })).toHaveAttribute('aria-pressed', 'false');

    await user.click(screen.getByRole('button', { name: 'Reject new work' }));
    expect(screen.getByRole('button', { name: 'Send' })).toBeDisabled();
    expect(sent(fetchMock)).toEqual([]);
  });

  // Two full userEvent.type() sentences (one keystroke event each) make this the
  // slowest test in the file; under a loaded test run the default 5000ms budget
  // is occasionally too tight for real per-keystroke timing, not a logic failure -
  // seen flaky here independent of this task's changes.
  it('still sends a typed answer, and carries one alongside the picks', async () => {
    const user = userEvent.setup();
    const fetchMock = renderPanel();
    const box = await screen.findByPlaceholderText(/Anything the options miss/);
    await user.type(box, 'Neither - we cap the producer.');
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sent(fetchMock)).toEqual(['Neither - we cap the producer.']));

    await user.click(screen.getByRole('button', { name: 'The worker' }));
    await user.type(screen.getByPlaceholderText(/Anything the options miss/), 'with a dead-letter queue');
    await user.click(screen.getByRole('button', { name: 'Send 1 answer' }));
    await waitFor(() =>
      expect(sent(fetchMock)).toEqual(['Neither - we cap the producer.', '2. The worker\nwith a dead-letter queue']),
    );
  }, 15000);

  // Task #28: every question offers its presets, plus a free-text field of its own -
  // typing there is answering that specific question, not the reply as a whole.
  it('answers a question by typing directly into its own free-text field, without picking a preset', async () => {
    const user = userEvent.setup();
    const fetchMock = renderPanel();
    const ownAnswer = await screen.findByLabelText('Your own answer to question 1');
    await user.type(ownAnswer, 'Neither - we cap the producer.');
    expect(screen.getByRole('button', { name: 'Drop the oldest' })).toHaveAttribute('aria-pressed', 'false');
    expect(screen.getByRole('button', { name: 'Reject new work' })).toHaveAttribute('aria-pressed', 'false');

    await user.click(screen.getByRole('button', { name: 'The worker' }));
    await user.click(await screen.findByRole('button', { name: 'Send 2 answers' }));
    await waitFor(() => expect(sent(fetchMock)).toEqual(['1. Neither - we cap the producer.\n2. The worker']));
  });

  // The whole point of recommendations: agreeing costs one click, and the message
  // that goes out says so in the same numbered form a hand-picked round would use.
  it('preselects the recommended answers and sends them all with one click', async () => {
    const user = userEvent.setup();
    const fetchMock = renderPanel({
      ...detail,
      messages: [
        detail.messages[0],
        {
          ...detail.messages[1],
          questions: [
            {
              question: 'Queue backpressure?',
              options: ['Drop the oldest', 'Reject new work'],
              recommended: 1,
              why: 'losing work silently is worse than a visible error',
            },
            { question: 'Who owns retries?', options: ['The producer', 'The worker'], recommended: null, why: '' },
          ],
        },
      ],
    });
    expect(await screen.findByRole('button', { name: 'Reject new work' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/losing work silently/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Send 1 answer' })).toBeEnabled();

    await user.click(screen.getByRole('button', { name: 'Go with the recommendations' }));
    await waitFor(() => expect(sent(fetchMock)).toEqual(['1. Reject new work\nGo with your recommendations.']));
  });

  it('offers the breakdown when the reply declares the plan ready', async () => {
    renderPanel({ ...detail, messages: [detail.messages[0], { ...detail.messages[1], questions: [], ready: true }] });
    expect(await screen.findByText('This plan is ready')).toBeInTheDocument();
  });

  it('renders the free-text answer field as a multi-line textarea, not a single-line input', async () => {
    renderPanel();
    const ownAnswer = await screen.findByLabelText('Your own answer to question 1');
    expect(ownAnswer.tagName).toBe('TEXTAREA');
  });

  it('offers nothing for a reply that asked nothing, or once the answer is in', async () => {
    renderPanel({ ...detail, messages: [{ ...detail.messages[1], questions: [] }] });
    expect(await screen.findByPlaceholderText(/push back/)).toBeInTheDocument();
    expect(screen.queryByText(/things are your call/)).not.toBeInTheDocument();

    cleanup();
    // The teammate has already replied, so the round is over and its options are gone.
    renderPanel({
      ...detail,
      messages: [
        ...detail.messages,
        {
          id: 3,
          role: 'user',
          content: '1. Reject new work',
          created_at: '',
          questions: [],
          ready: false,
          injected: false,
        },
      ],
    });
    expect(await screen.findByText('1. Reject new work')).toBeInTheDocument();
    expect(screen.queryByText(/things are your call/)).not.toBeInTheDocument();
  });
});

// Task #69: a message typed while a reply is running used to be refused outright by
// a disabled composer. With a live (steerable) turn it can join the reply in flight
// instead; a turn that survived a restart, or a breakdown, cannot be steered and
// falls back to the reworded refusal.
describe('sending into a running reply', () => {
  const running: PlanSessionDetail = {
    session: {
      id: 3,
      project_id: 7,
      name: 'Job queue',
      model: 'sonnet',
      effort: 'medium',
      status: 'running',
      live: true,
      cost_usd: 0.02,
      created_at: '',
      updated_at: '',
    },
    files: [],
    messages: [
      {
        id: 1,
        role: 'user',
        content: 'Ship a background job queue',
        created_at: '',
        questions: [],
        ready: false,
        injected: false,
      },
    ],
  };

  function renderRunning(session: PlanSessionDetail) {
    const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
      const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
      if (url === '/api/plan/sessions/3') return json(session);
      if (url === '/api/plan/sessions/3/messages') return json({ ok: true });
      if (url === '/api/plan/sessions/3/events') return json([]);
      if (url === '/api/models') return json({ models: [], syncAvailable: false });
      throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <SessionPanel sessionId={3} project={project} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return fetchMock;
  }

  const sentMessages = (fetchMock: ReturnType<typeof renderRunning>) =>
    fetchMock.mock.calls
      .filter(([url]: any) => url === '/api/plan/sessions/3/messages')
      .map(([, opts]: any) => JSON.parse(opts.body).text);

  it('keeps the composer usable and sends into the live turn without waiting for it to finish', async () => {
    const user = userEvent.setup();
    const fetchMock = renderRunning(running);

    const box = await screen.findByPlaceholderText(/reply in progress/);
    expect(box).toBeEnabled();
    await user.type(box, 'Actually, make it Postgres-backed');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    await waitFor(() => expect(sentMessages(fetchMock)).toEqual(['Actually, make it Postgres-backed']));
    // Stop is still there to cancel the reply outright.
    expect(screen.getByRole('button', { name: /Stop/ })).toBeInTheDocument();
  });

  it('falls back to the reworded refusal and disables the composer when the turn is not live', async () => {
    renderRunning({ ...running, session: { ...running.session, live: false } });
    const box = await screen.findByPlaceholderText(/survived a restart/);
    expect(box).toBeDisabled();
    expect(screen.queryByRole('button', { name: 'Send' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Stop/ })).toBeInTheDocument();
  });

  it('renders an injected message with the sent mid-reply badge', async () => {
    renderRunning({
      ...running,
      messages: [
        ...running.messages,
        {
          id: 2,
          role: 'user',
          content: 'Actually, make it Postgres-backed',
          created_at: '',
          questions: [],
          ready: false,
          injected: true,
        },
      ],
    });
    expect(await screen.findByText('Actually, make it Postgres-backed')).toBeInTheDocument();
    expect(screen.getByText('sent mid-reply')).toBeInTheDocument();
  });
});

// Task #28: starting a blueprint is one free-text box, not a set of structured
// fields - the title is generated by the agent from it, not typed up front. Model
// and effort are two independent dropdowns, not the old single "challenge level".
describe('starting a whiteboard', () => {
  function renderNew(onCreated = (_id: number) => {}) {
    const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
      const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
      if (url === '/api/models') return json({ models: [], syncAvailable: false });
      if (url === '/api/projects/7/plan/sessions' && opts.method === 'POST')
        return json({ id: 9, name: 'New whiteboard' });
      if (url === '/api/plan/sessions/9/messages') return json({ ok: true });
      throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <StartPanel project={project} onCreated={onCreated} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return fetchMock;
  }

  it('has one free-text prompt and two independent dropdowns, not a combined selector', async () => {
    renderNew();
    expect(await screen.findByPlaceholderText(/Rework how workflows are edited/)).toBeInTheDocument();
    // Model and effort each get their own control - not one "challenge level" picker.
    const dropdowns = screen.getAllByRole('combobox');
    expect(dropdowns).toHaveLength(2);
    expect(screen.getByRole('button', { name: /Think it through/ })).toBeDisabled();
  });

  it('creates the session from the prompt alone, then sends the prompt as the first message', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    const fetchMock = renderNew(onCreated);
    const box = await screen.findByPlaceholderText(/Rework how workflows are edited/);
    await user.type(box, 'Ship a background job queue for retries');
    await user.click(screen.getByRole('button', { name: /Think it through/ }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(9));
    const calls = fetchMock.mock.calls.map(([url, opts]: any) => [
      url,
      opts.method,
      opts.body ? JSON.parse(opts.body) : undefined,
    ]);
    expect(calls).toContainEqual(['/api/projects/7/plan/sessions', 'POST', { model: 'sonnet', effort: 'medium' }]);
    expect(calls).toContainEqual([
      '/api/plan/sessions/9/messages',
      'POST',
      { text: 'Ship a background job queue for retries' },
    ]);
  });

  // Task #74: the idea box is the second input this covers, besides task creation -
  // it must survive the panel unmounting (navigating away and back) the same way.
  it('keeps the typed idea after the panel unmounts and a fresh one mounts in its place', async () => {
    const user = userEvent.setup();
    renderNew();
    const box = await screen.findByPlaceholderText(/Rework how workflows are edited/);
    await user.type(box, 'Ship a background job queue for retries');
    cleanup();

    renderNew();
    expect(await screen.findByPlaceholderText(/Rework how workflows are edited/)).toHaveValue(
      'Ship a background job queue for retries',
    );
  });

  it('clears the draft once the whiteboard is started, so the next panel opens blank', async () => {
    const user = userEvent.setup();
    const onCreated = vi.fn();
    renderNew(onCreated);
    const box = await screen.findByPlaceholderText(/Rework how workflows are edited/);
    await user.type(box, 'Ship a background job queue for retries');
    await user.click(screen.getByRole('button', { name: /Think it through/ }));
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith(9));
    cleanup();

    renderNew();
    expect(await screen.findByPlaceholderText(/Rework how workflows are edited/)).toHaveValue('');
  });
});

// Task #28: a blueprint's durable output is a small set of named documents, reviewed
// through the same preview/raw toggle a task spec uses - not the discussion that
// produced them.
describe('plan documents', () => {
  const files: PlanFile[] = [
    { id: 1, name: 'Architecture', content: '# Architecture\n\nOne queue, one worker.', updated_at: '' },
    { id: 2, name: 'Risks', content: '# Risks\n\n- backpressure\n- retries', updated_at: '' },
  ];

  function renderWithFiles(fileList: PlanFile[]) {
    const detail: PlanSessionDetail = {
      session: {
        id: 3,
        project_id: 7,
        name: 'Job queue',
        model: 'sonnet',
        effort: 'medium',
        status: 'idle',
        live: false,
        cost_usd: 0.02,
        created_at: '',
        updated_at: '',
      },
      files: fileList,
      messages: [],
    };
    const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
      const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
      if (url === '/api/plan/sessions/3') return json(detail);
      if (url === '/api/plan/sessions/3/events') return json([]);
      if (url === '/api/models') return json({ models: [], syncAvailable: false });
      throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <SessionPanel sessionId={3} project={project} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it('shows the plan beside the discussion, and switches between its documents', async () => {
    const user = userEvent.setup();
    renderWithFiles(files);

    expect(await screen.findByText('One queue, one worker.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Architecture' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Risks' })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Risks' }));
    expect(await screen.findByText('backpressure')).toBeInTheDocument();
    expect(screen.queryByText('One queue, one worker.')).not.toBeInTheDocument();
  });

  it('reuses the preview/raw toggle to show the document as written', async () => {
    const user = userEvent.setup();
    renderWithFiles(files);
    await screen.findByText('One queue, one worker.');

    const toggle = screen.getByRole('group', { name: 'Document view mode' });
    await user.click(within(toggle).getByRole('button', { name: 'raw' }));
    // Preview rendered the heading as an <h1> with no literal "#"; raw shows the
    // markdown source verbatim, hash and all.
    expect(await screen.findByText(/# Architecture/)).toBeInTheDocument();
  });

  it('shows an empty state instead of a document list when there are none yet', async () => {
    renderWithFiles([]);
    expect(await screen.findByText('No plan yet')).toBeInTheDocument();
  });
});

describe('Break down into tasks - review', () => {
  it('lists every proposed task, all selected, and creates nothing on its own', () => {
    const fetchMock = installFetchMock();
    renderModal();

    expect(screen.getByDisplayValue('Add the queue table')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Wire the worker')).toBeInTheDocument();
    expect(screen.getByText('2 of 2 selected')).toBeInTheDocument();
    expect(createButton()).toBeEnabled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows each ticket's touched files and what it waits for", () => {
    installFetchMock();
    renderModal();
    expect(screen.getByText('packages/server/src/db.ts')).toBeInTheDocument();
    expect(screen.getByText('Waits for: Add the queue table')).toBeInTheDocument();
  });

  it('creates the kept tasks in one batch request, with the edits and dependencies applied', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    const onClose = vi.fn();
    renderModal(onClose);

    const title = screen.getByDisplayValue('Add the queue table');
    await user.clear(title);
    await user.type(title, 'Add the jobs table');
    await user.click(createButton());

    // Task #79: one request for the whole batch, not one POST per row - the
    // server wraps it in a transaction, so a mid-batch failure cannot leave a
    // partial batch behind (see the tasks.ts route tests for that side).
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(fetchMock.mock.calls[0][0]).toBe('/api/projects/7/tasks/batch');
    // The repo each ticket belongs to travels with it: a plan spanning several
    // repos is the case this exists for, so it must not be dropped on the way.
    // depends_on: [0] on "Wire the worker" still points at index 0 - nothing was
    // dropped, so the index needs no remapping.
    expect(bodies(fetchMock)[0]).toEqual({
      plan_session_id: 3,
      umbrella: { title: 'Job queue' },
      tasks: [
        {
          title: 'Add the jobs table',
          description: 'Migration and schema.',
          priority: 'P1',
          repo_id: 1,
          workflow_id: null,
          touches: ['packages/server/src/db.ts'],
          depends_on: [],
          overlap_depends_on: [],
          effort_level: 'standard',
        },
        {
          title: 'Wire the worker',
          description: 'Consume the queue.',
          priority: 'P3',
          repo_id: null,
          workflow_id: null,
          touches: [],
          depends_on: [0],
          overlap_depends_on: [],
          effort_level: 'light',
        },
      ],
    });
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('drops a dependency on a row that was unchecked, instead of rewiring it', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal();

    // Drop "Add the queue table" (index 0); "Wire the worker" (index 1) depended
    // on it and stays kept.
    const [first] = screen.getAllByRole('checkbox');
    await user.click(first);
    expect(screen.getByText('1 of 2 selected')).toBeInTheDocument();

    await user.click(createButton());

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const sent = bodies(fetchMock)[0].tasks;
    expect(sent).toHaveLength(1);
    expect(sent[0].title).toBe('Wire the worker');
    expect(sent[0].depends_on).toEqual([]);
  });

  it('disables Create once nothing is left', async () => {
    const user = userEvent.setup();
    renderModal();
    const [first, second] = screen.getAllByRole('checkbox');
    await user.click(first);
    await user.click(second);
    expect(createButton()).toBeDisabled();
  });

  it('leaves every task in the list when the batch fails, so it can be retried', async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock({ fails: true });
    const onClose = vi.fn();
    renderModal(onClose);

    await user.click(createButton());

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    // The whole batch is one transaction server-side (routes/tasks.ts): a failure
    // creates nothing, so nothing is removed from the review list either.
    expect(screen.getByDisplayValue('Add the queue table')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Wire the worker')).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});

// Product tasks plan, Phase 5a: a breakdown always produces an umbrella, never a
// flat batch - one ticket to hold the plan, its subtasks the rows above.
describe('Break down into tasks - the umbrella it creates', () => {
  it("defaults the umbrella title to the whiteboard's own name, editable before creating", async () => {
    const user = userEvent.setup();
    const fetchMock = installFetchMock();
    renderModal(() => {}, 'Ship background jobs');

    expect(umbrellaTitleBox()).toHaveValue('Ship background jobs');
    await user.clear(umbrellaTitleBox());
    await user.type(umbrellaTitleBox(), 'Background jobs umbrella');
    await user.click(createButton());

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(bodies(fetchMock)[0].umbrella).toEqual({ title: 'Background jobs umbrella' });
  });

  it('names the hint under the title field', () => {
    installFetchMock();
    renderModal();
    expect(screen.getByText('The tickets below become its subtasks.')).toBeInTheDocument();
  });

  it('disables Create once the umbrella title is cleared, even with tasks kept', async () => {
    const user = userEvent.setup();
    installFetchMock();
    renderModal();

    await user.clear(umbrellaTitleBox());
    expect(createButton()).toBeDisabled();
  });

  it('toasts that the umbrella was created once the batch lands', async () => {
    const user = userEvent.setup();
    installFetchMock();
    renderModal(() => {}, 'Job queue');

    await user.click(createButton());

    await waitFor(() =>
      expect(sonnerToast).toHaveBeenCalledWith('Created the "Job queue" umbrella with 2 tasks', expect.anything()),
    );
  });
});

// docs/autopilot-plan.md, Chunk G1: "Develop this feature" beside "Break down into
// tasks" on the Whiteboard. Both propose the same tickets; the first lands in the
// review dialog as Develop this feature, whose main press is Confirm and develop.
describe('Develop this feature - the Whiteboard door', () => {
  const ready: PlanSessionDetail = {
    session: {
      id: 3,
      project_id: 7,
      name: 'Job queue',
      model: 'sonnet',
      effort: 'medium',
      status: 'idle',
      live: false,
      cost_usd: 0.02,
      created_at: '',
      updated_at: '',
    },
    files: [],
    messages: [
      {
        id: 1,
        role: 'user',
        content: 'Ship a job queue',
        created_at: '',
        questions: [],
        ready: false,
        injected: false,
      },
      {
        id: 2,
        role: 'assistant',
        content: 'The plan is settled.',
        created_at: '',
        questions: [],
        ready: true,
        injected: false,
      },
    ],
  };

  function renderPanel() {
    const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
      const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
      if (url === '/api/plan/sessions/3') return json(ready);
      if (url === '/api/plan/sessions/3/events') return json([]);
      if (url === '/api/models') return json({ models: [], syncAvailable: false });
      if (url === '/api/plan/sessions/3/breakdown') return json({ tasks, cost_usd: 0.01 });
      if (url === '/api/projects/7/tasks/batch') return json({ tasks: [{ id: 1 }, { id: 2 }], umbrella_id: 55 });
      throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
    });
    vi.stubGlobal('fetch', fetchMock);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <MemoryRouter>
          <SessionPanel sessionId={3} project={project} />
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return fetchMock;
  }

  it('opens the review dialog as Develop this feature, and Confirm and develop sends develop: true', async () => {
    const user = userEvent.setup();
    const fetchMock = renderPanel();
    await screen.findByText('This plan is ready');

    const buttons = screen.getAllByRole('button', { name: /Develop this feature/ });
    await user.click(buttons[buttons.length - 1]);

    const dialog = await screen.findByRole('dialog', { name: 'Develop this feature' });
    expect(within(dialog).getByDisplayValue('Add the queue table')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(c => c[0] === '/api/projects/7/tasks/batch')).toBe(false);

    await user.click(within(dialog).getByRole('button', { name: 'Confirm and develop' }));
    await waitFor(() => expect(fetchMock.mock.calls.some(c => c[0] === '/api/projects/7/tasks/batch')).toBe(true));
    const body = JSON.parse(fetchMock.mock.calls.find(c => c[0] === '/api/projects/7/tasks/batch')![1].body);
    expect(body).toMatchObject({ plan_session_id: 3, develop: true, umbrella: { title: 'Job queue' } });
    expect(body.start).toBeUndefined();
  });

  it('Break down into tasks still opens the plain review, with Create as the main press', async () => {
    const user = userEvent.setup();
    renderPanel();
    await screen.findByText('This plan is ready');

    const buttons = screen.getAllByRole('button', { name: /Break down into tasks/ });
    await user.click(buttons[buttons.length - 1]);

    const dialog = await screen.findByRole('dialog', { name: 'Break down into tasks' });
    // Confirm and develop is on the plain review too, as the second choice.
    expect(within(dialog).getByRole('button', { name: 'Confirm and develop' })).toBeEnabled();
    expect(within(dialog).getByRole('button', { name: /^Create \d+ tasks?$/ })).toBeEnabled();
  });
});
