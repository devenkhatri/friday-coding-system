import type { ReactElement } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { BuiltinAgentsSection } from './BuiltinAgentsSection';
import type { AgentChoice, BuiltinAgent, ModelEntry } from '../../api';

const MODELS: ModelEntry[] = [
  { value: 'sonnet', label: 'Sonnet (latest)' },
  { value: 'opus', label: 'Opus (latest)' },
  { value: 'haiku', label: 'Haiku (latest)' },
  { value: 'claude-sonnet-5', label: 'Claude Sonnet 5' },
];

const fold: BuiltinAgent = {
  key: 'fold',
  label: 'Folding updates',
  description: 'Rewrites a task to take in its updates.',
  defaults: { model: 'sonnet', effort: '' },
  choice: { model: 'sonnet', effort: '' },
};
const talk: BuiltinAgent = {
  key: 'assistant_talk',
  label: 'Voice assistant, talking',
  description: 'The pass that answers you out loud.',
  defaults: { model: 'haiku', effort: 'low' },
  choice: { model: 'haiku', effort: 'low' },
};

interface Call {
  method: string;
  url: string;
  body: unknown;
}

// A stand-in server: it holds the agents, applies a PUT's choices and a reset
// the way the real route does, and records every call for the assertions.
function install(agents: BuiltinAgent[], opts: { status?: number } = {}) {
  let current = agents;
  const calls: Call[] = [];
  const reply = (status: number, data: unknown) =>
    ({ ok: status < 400, status, json: async () => data }) as unknown as Response;
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body });
    if (url === '/api/models') return reply(200, { models: MODELS, syncAvailable: false });
    if (url === '/api/builtin-agents' && method === 'GET') {
      if (opts.status) return reply(opts.status, { error: 'admin access required' });
      return reply(200, { agents: current });
    }
    if (url === '/api/builtin-agents' && method === 'PUT') {
      const { choices } = body as { choices: Record<string, AgentChoice> };
      current = current.map(a => (choices[a.key] ? { ...a, choice: choices[a.key] } : a));
      return reply(200, { agents: current });
    }
    if (url === '/api/builtin-agents/reset' && method === 'POST') {
      current = current.map(a => ({ ...a, choice: { ...a.defaults } }));
      return reply(200, { agents: current });
    }
    throw new Error(`unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls };
}

function renderWithClient(ui: ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe('Built-in agents in Settings', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('lists every agent with a model picker and an effort picker showing its current choice', async () => {
    install([fold, talk]);
    renderWithClient(<BuiltinAgentsSection />);

    expect(await screen.findByText('Folding updates')).toBeInTheDocument();
    expect(screen.getByText('Rewrites a task to take in its updates.')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Folding updates model' })).toHaveTextContent('Sonnet (latest)');
    expect(screen.getByRole('combobox', { name: 'Folding updates effort' })).toHaveTextContent('Default effort');
    expect(screen.getByRole('combobox', { name: 'Voice assistant, talking model' })).toHaveTextContent(
      'Haiku (latest)',
    );
    expect(screen.getByRole('combobox', { name: 'Voice assistant, talking effort' })).toHaveTextContent('Low');
    // Nothing has been changed, so nothing says what the default was.
    expect(screen.queryByText(/^Default:/)).not.toBeInTheDocument();
  });

  it('saves a choice the moment it is picked, and then says what the default was', async () => {
    const { calls } = install([fold]);
    const user = userEvent.setup();
    renderWithClient(<BuiltinAgentsSection />);

    await user.click(await screen.findByRole('combobox', { name: 'Folding updates model' }));
    await user.click(await screen.findByRole('option', { name: 'Opus (latest)' }));
    expect(calls.find(c => c.method === 'PUT')?.body).toEqual({ choices: { fold: { model: 'opus', effort: '' } } });
    expect(await screen.findByText('Default: Sonnet (latest), default effort')).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Folding updates model' })).toHaveTextContent('Opus (latest)');

    await user.click(screen.getByRole('combobox', { name: 'Folding updates effort' }));
    await user.click(await screen.findByRole('option', { name: 'High' }));
    expect(calls.filter(c => c.method === 'PUT').at(-1)?.body).toEqual({
      choices: { fold: { model: 'opus', effort: 'high' } },
    });
    expect(await screen.findByRole('combobox', { name: 'Folding updates effort' })).toHaveTextContent('High');
  });

  it('offers the whole model registry, with a chosen model that left it still listed', async () => {
    install([{ ...fold, choice: { model: 'claude-opus-4-1', effort: '' } }]);
    const user = userEvent.setup();
    renderWithClient(<BuiltinAgentsSection />);

    await user.click(await screen.findByRole('combobox', { name: 'Folding updates model' }));
    const names = within(await screen.findByRole('listbox'))
      .getAllByRole('option')
      .map(o => o.textContent);
    expect(names).toEqual(['claude-opus-4-1', 'Sonnet (latest)', 'Opus (latest)', 'Haiku (latest)', 'Claude Sonnet 5']);
  });

  it('puts every agent back on its default on reset', async () => {
    const { calls } = install([{ ...fold, choice: { model: 'opus', effort: 'high' } }]);
    const user = userEvent.setup();
    renderWithClient(<BuiltinAgentsSection />);

    expect(await screen.findByText('Default: Sonnet (latest), default effort')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Reset to defaults' }));
    expect(calls.some(c => c.method === 'POST' && c.url === '/api/builtin-agents/reset')).toBe(true);
    await vi.waitFor(() => expect(screen.queryByText(/^Default:/)).not.toBeInTheDocument());
    expect(screen.getByRole('combobox', { name: 'Folding updates model' })).toHaveTextContent('Sonnet (latest)');
    expect(screen.getByRole('combobox', { name: 'Folding updates effort' })).toHaveTextContent('Default effort');
  });

  it('stays out of the way when the person is not an admin', async () => {
    install([], { status: 403 });
    const { container } = renderWithClient(<BuiltinAgentsSection />);

    await vi.waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});
