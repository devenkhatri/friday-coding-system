import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, cleanup, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { DashboardPayload } from '../../api';
import Dashboard from './Dashboard';

// The dashboard is one payload rendered by seven sections, so every test here sets
// up a payload and asks what the page decided to show. The two things worth being
// strict about: a section with nothing in it must not render at all, and a member
// must never even ask for the instance-wide numbers they are not allowed to see.

const currentUser = vi.hoisted(() => ({ role: 'member' }));

vi.mock('../../App', () => ({
  useUser: () => ({ id: 1, email: 'a@b.com', name: 'Ada Lovelace', role: currentUser.role, avatar_color: '#6e8bff' }),
}));

const getMock = vi.hoisted(() => vi.fn());
const postMock = vi.hoisted(() => vi.fn());

vi.mock('../../api', async () => {
  const actual = await vi.importActual<typeof import('../../api')>('../../api');
  return { ...actual, api: { ...actual.api, get: getMock, post: postMock } };
});

const EMPTY: DashboardPayload = {
  projects: [],
  waiting: [],
  stopped_stages: [],
  drafts: [],
  running: [],
  review: [],
  failed: [],
  activity: [],
  stats: { running: 0, waiting: 0, review: 0, failed: 0, done_today: 0 },
};

function mockDashboard(payload: Partial<DashboardPayload>) {
  getMock.mockImplementation(async (url: string) => {
    if (url === '/api/dashboard') return { ...EMPTY, ...payload };
    if (url === '/api/usage')
      return {
        since: '',
        active_runs: 1,
        today: { cost_usd: 12.5, runs: 3, chats: 2 },
        total: { cost_usd: 99, runs: 30, chats: 9 },
        plan_limits: {
          plan: 'max',
          buckets: [
            { id: 'week', label: 'Weekly', percent: 40, resets_at: null },
            { id: 'session', label: 'Session', percent: 88, resets_at: null },
          ],
          unavailable: null,
        },
      };
    throw new Error(`unhandled GET ${url}`);
  });
}

function renderDashboard() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={['/']}>
        <Routes>
          <Route path="/" element={<Dashboard />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const project = {
  id: 7,
  name: 'Alpha',
  counts: { running: 1, done: 3 },
  members: [],
  last_activity: new Date().toISOString(),
  open_prs: 2,
  running: 1,
  failed: 0,
  drafting: 0,
};

beforeEach(() => {
  currentUser.role = 'member';
  getMock.mockReset();
  postMock.mockReset();
});

afterEach(() => {
  cleanup();
});

describe('dashboard header', () => {
  it('composes one sentence from only the non-zero parts', async () => {
    mockDashboard({
      stats: { running: 3, waiting: 5, review: 2, failed: 1, done_today: 4 },
      waiting: [waitingQuestion(1)],
    });
    renderDashboard();
    expect(await screen.findByText('3 running, 1 waiting on you, 2 ready to merge, 1 failed.')).toBeInTheDocument();
  });

  it('says so when nothing is happening at all', async () => {
    mockDashboard({});
    renderDashboard();
    expect(await screen.findByText('Nothing is waiting on you. The agents have it covered.')).toBeInTheDocument();
  });
});

describe('health banner', () => {
  const problem = (over: Partial<{ required: boolean; ok: boolean }>) => ({
    id: 'claude',
    group: 'agents' as const,
    label: 'Claude CLI',
    required: true,
    ok: false,
    detail: 'not on PATH',
    hint: 'Install the claude CLI',
    ...over,
  });

  it('shows a failing required check with its hint', async () => {
    mockDashboard({
      projects: [project],
      health: { ok: false, checked_at: new Date().toISOString(), problems: [problem({})] },
    });
    renderDashboard();
    expect(await screen.findByText('Claude CLI')).toBeInTheDocument();
    expect(screen.getByText('Install the claude CLI')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Finish setting up/ })).toHaveAttribute('href', '/setup');
    expect(screen.getByRole('link', { name: /Open health settings/ })).toHaveAttribute('href', '/settings/health');
  });

  it('stays away for a failing check that is only a warning', async () => {
    mockDashboard({
      projects: [project],
      health: {
        ok: false,
        checked_at: new Date().toISOString(),
        problems: [problem({ required: false })],
      },
    });
    renderDashboard();
    expect(await screen.findByText('Projects')).toBeInTheDocument();
    expect(screen.queryByText('Claude CLI')).not.toBeInTheDocument();
  });

  it('stays away when there is no health at all, as a member sees it', async () => {
    mockDashboard({ projects: [project] });
    renderDashboard();
    expect(await screen.findByText('Projects')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Open health settings/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Finish setting up/ })).not.toBeInTheDocument();
  });
});

