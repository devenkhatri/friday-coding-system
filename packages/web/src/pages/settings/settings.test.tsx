import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import SystemSettings from '../SystemSettings';
import type {
  ClaudeUsage,
  DoctorReport,
  GhAccountRoster,
  PlanLimits,
  ProjectUsage,
  SetupOverview,
  User,
} from '../../api';

// The tabbed settings page: where /settings lands for each kind of person, that
// the doctor's cache is what a plain visit shows, and that a tab which edits the
// settings record saves only through its own unsaved-changes bar.

const me = vi.hoisted(() => ({
  id: 1,
  email: 'owner@example.com',
  name: 'Ada Lovelace',
  role: 'owner',
  avatar_color: '#6e8bff',
}));

vi.mock('../../App', () => ({ useUser: () => me }));

const NO_LIMITS: PlanLimits = { plan: null, buckets: [], unavailable: null };
const USAGE: ClaudeUsage = {
  since: '2026-09-05T00:00:00.000Z',
  active_runs: 0,
  today: { cost_usd: 0, runs: 0, chats: 0 },
  total: { cost_usd: 0, runs: 0, chats: 0 },
  plan_limits: NO_LIMITS,
};
const NO_ACCOUNTS: GhAccountRoster = { available: false, accounts: [], orphaned: [] };
// The Health tab's other query: what this machine can set up on its own. Neither
// report below has a row that needs fixing, so an empty catalogue is enough here;
// health.test.tsx is where the steps themselves are exercised.
const SETUP: SetupOverview = {
  platform: 'linux',
  steps: [],
  active: null,
  git_identity: { name: 'Ada Lovelace', email: 'owner@example.com' },
};
const PROJECT_USAGE: ProjectUsage = {
  since_7d: '2026-08-29T00:00:00.000Z',
  since_30d: '2026-08-06T00:00:00.000Z',
  projects: [
    {
      project_id: 1,
      project_name: 'Friday',
      today_usd: 1.5,
      week_usd: 9,
      month_usd: 30.25,
      total_usd: 99.5,
      runs_total: 42,
    },
    { project_id: 2, project_name: 'Smoke', today_usd: 0, week_usd: 0, month_usd: 0, total_usd: 0, runs_total: 0 },
  ],
};

const CHECKED: DoctorReport = {
  ok: true,
  checks: [{ id: 'node', label: 'Node.js', group: 'agents', required: true, ok: true, detail: 'v22.0.0', hint: '' }],
  checked_at: '2026-09-05T00:00:00.000Z',
};
const REFRESHED: DoctorReport = {
  ok: true,
  checks: [
    {
      id: 'node',
      label: 'Node.js',
      group: 'agents',
      required: true,
      ok: true,
      detail: 'v22.1.0 (just installed)',
      hint: '',
    },
  ],
  checked_at: '2026-09-05T00:10:00.000Z',
};

const USERS: User[] = [
  { id: 1, email: 'owner@example.com', name: 'Ada Lovelace', role: 'owner', avatar_color: '#6e8bff' },
  { id: 2, email: 'grace@example.com', name: 'Grace Hopper', role: 'member', avatar_color: '#3fce7c' },
];

interface MockOptions {
  doctor?: DoctorReport;
  refreshed?: DoctorReport;
  users?: User[];
  settings?: Record<string, string>;
}

