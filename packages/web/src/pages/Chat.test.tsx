import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SessionPanel } from './Chat';
import type { ChatSessionDetail, ProjectDetail } from '../api';

// Task #34: a reply in flight used to lock the compose box, and the only sign the
// agent was alive was a bubble the teammate had to scroll to. What matters now is
// that sending never blocks, that a message sent mid-turn is visibly waiting rather
// than lost, that it can be taken back before it runs, and that the strip above the
// box says what the agent is doing.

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

const running: ChatSessionDetail = {
  session: {
    id: 3,
    project_id: 7,
    name: 'Smoke chat',
    model: 'sonnet',
    permission_mode: 'default',
    effort: 'medium',
    status: 'running',
    cost_usd: 0.02,
    created_at: '',
    updated_at: '',
  },
  messages: [{ id: 1, role: 'user', content: 'Look at the build', created_at: '' }],
  queued: [
    { id: 11, content: 'Then run the tests', created_at: '' },
    { id: 12, content: 'And summarise', created_at: '' },
  ],
};

const events = [
  { ts: '2026-08-28T10:00:00.000Z', type: 'turn_start', resumed: true },
  { ts: '2026-08-28T10:00:04.000Z', type: 'tool', name: 'Bash', detail: 'npm run build' },
];

function renderPanel(detail: ChatSessionDetail = running, turnEvents: unknown[] = events) {
  const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
    const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
    if (url === '/api/chat/sessions/3') return json(detail);
    if (url === '/api/chat/sessions/3/events') return json(turnEvents);
    if (url === '/api/chat/sessions/3/messages') return json({ ok: true, queued: true });
    if (url === '/api/chat/sessions/3/redirect') return json({ ok: true, queued: true });
    if (url.startsWith('/api/chat/sessions/3/queue/')) return json({ ok: true });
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('sending while the agent is working', () => {
  it('keeps the compose box open and posts the message instead of blocking on the reply', async () => {
    const user = userEvent.setup();
    const fetchMock = renderPanel();

    const box = await screen.findByPlaceholderText(/Send another message/);
    expect(box).not.toBeDisabled();
    // Both controls are offered at once: stop this reply, or line the next one up.
    expect(screen.getByRole('button', { name: /Cancel/ })).toBeInTheDocument();

    await user.type(box, 'one more thing');
    await user.click(screen.getByRole('button', { name: /Send/ }));

    await waitFor(() => {
      const sent = fetchMock.mock.calls.filter(([url]: any) => url === '/api/chat/sessions/3/messages');
      expect(sent.map(([, o]: any) => JSON.parse(o.body).text)).toEqual(['one more thing']);
    });
    expect((box as HTMLTextAreaElement).value).toBe('');
  });

  it('shows what the agent is doing and how many messages are waiting behind it', async () => {
    renderPanel();

    const strip = await screen.findByRole('status');
    expect(strip).toHaveTextContent('Working');
    expect(strip).toHaveTextContent('Bash npm run build');
    expect(strip).toHaveTextContent('2 queued');
  });

  it('lists queued messages as pending, separate from the history that already ran', async () => {
    renderPanel();

    expect(await screen.findByText('Look at the build')).toBeInTheDocument();
    expect(screen.getByText('Then run the tests')).toBeInTheDocument();
    expect(screen.getByText('And summarise')).toBeInTheDocument();
    // One remove control per waiting message, and none for what already ran.
    expect(screen.getAllByRole('button', { name: 'Remove queued message' })).toHaveLength(2);
  });

  it('takes a queued message back before its turn starts', async () => {
    const user = userEvent.setup();
    const fetchMock = renderPanel();

    const [first] = await screen.findAllByRole('button', { name: 'Remove queued message' });
    await user.click(first);

    await waitFor(() => {
      const dropped = fetchMock.mock.calls.filter(([url]: any) => url === '/api/chat/sessions/3/queue/11');
      expect(dropped).toHaveLength(1);
      expect(dropped[0][1].method).toBe('DELETE');
    });
  });

  it('falls back to Send with no working strip once the session is idle', async () => {
    const idle: ChatSessionDetail = {
      session: { ...running.session, status: 'idle' },
      messages: [...running.messages, { id: 2, role: 'assistant', content: 'The build is green.', created_at: '' }],
      queued: [],
    };
    renderPanel(idle, []);

    expect(await screen.findByPlaceholderText(/Message Claude in Smoke/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Send/ })).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Cancel/ })).not.toBeInTheDocument();
  });
});

// Task #68: a message typed mid-reply now reaches the live turn instead of always
// queueing a second one. Two consecutive user bubbles are the honest result, so the
// injected one carries a badge, and "Stop and redirect" interrupts the turn in
// flight before delivering it.
describe('a message injected into the live turn', () => {
  const injected: ChatSessionDetail = {
    session: running.session,
    messages: [
      { id: 1, role: 'user', content: 'Look at the build', created_at: '' },
      { id: 2, role: 'user', content: 'Also check the tests', created_at: '', injected: 1 },
    ],
    queued: [],
  };

  it('badges the injected message and renders both consecutive user bubbles', async () => {
    renderPanel(injected);

    expect(await screen.findByText('Look at the build')).toBeInTheDocument();
    expect(screen.getByText('Also check the tests')).toBeInTheDocument();
    expect(screen.getByText('sent mid-reply')).toBeInTheDocument();
  });

  it('does not badge a message that was not injected', async () => {
    renderPanel(injected);

    await screen.findByText('Look at the build');
    // Only one of the two user bubbles was injected.
    expect(screen.getAllByText('sent mid-reply')).toHaveLength(1);
  });
});

describe('Stop and redirect', () => {
  it('is offered only while a reply is running', async () => {
    renderPanel();
    expect(await screen.findByRole('button', { name: /Stop and redirect/ })).toBeInTheDocument();

    cleanup();
    const idle: ChatSessionDetail = {
      session: { ...running.session, status: 'idle' },
      messages: running.messages,
      queued: [],
    };
    renderPanel(idle, []);
    await screen.findByPlaceholderText(/Message Claude in Smoke/);
    expect(screen.queryByRole('button', { name: /Stop and redirect/ })).not.toBeInTheDocument();
  });

  it('interrupts the running turn and delivers the message once confirmed, naming what is running', async () => {
    const user = userEvent.setup();
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const fetchMock = renderPanel();

    const box = await screen.findByPlaceholderText(/Send another message/);
    await user.type(box, 'stop and do this instead');
    await user.click(screen.getByRole('button', { name: /Stop and redirect/ }));

    expect(confirmSpy).toHaveBeenCalledWith(expect.stringContaining('Bash npm run build'));
    await waitFor(() => {
      const sent = fetchMock.mock.calls.filter(([url]: any) => url === '/api/chat/sessions/3/redirect');
      expect(sent.map(([, o]: any) => JSON.parse(o.body).text)).toEqual(['stop and do this instead']);
    });
    expect((box as HTMLTextAreaElement).value).toBe('');
  });

  it('leaves the message in the box and sends nothing when the confirmation is declined', async () => {
    const user = userEvent.setup();
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    const fetchMock = renderPanel();

    const box = await screen.findByPlaceholderText(/Send another message/);
    await user.type(box, 'stop and do this instead');
    await user.click(screen.getByRole('button', { name: /Stop and redirect/ }));

    const sent = fetchMock.mock.calls.filter(([url]: any) => url === '/api/chat/sessions/3/redirect');
    expect(sent).toEqual([]);
    expect((box as HTMLTextAreaElement).value).toBe('stop and do this instead');
  });
});