describe('needs you', () => {
  it('is absent when there is no question, nothing to merge and nothing failed', async () => {
    mockDashboard({ projects: [project] });
    renderDashboard();
    expect(await screen.findByText('Projects')).toBeInTheDocument();
    expect(screen.queryByText('Needs you')).not.toBeInTheDocument();
  });

  it('shows a question, a merge and a failure together', async () => {
    mockDashboard({
      projects: [project],
      waiting: [waitingQuestion(1)],
      review: [
        {
          task_id: 51,
          task_number: 4,
          task_title: 'Ship the importer',
          project_id: 7,
          project_name: 'Alpha',
          project_prefix: 'ALP',
          pr_url: 'https://github.com/x/y/pull/3',
          since: new Date(Date.now() - 2 * 3600_000).toISOString(),
        },
      ],
      failed: [failure()],
    });
    renderDashboard();

    expect(await screen.findByText('Needs you')).toBeInTheDocument();
    expect(screen.getByText('Which database?')).toBeInTheDocument();
    expect(screen.getByText(/Ready to merge · waited 2h/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View PR' })).toHaveAttribute('href', 'https://github.com/x/y/pull/3');
    expect(screen.getByText('boom: tests failed')).toBeInTheDocument();
    expect(screen.getByText('incident open')).toBeInTheDocument();
  });

  it('says a gate in the task header words, not the runner text', async () => {
    const gate = (id: number, over: object) => ({
      ...waitingQuestion(id),
      kind: 'gate',
      question: 'Review the "Produce" stage output. Made a cut.',
      ...over,
    });
    mockDashboard({
      waiting: [
        gate(1, { target: 'video', stage_id: 'produce', stage_title: 'Produce' }),
        gate(2, { target: 'video', stage_id: 'storyboard', stage_title: 'Storyboard', task_id: 51 }),
        gate(3, { target: 'code', stage_id: 'plan', stage_title: 'Plan', task_id: 52 }),
      ],
    });
    renderDashboard();
    expect(await screen.findByText('Review the cut')).toBeInTheDocument();
    expect(screen.getByText('Review the storyboard')).toBeInTheDocument();
    expect(screen.getByText('Review the plan')).toBeInTheDocument();
    expect(screen.queryByText(/stage output/)).toBeNull();
  });

  // stoppedStages() returns one row per run, and a task running across two
  // repositories can be stopped on a stage of each - keyed by task_id, React
  // saw a duplicate key and dropped a card somebody is waiting on.
  it('shows one card per stopped run, even when both belong to the same task', async () => {
    const stopped = (run_id: number, stage_title: string) => ({
      run_id,
      task_id: 51,
      task_number: 4,
      task_title: 'Ship the importer',
      project_id: 7,
      project_name: 'Alpha',
      project_prefix: 'ALP',
      stage_title,
    });
    mockDashboard({ projects: [project], stopped_stages: [stopped(90, 'Implement'), stopped(91, 'Verify')] });
    renderDashboard();

    expect(await screen.findByText('Needs you')).toBeInTheDocument();
    expect(screen.getByText(/Implement stopped on/)).toBeInTheDocument();
    expect(screen.getByText(/Verify stopped on/)).toBeInTheDocument();
  });

  it('lists a ready and a failed AI draft, each opening its dialog on the board', async () => {
    mockDashboard({
      projects: [project],
      drafts: [
        {
          id: 3,
          project_id: 7,
          project_name: 'Alpha',
          project_prefix: 'ALP',
          status: 'ready',
          title: 'Welcome banner for first-time users',
          error: null,
          created_at: '2026-09-05T10:00:00.000Z',
          updated_at: '2026-09-05T10:01:00.000Z',
        },
        {
          id: 4,
          project_id: 7,
          project_name: 'Alpha',
          project_prefix: 'ALP',
          status: 'error',
          title: 'please fail this one',
          error: 'the editor failed: boom',
          created_at: '2026-09-05T10:02:00.000Z',
          updated_at: '2026-09-05T10:03:00.000Z',
        },
      ],
    });
    renderDashboard();

    expect(await screen.findByText('Needs you')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Welcome banner for first-time users/ })).toHaveAttribute(
      'href',
      '/projects/7/board?draft=3',
    );
    expect(screen.getByText(/Ready to review/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /please fail this one/ })).toHaveAttribute(
      'href',
      '/projects/7/board?draft=4',
    );
    expect(screen.getByText(/Could not be written/)).toBeInTheDocument();
    // Both count as waiting on the person in the header's sentence.
    expect(screen.getByText('2 waiting on you.')).toBeInTheDocument();
  });

  it('retries a failed run through the same endpoint the board uses', async () => {
    mockDashboard({ projects: [project], failed: [failure()] });
    postMock.mockResolvedValue({ run_id: 9, run_ids: [9] });
    const user = userEvent.setup();
    renderDashboard();

    await user.click(await screen.findByRole('button', { name: /Retry/ }));
    expect(postMock).toHaveBeenCalledWith('/api/tasks/60/start', {});
  });
});

