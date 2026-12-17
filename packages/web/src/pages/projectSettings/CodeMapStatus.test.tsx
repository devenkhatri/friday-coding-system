import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CodeMapStatus } from './CodeMapStatus';
import type { CodeMapStatus as CodeMapStatusRow, Repo } from '../../api';

// docs/code-map-plan.md: the badge and button a repo row gets once it has, or
// could have, a docs/map/ folder. `useCodeMap` itself is exercised through
// RepositoriesTab (packages/web/src/pages/ProjectSettings.test.tsx); these
// cases drive the component directly with the row it would be handed.

function makeRepo(over: Partial<Repo> = {}): Repo {
  return {
    id: 5,
    project_id: 7,
    name: 'web',
    path: 'C:\\proj\\web',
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
    ...over,
  };
}

function makeRow(over: Partial<CodeMapStatusRow> = {}): CodeMapStatusRow {
  return {
    repo_id: 5,
    name: 'web',
    present: true,
    areas: 6,
    stale: 0,
    uncovered: 0,
    synced_at: '2026-09-15T00:00:00Z',
    synced_sha: 'abc1234',
    pushed: true,
    error: null,
    cost_usd: 0.12,
    ...over,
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
      if (url === '/api/projects/7/code-map/sync' && method === 'POST')
        return reply(202, { running: false, repos: [makeRow()] });
      throw new Error(`unhandled fetch: ${method} ${url}`);
    }),
  );
  return { calls };
}

function renderStatus(props: { row: CodeMapStatusRow | undefined; running?: boolean; isAdmin?: boolean; repo?: Repo }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const invalidate = vi.spyOn(qc, 'invalidateQueries');
  render(
    <QueryClientProvider client={qc}>
      <CodeMapStatus
        projectId="7"
        repo={props.repo ?? makeRepo()}
        row={props.row}
        running={props.running ?? false}
        isAdmin={props.isAdmin ?? true}
      />
    </QueryClientProvider>,
  );
  return { invalidate };
}

describe('CodeMapStatus badge', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('renders nothing yet while the code map query has not answered for this repo', () => {
    const { container } = render(
      <QueryClientProvider client={new QueryClient()}>
        <CodeMapStatus projectId="7" repo={makeRepo()} row={undefined} running={false} isAdmin={true} />
      </QueryClientProvider>,
    );
    expect(container.querySelector('span')).not.toBeInTheDocument();
  });

  it('says there is no map yet when the repo has none', () => {
    renderStatus({ row: makeRow({ present: false, areas: 0, stale: 0, synced_at: null, synced_sha: null }) });
    expect(screen.getByText('no code map yet')).toBeInTheDocument();
  });

  it('says the map is current when nothing is stale and nothing failed', () => {
    renderStatus({ row: makeRow() });
    expect(screen.getByText('map current')).toBeInTheDocument();
  });

  it('counts stale areas', () => {
    renderStatus({ row: makeRow({ stale: 3 }) });
    expect(screen.getByText('3 areas stale')).toBeInTheDocument();
  });

  it('keeps the singular for exactly one stale area', () => {
    renderStatus({ row: makeRow({ stale: 1 }) });
    expect(screen.getByText('1 area stale')).toBeInTheDocument();
  });

  it('flags a push the base-branch catch-up could not land, with the error in the title', () => {
    renderStatus({ row: makeRow({ pushed: false, error: 'remote rejected: non-fast-forward' }) });
    const badge = screen.getByText('map push refused');
    expect(badge.closest('span[title]')).toHaveAttribute('title', 'remote rejected: non-fast-forward');
  });

  it('flags a generic failure when a present map errors on something other than its push', () => {
    // pushed stays true from the map's last successful sync, so the more
    // specific "push refused" badge does not apply here - this run's error
    // struck before it ever reached the push.
    renderStatus({ row: makeRow({ present: true, pushed: true, error: 'the agent timed out' }) });
    const badge = screen.getByText('map failed');
    expect(badge.closest('span[title]')).toHaveAttribute('title', 'the agent timed out');
  });

  it('reads a missing map as "no map yet" even when the last attempt to write one errored', () => {
    // !present wins over everything else - the button still says Generate,
    // and this badge does too, rather than surfacing the bootstrap failure.
    renderStatus({ row: makeRow({ present: false, synced_at: null, pushed: false, error: 'the agent timed out' }) });
    expect(screen.getByText('no code map yet')).toBeInTheDocument();
    expect(screen.queryByText('map failed')).not.toBeInTheDocument();
  });

  it('names uncovered source files in the badge title', () => {
    renderStatus({ row: makeRow({ uncovered: 3 }) });
    const badge = screen.getByText('map current');
    expect(badge.closest('span[title]')).toHaveAttribute('title', '3 source files no area covers');
  });

  it('adds a second badge once uncovered files reach the threshold', () => {
    renderStatus({ row: makeRow({ uncovered: 12 }) });
    expect(screen.getByText('map current').closest('span[title]')).toHaveAttribute(
      'title',
      '12 source files no area covers',
    );
    expect(screen.getByText('12 files uncovered')).toBeInTheDocument();
  });

  it('leaves out the second badge below the threshold', () => {
    renderStatus({ row: makeRow({ uncovered: 9 }) });
    expect(screen.getByText('map current').closest('span[title]')).toHaveAttribute(
      'title',
      '9 source files no area covers',
    );
    expect(screen.queryByText(/files uncovered/)).not.toBeInTheDocument();
  });

  it('shows nothing about uncovered files when there is no map', () => {
    renderStatus({
      row: makeRow({ present: false, areas: 0, stale: 0, uncovered: 12, synced_at: null, synced_sha: null }),
    });
    const badge = screen.getByText('no code map yet');
    expect(badge.closest('span[title]')).not.toBeInTheDocument();
    expect(screen.queryByText(/files uncovered/)).not.toBeInTheDocument();
  });
});

describe('CodeMapStatus button', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('offers to generate when there is no map yet', () => {
    renderStatus({ row: makeRow({ present: false, synced_at: null }) });
    expect(screen.getByRole('button', { name: 'Generate code map for web' })).toBeInTheDocument();
  });

  it('offers to refresh once a map exists', () => {
    renderStatus({ row: makeRow() });
    expect(screen.getByRole('button', { name: 'Refresh code map for web' })).toBeInTheDocument();
  });

  it('is hidden for a non-admin', () => {
    renderStatus({ row: makeRow(), isAdmin: false });
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('is disabled and pulses while a generation or refresh is running', () => {
    renderStatus({ row: makeRow(), running: true });
    const button = screen.getByRole('button', { name: 'Refresh code map for web' });
    expect(button).toBeDisabled();
    expect(button.querySelector('svg')).toHaveClass('animate-pulse');
  });

  it('posts the repo id and invalidates the code map query on click', async () => {
    const user = userEvent.setup();
    const { calls } = install();
    const { invalidate } = renderStatus({ row: makeRow() });

    await user.click(screen.getByRole('button', { name: 'Refresh code map for web' }));

    expect(calls).toEqual([{ method: 'POST', url: '/api/projects/7/code-map/sync', body: { repo_id: 5 } }]);
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ['code-map', 7] });
  });
});
