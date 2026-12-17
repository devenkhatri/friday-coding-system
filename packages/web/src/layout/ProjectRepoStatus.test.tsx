import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ProjectRepoStatus } from './ProjectRepoStatus';
import type { ProjectRepoHeads, RepoHead } from '../api';

// The repo status strip shown in the window footer while a project is open.
// Everything it can do is one of the repo endpoints Settings > Repositories
// already uses, so these cases are about what the row offers to whom, and
// what it sends when it is used.

function head(over: Partial<RepoHead> = {}): RepoHead {
  return {
    repo_id: 5,
    name: 'web',
    branch: 'main',
    dirty: false,
    default_branch: 'main',
    source: 'local',
    has_remote: true,
    cloned: true,
    ...over,
  };
}

interface Call {
  method: string;
  url: string;
  body: unknown;
}

function install(heads: ProjectRepoHeads, branches = ['main', 'release']) {
  const calls: Call[] = [];
  const reply = (status: number, data: unknown) =>
    ({ ok: status < 400, status, json: async () => data }) as unknown as Response;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ method, url, body });
      if (url === '/api/projects/7/repo-heads') return reply(200, heads);
      if (url.endsWith('/branches')) return reply(200, { branches, current: 'main' });
      if (url.endsWith('/checkout')) return reply(200, { ok: true });
      if (url.endsWith('/sync')) return reply(200, { ok: true, action: 'updated' });
      throw new Error(`unhandled fetch: ${method} ${url}`);
    }),
  );
  return { calls };
}

function renderRow() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ProjectRepoStatus projectId={7} />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ProjectRepoStatus', () => {
  it('shows the branch the working copy is on, with a marker for uncommitted work', async () => {
    install({ admin: false, repos: [head({ dirty: true })] });
    renderRow();
    expect(await screen.findByText('main*')).toBeInTheDocument();
  });

  it('renders nothing for a project with no repositories', async () => {
    const { calls } = install({ admin: true, repos: [] });
    const { container } = render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ProjectRepoStatus projectId={7} />
      </QueryClientProvider>,
    );
    await vi.waitFor(() => expect(calls.length).toBe(1));
    expect(container).toBeEmptyDOMElement();
  });

  it('says so when the folder is not a clone yet', async () => {
    install({ admin: true, repos: [head({ cloned: false, branch: null, source: 'github' })] });
    renderRow();
    expect(await screen.findByText('not cloned')).toBeInTheDocument();
    // Nothing to switch to in a folder git has not written yet.
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('offers a member the branch as plain text, never a switcher', async () => {
    install({ admin: false, repos: [head()] });
    renderRow();
    expect(await screen.findByText('main')).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sync web' })).toBeEnabled();
  });

  it('lists the branches only once an admin reaches for them, then checks one out', async () => {
    const { calls } = install({ admin: true, repos: [head()] });
    const user = userEvent.setup();
    renderRow();

    const picker = await screen.findByRole('combobox', { name: /Branch of web/ });
    expect(calls.some(c => c.url.endsWith('/branches'))).toBe(false);

    await user.click(picker);
    await user.click(await screen.findByRole('option', { name: 'release' }));

    expect(calls.filter(c => c.method === 'POST')).toEqual([
      { method: 'POST', url: '/api/projects/7/repos/5/checkout', body: { branch: 'release' } },
    ]);
  });

  it('switches which repository the row is showing when the project has several', async () => {
    install({
      admin: true,
      repos: [head(), head({ repo_id: 9, name: 'api', branch: 'develop', has_remote: false })],
    });
    const user = userEvent.setup();
    renderRow();

    expect(await screen.findByRole('combobox', { name: /Branch of web/ })).toBeInTheDocument();
    await user.click(screen.getByRole('combobox', { name: /Repository this row shows/ }));
    await user.click(await screen.findByRole('option', { name: 'api' }));

    expect(await screen.findByRole('combobox', { name: /Branch of api/ })).toHaveTextContent('develop');
    // api has no remote, so there is nothing for its sync button to pull.
    expect(screen.getByRole('button', { name: 'Sync api' })).toBeDisabled();
  });

  it('pulls through the repo sync endpoint', async () => {
    const { calls } = install({ admin: true, repos: [head()] });
    const user = userEvent.setup();
    renderRow();

    await user.click(await screen.findByRole('button', { name: 'Sync web' }));

    expect(calls.filter(c => c.method === 'POST')).toEqual([
      { method: 'POST', url: '/api/projects/7/repos/5/sync', body: {} },
    ]);
  });
});