describe('stat tiles', () => {
  it('never shows spend to a member, and never asks for it', async () => {
    mockDashboard({ projects: [project], stats: { running: 1, waiting: 0, review: 0, failed: 0, done_today: 2 } });
    renderDashboard();

    expect(await screen.findByText('Running now')).toBeInTheDocument();
    expect(screen.getByText('Done today')).toBeInTheDocument();
    expect(screen.queryByText('Spend today')).not.toBeInTheDocument();
    expect(getMock.mock.calls.map(c => c[0] as string)).not.toContain('/api/usage');
  });

  it('gives an admin spend today with the tightest plan limit under it', async () => {
    currentUser.role = 'admin';
    mockDashboard({ projects: [project] });
    renderDashboard();

    expect(await screen.findByText('Spend today')).toBeInTheDocument();
    expect(await screen.findByText('$12.50')).toBeInTheDocument();
    expect(screen.getByText('3 runs · 2 chats')).toBeInTheDocument();
    // The 88% session bucket, not the 40% weekly one.
    expect(screen.getByText('Session')).toBeInTheDocument();
    expect(screen.queryByText('Weekly')).not.toBeInTheDocument();
  });
});

describe('live runs', () => {
  it('links a running row to its task', async () => {
    mockDashboard({
      projects: [project],
      running: [
        {
          id: 3,
          task_id: 42,
          task_number: 8,
          task_title: 'Rewrite the parser',
          project_id: 7,
          project_name: 'Alpha',
          project_prefix: 'ALP',
          workflow_name: 'Feature',
          stage_id: 'build',
          stage_index: 1,
          stage_count: 4,
          status: 'running',
          started_at: new Date(Date.now() - 65_000).toISOString(),
          cost_usd: 1.25,
        },
      ],
    });
    renderDashboard();

    const row = await screen.findByRole('link', { name: /Rewrite the parser/ });
    expect(row).toHaveAttribute('href', '/projects/7/board?task=42');
    expect(within(row).getByText('ALP-8')).toBeInTheDocument();
    expect(within(row).getAllByText(/stage 2 of 4 · build/).length).toBeGreaterThan(0);
  });

  it('renders nothing when no run is in flight', async () => {
    mockDashboard({ projects: [project] });
    renderDashboard();
    expect(await screen.findByText('Projects')).toBeInTheDocument();
    expect(screen.queryByText('Live runs')).not.toBeInTheDocument();
  });
});

describe('activity feed', () => {
  it('names the actor, what they did, and the task it happened to', async () => {
    mockDashboard({
      projects: [project],
      activity: [
        {
          id: 11,
          task_id: 42,
          user_id: 2,
          user_name: 'Grace Hopper',
          type: 'status_changed',
          data: { from: 'ready', to: 'running' },
          created_at: new Date().toISOString(),
          task_number: 8,
          task_title: 'Rewrite the parser',
          project_id: 7,
          project_name: 'Alpha',
          project_prefix: 'ALP',
        },
      ],
    });
    renderDashboard();

    const row = await screen.findByRole('link', { name: /Grace Hopper/ });
    expect(within(row).getByText('Grace Hopper')).toBeInTheDocument();
    expect(within(row).getByText('moved the task from Ready to Running')).toBeInTheDocument();
    expect(within(row).getByText('ALP-8')).toBeInTheDocument();
    expect(row).toHaveAttribute('href', '/projects/7/board?task=42');
  });
});

describe('project cards', () => {
  it('shows the open pull requests and flags failed runs', async () => {
    mockDashboard({ projects: [{ ...project, failed: 2 }] });
    renderDashboard();

    expect(await screen.findByText('Alpha')).toBeInTheDocument();
    expect(screen.getByText('PRs')).toBeInTheDocument();
    expect(screen.getByLabelText('2 failed runs')).toBeInTheDocument();
  });
});

// ---------- payload pieces ----------

function waitingQuestion(id: number) {
  return {
    id,
    question: 'Which database?',
    kind: 'choice',
    stage_id: 'plan',
    stage_title: 'Plan',
    target: 'code' as const,
    options: ['sqlite', 'postgres'],
    created_at: new Date().toISOString(),
    task_id: 50,
    task_number: 3,
    task_title: 'Pick a store',
    project_id: 7,
    project_name: 'Alpha',
    project_prefix: 'ALP',
  };
}

function failure() {
  return {
    run_id: 12,
    task_id: 60,
    task_number: 9,
    task_title: 'Flaky migration',
    project_id: 7,
    project_name: 'Alpha',
    project_prefix: 'ALP',
    workflow_name: 'Feature',
    error: 'boom: tests failed',
    incident_open: true,
    finished_at: new Date().toISOString(),
  };
}
