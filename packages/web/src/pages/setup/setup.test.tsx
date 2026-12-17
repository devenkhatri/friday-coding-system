import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { Check, DoctorReport, GitIdentity, SetupStepId, SetupStepInfo } from '../../api';
import { ToastProvider } from '../../ui';
import MachineSetup from './index';

// The first-run setup page: the same rows the Health tab shows, reordered by
// importance instead of by tool name, with a button that only unlocks once
// every required row is ready. The fetch harness below is the same shape as
// pages/settings/health/health.test.tsx, since this page reuses that tab's
// CheckRow/StepPanel and hits the same endpoints.

const currentUser = vi.hoisted(() => ({ role: 'owner' }));

vi.mock('../../App', () => ({
  useUser: () => ({
    id: 1,
    email: 'ada@example.com',
    name: 'Ada Lovelace',
    role: currentUser.role,
    avatar_color: '#6e8bff',
  }),
}));

const chk = (id: string, label: string, group: Check['group'], required: boolean, rest: Partial<Check>): Check => ({
  id,
  label,
  group,
  required,
  ok: false,
  detail: '',
  hint: '',
  ...rest,
});

// A machine part-way through setup: Git and the Git identity missing, Claude
// already signed in, GitHub and the browser optional and absent, MCP already
// connected. Node is ok, so it should never appear on this page at all.
const CHECKS: Check[] = [
  chk('node', 'Node.js', 'agents', true, { ok: true, detail: 'v22.0.0' }),
  chk('git', 'Git', 'agents', true, {
    detail: 'Not installed',
    hint: 'Press Install to add it.',
    fix: 'install-git',
  }),
  chk('git-identity', 'Your name on commits', 'agents', true, {
    detail: 'Not set',
    hint: 'Enter yours below.',
  }),
  chk('claude', 'Claude account', 'agents', true, { ok: true, detail: 'Signed in as ada@example.com' }),
  chk('gh', 'GitHub account', 'github', false, {
    detail: 'Not installed',
    hint: 'Sign in to push changes.',
    fix: 'sign-in-github',
  }),
  chk('browser', 'Browser for checking apps', 'verification', false, {
    detail: 'Not installed',
    hint: 'Press Install to add it.',
    fix: 'install-browser',
  }),
  chk('mcp', 'Connected tools', 'tools', false, { ok: true, detail: 'Connected: linear' }),
];

function makeDoctor(over: Record<string, Partial<Check>> = {}): DoctorReport {
  const checks = CHECKS.map(c => ({ ...c, ...over[c.id] }));
  return { ok: checks.filter(c => c.required).every(c => c.ok), checks, checked_at: '2026-09-06T00:00:00.000Z' };
}

const ALL_STEPS: SetupStepId[] = [
  'install-git',
  'install-claude',
  'install-gh',
  'install-browser',
  'sign-in-claude',
  'sign-in-github',
];

function makeSteps(): SetupStepInfo[] {
  return ALL_STEPS.map(id => ({ id, available: true, reason: '', terminal: '' }));
}

function installFetchMock(options: { reports?: DoctorReport[]; identity?: GitIdentity } = {}) {
  const reports = options.reports ?? [makeDoctor()];
  const identity: GitIdentity = options.identity ?? { name: '', email: '' };
  let reportTick = 0;

  const at = <T,>(list: T[], i: number): T => list[Math.min(i, list.length - 1)];
  const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;

  const fetchMock = vi.fn(async (url: string, init: { method?: string } = {}) => {
    const method = init.method ?? 'GET';
    if (url === '/api/doctor' && method === 'GET') return json(at(reports, reportTick++));
    if (url === '/api/doctor/refresh' && method === 'POST') return json(at(reports, reportTick++));
    if (url === '/api/setup' && method === 'GET') {
      return json({ platform: 'win32', steps: makeSteps(), active: null, git_identity: identity });
    }
    throw new Error(`unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderSetup(initialEntries: string[] = ['/setup']) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter initialEntries={initialEntries}>
          <Routes>
            <Route path="/setup" element={<MachineSetup />} />
            <Route path="/" element={<div>Dashboard marker</div>} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  currentUser.role = 'owner';
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Needed to run tasks', () => {
  it('shows a failing required row and keeps Go to Friday disabled', async () => {
    installFetchMock();
    renderSetup();

    const heading = await screen.findByRole('heading', { name: 'Needed to run tasks' });
    const section = heading.closest('section') as HTMLElement;
    expect(within(section).getByText('Git')).toBeInTheDocument();
    expect(within(section).getByRole('button', { name: /install/i })).toBeInTheDocument();

    const goButton = screen.getByRole('button', { name: 'Go to Friday' });
    expect(goButton).toBeDisabled();
    expect(goButton).toHaveAttribute('title', 'Finish the items above first');
  });
});

describe('Go to Friday', () => {
  it('is enabled and navigates to / once every required check is ok', async () => {
    installFetchMock({
      reports: [
        makeDoctor({
          git: { ok: true, detail: 'git version 2.47.0', hint: '', fix: undefined },
          'git-identity': { ok: true, detail: 'Ada Lovelace <ada@example.com>', hint: '' },
        }),
      ],
    });
    const user = userEvent.setup();
    renderSetup();

    // The button starts disabled while the doctor report is still loading; wait
    // for a sentence that only appears once every required row is ok before
    // trusting its enabled state.
    expect(await screen.findByText('Ready to run tasks; 2 optional items are not set up.')).toBeInTheDocument();
    const goButton = screen.getByRole('button', { name: 'Go to Friday' });
    expect(goButton).toBeEnabled();

    await user.click(goButton);
    expect(await screen.findByText('Dashboard marker')).toBeInTheDocument();
  });

  it('also navigates to / from Skip for now while required rows are still missing', async () => {
    installFetchMock();
    const user = userEvent.setup();
    renderSetup();

    await user.click(await screen.findByRole('button', { name: 'Skip for now' }));
    expect(await screen.findByText('Dashboard marker')).toBeInTheDocument();
  });
});

describe('Recommended and Optional', () => {
  it('sorts the non-required rows under their own headings', async () => {
    installFetchMock();
    renderSetup();

    const recommended = await screen.findByRole('heading', { name: 'Recommended' });
    expect(within(recommended.closest('section') as HTMLElement).getByText('GitHub account')).toBeInTheDocument();

    const optional = screen.getByRole('heading', { name: 'Optional' });
    expect(
      within(optional.closest('section') as HTMLElement).getByText('Browser for checking apps'),
    ).toBeInTheDocument();
  });
});

describe('Already ready', () => {
  it('is collapsed until Show is pressed, and never lists Node while it is ok', async () => {
    installFetchMock();
    const user = userEvent.setup();
    renderSetup();

    expect(await screen.findByRole('heading', { name: 'Already ready' })).toBeInTheDocument();
    expect(screen.queryByText('Claude account')).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Show' }));
    expect(await screen.findByText('Claude account')).toBeInTheDocument();
    expect(screen.getByText('Connected tools')).toBeInTheDocument();
    expect(screen.queryByText('Node.js')).not.toBeInTheDocument();
  });
});

describe('Access', () => {
  it('sends a member straight to the dashboard', async () => {
    currentUser.role = 'member';
    installFetchMock();
    renderSetup();

    expect(await screen.findByText('Dashboard marker')).toBeInTheDocument();
    expect(screen.queryByText('Set up this machine')).not.toBeInTheDocument();
  });
});
