import type { ReactElement } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { UsageTiles } from './usage';
import type { ClaudeUsage, PlanLimits } from '../api';

const NO_LIMITS: PlanLimits = { plan: null, buckets: [], unavailable: null };

function installUsage(usage: ClaudeUsage | { error: string; status: number }) {
  const fetchMock = vi.fn(async (url: string) => {
    if (url !== '/api/usage') throw new Error(`unhandled fetch: ${url}`);
    const status = 'error' in usage ? usage.status : 200;
    return { ok: status < 400, status, json: async () => usage } as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderWithClient(ui: ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

describe('Claude usage tiles', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('shows the spend recorded today, all time, and what is running now', async () => {
    installUsage({
      since: '2026-08-28T00:00:00.000Z',
      active_runs: 2,
      today: { cost_usd: 1.234, runs: 3, chats: 1 },
      total: { cost_usd: 42.5, runs: 120, chats: 9 },
      plan_limits: NO_LIMITS,
    });
    renderWithClient(<UsageTiles />);

    expect(await screen.findByText('$1.23')).toBeInTheDocument();
    expect(screen.getByText('$42.50')).toBeInTheDocument();
    expect(screen.getByText('3 runs · 1 chat')).toBeInTheDocument();
    expect(screen.getByText('120 runs · 9 chats')).toBeInTheDocument();
    expect(screen.getByText('2')).toBeInTheDocument();
    expect(screen.getByText('runs in flight')).toBeInTheDocument();
  });

  it('shows each plan limit as a percentage alongside the spend', async () => {
    const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    installUsage({
      since: '2026-08-28T00:00:00.000Z',
      active_runs: 0,
      today: { cost_usd: 1, runs: 1, chats: 0 },
      total: { cost_usd: 1, runs: 1, chats: 0 },
      plan_limits: {
        plan: 'max',
        unavailable: null,
        buckets: [
          { id: 'session', label: 'Session (5h)', percent: 4, resets_at: inHours(2) },
          { id: 'weekly_all', label: 'Weekly (all models)', percent: 74, resets_at: inHours(72) },
          { id: 'weekly_fable', label: 'Weekly (Fable)', percent: 35, resets_at: null },
        ],
      },
    });
    renderWithClient(<UsageTiles />);

    expect(await screen.findByText('Plan limits · Max')).toBeInTheDocument();
    expect(screen.getByText('Session (5h)')).toBeInTheDocument();
    expect(screen.getByText('4%')).toBeInTheDocument();
    expect(screen.getByText('Weekly (all models)')).toBeInTheDocument();
    expect(screen.getByText('74%')).toBeInTheDocument();
    expect(screen.getByText('Weekly (Fable)')).toBeInTheDocument();
    expect(screen.getByText('35%')).toBeInTheDocument();
    expect(screen.getByText('resets in 2h')).toBeInTheDocument();
    expect(screen.getByText('resets in 3d')).toBeInTheDocument();
    // The dollar figures stay put; percentages are additive.
    expect(screen.getAllByText('$1.00')).toHaveLength(2);
  });

  it('says why there is no percentage rather than inventing one', async () => {
    installUsage({
      since: '2026-08-28T00:00:00.000Z',
      active_runs: 0,
      today: { cost_usd: 0, runs: 0, chats: 0 },
      total: { cost_usd: 0, runs: 0, chats: 0 },
      plan_limits: {
        plan: null,
        buckets: [],
        unavailable: 'no claude login was found on this machine - run "claude login"',
      },
    });
    const { container } = renderWithClient(<UsageTiles />);

    await screen.findAllByText('$0.00');
    expect(container.textContent).toContain(
      'Plan limit percentages are unavailable: no claude login was found on this machine',
    );
    expect(screen.queryByText(/^Plan limits/)).not.toBeInTheDocument();
  });

  it('stays out of the way when usage is not available to this user', async () => {
    installUsage({ error: 'admin access required', status: 403 });
    const { container } = renderWithClient(<UsageTiles />);

    await vi.waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});