// One fetch stub covering every endpoint any tab reaches for, with the settings
// record kept in memory so a PUT is visible to the refetch that follows it.
function installFetchMock(options: MockOptions = {}) {
  const doctor = options.doctor ?? CHECKED;
  const refreshed = options.refreshed ?? REFRESHED;
  const users = options.users ?? USERS;
  let settings: Record<string, string> = { marketplace_url: 'https://old.example', google_client_id: '' };
  if (options.settings) settings = { ...options.settings };

  const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;
  const fetchMock = vi.fn(async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? 'GET';
    if (url === '/api/doctor' && method === 'GET') return json(doctor);
    if (url === '/api/doctor/refresh' && method === 'POST') return json(refreshed);
    if (url === '/api/tunnel') return json({ status: 'stopped', url: null, error: null, installed: false });
    if (url === '/api/computer/settings' && method === 'GET') return json({ policy: { medium: 'auto' } });
    if (url === '/api/usage') return json(USAGE);
    if (url === '/api/usage/projects') return json(PROJECT_USAGE);
    // Media providers and media spend have their own tests (MediaSettings.test.tsx);
    // here they only need to answer with nothing.
    if (url === '/api/media-providers') return json({ providers: [], models: [] });
    if (url === '/api/usage/media') {
      return json({
        totals: { total_usd: 0, month_usd: 0, week_usd: 0, today_usd: 0, jobs: 0 },
        by_provider: [],
        by_project: [],
        by_day: [],
      });
    }
    if (url === '/api/models') return json({ models: [], syncAvailable: false });
    if (url === '/api/github/accounts') return json(NO_ACCOUNTS);
    if (url === '/api/setup' && method === 'GET') return json(SETUP);
    if (url === '/api/users') return json(users);
    if (/^\/api\/users\/\d+\/role$/.test(url) && method === 'PUT') return json(users[1]);
    if (url === '/api/settings' && method === 'GET') return json(settings);
    if (url === '/api/settings' && method === 'PUT') {
      settings = { ...settings, ...(JSON.parse(init.body ?? '{}') as Record<string, string>) };
      return json({ ok: true });
    }
    throw new Error(`unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderPage(path = '/settings') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route path="/settings" element={<SystemSettings />} />
          <Route path="/settings/:tab" element={<SystemSettings />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  me.role = 'owner';
  me.id = 1;
});

describe('Settings tabs', () => {
  it('lands an instance admin on Health, with every tab in the rail', async () => {
    installFetchMock();
    renderPage();

    // Settle on the Health tab's own text first: a findByRole('heading', ...) on
    // this fully rendered page has to compute an accessible name for every
    // element on every poll, which under a loaded test run was seen to miss the
    // default 1s timeout. Once the text is there the heading is too, so the role
    // lookup below is one synchronous check.
    await screen.findByText('Run tasks');
    expect(screen.getByRole('heading', { name: 'Run tasks' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Health' })).toHaveAttribute('href', '/settings/health');
    expect(screen.getByRole('link', { name: 'Personal' })).toBeInTheDocument();
  });

  it('lands a member on Personal and offers no admin tab', async () => {
    me.role = 'member';
    installFetchMock();
    renderPage();

    expect(await screen.findByText('Appearance')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Personal' })).toBeInTheDocument();
    for (const label of ['Health', 'People', 'Agents', 'Usage', 'Integrations', 'Access'])
      expect(screen.queryByRole('link', { name: label })).not.toBeInTheDocument();
  });

  it('sends a member who opens an admin tab back to Personal', async () => {
    me.role = 'member';
    installFetchMock();
    renderPage('/settings/people');

    expect(await screen.findByText('Appearance')).toBeInTheDocument();
    expect(screen.queryByText('Invite links')).not.toBeInTheDocument();
  });
});

describe('Health tab', () => {
  it('shows the cached report from a plain visit, without asking the server to refresh it', async () => {
    const fetchMock = installFetchMock();
    renderPage('/settings/health');

    expect(await screen.findByText('v22.0.0')).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/doctor/refresh')).toBe(false);
  });

  it('Re-check posts to the refresh endpoint and shows what it comes back with', async () => {
    const fetchMock = installFetchMock();
    const user = userEvent.setup();
    renderPage('/settings/health');

    await screen.findByText('v22.0.0');
    await user.click(screen.getByRole('button', { name: /re-check/i }));

    expect(await screen.findByText('v22.1.0 (just installed)')).toBeInTheDocument();
    expect(
      fetchMock.mock.calls.some(([url, init]) => url === '/api/doctor/refresh' && (init?.method ?? 'GET') === 'POST'),
    ).toBe(true);
  });
});

describe('Integrations tab', () => {
  it('shows the unsaved bar while a field differs, PUTs the merged record, and clears it', async () => {
    const fetchMock = installFetchMock();
    const user = userEvent.setup();
    renderPage('/settings/integrations');

    const field = await screen.findByDisplayValue('https://old.example');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();

    await user.clear(field);
    await user.type(field, 'https://new.example');
    expect(screen.getByRole('status')).toHaveTextContent('Unsaved changes');

    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(screen.queryByRole('status')).not.toBeInTheDocument());
    const put = fetchMock.mock.calls.find(([url, init]) => url === '/api/settings' && init?.method === 'PUT');
    expect(put).toBeTruthy();
    // The merged record: the edited field plus everything the tab did not touch.
    expect(JSON.parse((put![1] as { body: string }).body)).toEqual({
      marketplace_url: 'https://new.example',
      google_client_id: '',
    });
  });

  it('Discard puts the server copy back', async () => {
    installFetchMock();
    const user = userEvent.setup();
    renderPage('/settings/integrations');

    const field = await screen.findByDisplayValue('https://old.example');
    await user.type(field, '/changed');
    await user.click(screen.getByRole('button', { name: 'Discard' }));

    expect(field).toHaveValue('https://old.example');
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('offers the Google redirect URI against this origin rather than a hardcoded one', async () => {
    installFetchMock();
    renderPage('/settings/integrations');

    expect(await screen.findByText(new RegExp(`${location.origin}/api/auth/google/callback`))).toBeInTheDocument();
  });
});

describe('People tab', () => {
  it('sends the chosen role to the role endpoint', async () => {
    const fetchMock = installFetchMock();
    const user = userEvent.setup();
    renderPage('/settings/people');

    await user.click(await screen.findByRole('combobox', { name: 'Role for Grace Hopper' }));
    await user.click(screen.getByRole('option', { name: 'admin' }));

    await waitFor(() => {
      const put = fetchMock.mock.calls.find(([url, init]) => url === '/api/users/2/role' && init?.method === 'PUT');
      expect(put).toBeTruthy();
      expect(JSON.parse((put![1] as { body: string }).body)).toEqual({ role: 'admin' });
    });
  });

  it('leaves your own row without a role control or a remove button', async () => {
    installFetchMock();
    renderPage('/settings/people');

    await screen.findByText('Ada Lovelace');
    expect(screen.queryByRole('combobox', { name: 'Role for Ada Lovelace' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove Ada Lovelace' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove Grace Hopper' })).toBeInTheDocument();
  });

  it("leaves an owner's row alone for a mere admin, who the server would refuse anyway", async () => {
    me.id = 3;
    me.role = 'admin';
    installFetchMock({
      users: [
        ...USERS,
        { id: 3, email: 'admin@example.com', name: 'Alan Turing', role: 'admin', avatar_color: '#f2b13d' },
      ],
    });
    renderPage('/settings/people');

    expect(await screen.findByRole('combobox', { name: 'Role for Ada Lovelace' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Remove Ada Lovelace' })).toBeDisabled();
    // A member's row is still theirs to move.
    expect(screen.getByRole('combobox', { name: 'Role for Grace Hopper' })).toBeEnabled();
  });

  it('removes another account after a confirmation', async () => {
    const fetchMock = installFetchMock();
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    const user = userEvent.setup();
    renderPage('/settings/people');

    await user.click(await screen.findByRole('button', { name: 'Remove Grace Hopper' }));

    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([url, init]) => url === '/api/users/2' && init?.method === 'DELETE')).toBe(
        true,
      ),
    );
  });
});

describe('Usage tab', () => {
  it('renders one row per project with its spend across every window', async () => {
    installFetchMock();
    renderPage('/settings/usage');

    const row = (await screen.findByText('Friday')).closest('tr')!;
    expect(row).toHaveTextContent('$1.50');
    expect(row).toHaveTextContent('$9.00');
    expect(row).toHaveTextContent('$30.25');
    expect(row).toHaveTextContent('$99.50');
    expect(row).toHaveTextContent('42');
    expect(screen.getByText('Smoke')).toBeInTheDocument();
  });
});

describe('Personal tab', () => {
  beforeEach(() => {
    me.role = 'member';
  });

  it('holds appearance, notifications and the password form a member can reach', async () => {
    installFetchMock();
    renderPage('/settings/personal');

    expect(await screen.findByText('Appearance')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Light/ })).toBeInTheDocument();
    expect(screen.getByText('Notifications')).toBeInTheDocument();
    expect(screen.getByLabelText('Current password')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Change password' })).toBeInTheDocument();
  });
});
