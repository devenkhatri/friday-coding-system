import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ModelLadderSection from './ModelLadderSection';
import type { ModelEntry, ModelLadder, ProjectDetail } from '../../api';

// The project's model ladder in Settings > Runs: one row per rung, a model
// picker and an effort picker, saved the moment a choice is made.

const MODELS: ModelEntry[] = [
  { value: 'sonnet', label: 'Sonnet (latest)' },
  { value: 'opus', label: 'Opus (latest)' },
  { value: 'claude-fable-5-1', label: 'Claude Fable 5.1' },
  { value: 'claude-opus-5', label: 'Claude Opus 5' },
];

const LADDER: ModelLadder = {
  think: { model: 'claude-fable-5-1', effort: 'high' },
  build: { model: 'claude-opus-5', effort: 'high' },
  mechanical: { model: 'sonnet', effort: 'medium' },
};

function makeProject(ladder: ModelLadder | undefined, role: 'admin' | 'member' = 'admin'): ProjectDetail {
  return {
    project: {
      id: 7,
      name: 'Smoke',
      role,
      auto_run: false,
      max_concurrent: 2,
      max_run_cost: 0,
      auto_approve_plans: false,
      path: 'C:\\proj\\Smoke',
      prefix: null,
      default_repo_id: null,
      github_account: null,
      model_ladder: ladder,
    },
    repos: [],
    labels: [],
    members: [],
    workflows: [],
    spend: 0,
  };
}

interface Call {
  method: string;
  url: string;
  body: unknown;
}

function install() {
  const calls: Call[] = [];
  const reply = (status: number, data: unknown) =>
    ({ ok: status < 400, status, json: async () => data }) as unknown as Response;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (url === '/api/models') return reply(200, { models: MODELS, syncAvailable: false });
      if (url.startsWith('/api/projects/7') && method === 'PATCH') return reply(200, { ok: true });
      throw new Error(`unhandled fetch: ${method} ${url}`);
    }),
  );
  return { calls };
}

function renderSection(project: ProjectDetail) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/projects/7/settings/runs']}>
        <Routes>
          <Route path="/projects/:projectId/settings/:tab" element={<Outlet context={project} />}>
            <Route index element={<ModelLadderSection />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe('the model ladder in project settings', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows every rung with the model and effort it currently runs at', async () => {
    install();
    renderSection(makeProject(LADDER));

    expect(await screen.findByText('Model ladder')).toBeInTheDocument();
    expect(screen.getByText('Planning, judging, investigating.')).toBeInTheDocument();
    // The Build rung covers a verify stage whatever the product is - web,
    // mobile, desktop, or a change proved some other way (task #123), so this
    // copy must not promise a browser.
    expect(screen.getByText('Implementing, fixing, verifying the change.')).toBeInTheDocument();
    expect(await screen.findByRole('combobox', { name: 'Think model' })).toHaveTextContent('Claude Fable 5.1');
    expect(screen.getByRole('combobox', { name: 'Think effort' })).toHaveTextContent('High');
    expect(screen.getByRole('combobox', { name: 'Build model' })).toHaveTextContent('Claude Opus 5');
    expect(screen.getByRole('combobox', { name: 'Mechanical model' })).toHaveTextContent('Sonnet (latest)');
    expect(screen.getByRole('combobox', { name: 'Mechanical effort' })).toHaveTextContent('Medium');
  });

  it('patches just the rung that changed, model and effort alike', async () => {
    const { calls } = install();
    const user = userEvent.setup();
    renderSection(makeProject(LADDER));

    await user.click(await screen.findByRole('combobox', { name: 'Build model' }));
    await user.click(await screen.findByRole('option', { name: 'Opus (latest)' }));
    expect(calls.filter(c => c.method === 'PATCH').at(-1)).toMatchObject({
      url: '/api/projects/7',
      body: { model_ladder: { build: { model: 'opus', effort: 'high' } } },
    });

    await user.click(screen.getByRole('combobox', { name: 'Think effort' }));
    await user.click(await screen.findByRole('option', { name: 'Max' }));
    expect(calls.filter(c => c.method === 'PATCH').at(-1)?.body).toEqual({
      model_ladder: { think: { model: 'claude-fable-5-1', effort: 'max' } },
    });
  });

  it('keeps a model that has left the registry listed, so a rung never loses its choice', async () => {
    install();
    const user = userEvent.setup();
    renderSection(makeProject({ ...LADDER, build: { model: 'claude-opus-4-1', effort: '' } }));

    // An empty effort reads as the CLI's own default, the same as elsewhere.
    expect(await screen.findByRole('combobox', { name: 'Build effort' })).toHaveTextContent('Default effort');

    await user.click(screen.getByRole('combobox', { name: 'Build model' }));
    const names = within(await screen.findByRole('listbox'))
      .getAllByRole('option')
      .map(o => o.textContent);
    expect(names[0]).toBe('claude-opus-4-1');
  });

  it('is read-only for a member', async () => {
    install();
    renderSection(makeProject(LADDER, 'member'));
    expect(await screen.findByRole('combobox', { name: 'Think model' })).toBeDisabled();
  });

  it('stays out of the way when the server sent no ladder', () => {
    install();
    const { container } = renderSection(makeProject(undefined));
    expect(container).toBeEmptyDOMElement();
  });
});
