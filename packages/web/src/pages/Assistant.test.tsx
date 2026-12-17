import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, Link } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AssistantProvider } from '../assistant/AssistantProvider';
import Assistant from './Assistant';

// Task #145: the full-screen page is an extra surface onto the one conversation
// the corner orb already holds. What matters is that it is the same conversation
// (one provider, one turn list, one /api/assistant/say), that the corner stands
// down while the page is open, and that leaving the page does not end the
// conversation it was showing.

vi.mock('../App', () => ({
  useUser: () => ({ id: 1, email: 'a@b.com', name: 'Ada Lovelace', role: 'owner', avatar_color: '#6e8bff' }),
}));

const REPLY = {
  session_id: 1,
  turn_id: 5,
  say: 'Nothing is waiting on you.',
  done: false,
  cost_usd: 0,
  actions: [{ type: 'read_board', ok: true, label: 'Read the board', project_id: 7 }],
  ui: [],
};

function renderPage(at = '/assistant', turns: unknown[] = []) {
  const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
    const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
    if (url === '/api/assistant/session') return json({ session: null, turns });
    if (url === '/api/assistant/say') return json(REPLY);
    if (url === '/api/assistant/end') return json({ ok: true });
    if (url === '/api/assistant/prewarm') return json({ ok: true });
    if (url.startsWith('/api/assistant/status')) return json({ talk: 'ready', query: 'ready', ready: true });
    if (url.startsWith('/api/assistant/vocabulary')) return json({ words: [] });
    throw new Error(`unhandled fetch: ${opts.method ?? 'GET'} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[at]}>
        <AssistantProvider>
          <Routes>
            <Route path="/assistant" element={<Assistant />} />
            <Route path="/elsewhere" element={<div>another page</div>} />
          </Routes>
          <Link to="/elsewhere">leave</Link>
        </AssistantProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return fetchMock;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the full-screen assistant page', () => {
  it('sends what was typed to the same conversation and shows the reply with its action chip', async () => {
    const user = userEvent.setup();
    const fetchMock = renderPage();

    const box = await screen.findByPlaceholderText('Type what you want done');
    await user.type(box, "what's waiting on me?{Enter}");

    expect(await screen.findByText('Nothing is waiting on you.')).toBeInTheDocument();
    expect(screen.getByText("what's waiting on me?")).toBeInTheDocument();
    expect(screen.getByText('Read the board')).toBeInTheDocument();
    const said = fetchMock.mock.calls.find(c => c[0] === '/api/assistant/say');
    expect(said).toBeTruthy();
  });

  it('loads the conversation the corner panel would, without the person opening anything', async () => {
    renderPage('/assistant', [
      { id: 1, role: 'user', text: 'move the login task to ready', actions: [], created_at: '' },
      { id: 2, role: 'assistant', text: 'Moved it.', actions: [], created_at: '' },
    ]);

    expect(await screen.findByText('Moved it.')).toBeInTheDocument();
    expect(screen.getByText('move the login task to ready')).toBeInTheDocument();
  });

  it('stands the floating orb and panel down while it is open, and brings them back on the way out', async () => {
    const user = userEvent.setup();
    renderPage();

    await screen.findByPlaceholderText('Type what you want done');
    expect(screen.queryByRole('button', { name: 'Open Friday assistant' })).not.toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Friday assistant' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('link', { name: 'leave' }));

    // The conversation is still open, so what comes back in the corner is the
    // panel holding it - not a closed orb that lost it.
    expect(await screen.findByText('another page')).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Friday assistant' })).toBeInTheDocument();
  });

  it('puts the cursor in the box on Ctrl+K rather than opening a panel over itself', async () => {
    const user = userEvent.setup();
    renderPage();

    const box = await screen.findByPlaceholderText('Type what you want done');
    box.blur();
    expect(box).not.toHaveFocus();

    await user.keyboard('{Control>}k{/Control}');

    expect(box).toHaveFocus();
    expect(screen.queryByRole('dialog', { name: 'Friday assistant' })).not.toBeInTheDocument();
  });

  it('does not let Escape close the conversation out from under the page', async () => {
    const user = userEvent.setup();
    renderPage();

    const box = await screen.findByPlaceholderText('Type what you want done');
    await user.type(box, 'half a sentence');
    await user.keyboard('{Escape}');

    expect(screen.getByPlaceholderText('Type what you want done')).toHaveValue('half a sentence');
    expect(screen.queryByRole('button', { name: 'Open Friday assistant' })).not.toBeInTheDocument();
    // "Esc to close" is the corner panel's hint; there is nothing here to close.
    expect(screen.queryByText('Esc to close')).not.toBeInTheDocument();
  });
});
