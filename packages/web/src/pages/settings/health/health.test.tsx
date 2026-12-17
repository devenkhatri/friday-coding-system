import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type {
  Check,
  DoctorReport,
  GhAccountRoster,
  GitIdentity,
  ModelEntry,
  SetupJob,
  SetupStepId,
  SetupStepInfo,
} from '../../../api';
import { ToastProvider } from '../../../ui';
import Health from './index';

// The Health tab as a person meets it: rows grouped by what they unlock, one
// button per row that does the fix here rather than in a terminal, and a step
// that reports itself until the checks re-run on their own.

const me = vi.hoisted(() => ({
  id: 1,
  email: 'ada@example.com',
  name: 'Ada Lovelace',
  role: 'owner',
  avatar_color: '#6e8bff',
}));

vi.mock('../../../App', () => ({ useUser: () => me }));

const NO_ACCOUNTS: GhAccountRoster = { available: false, accounts: [], orphaned: [] };

// A machine part-way through setup: Git and the Git identity missing, Claude
// installed but signed out, GitHub and the flow browser optional and absent.
// The hints are the doctor's own, since a failing row shows them.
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

const CHECKS: Check[] = [
  chk('node', 'Node.js', 'agents', true, { ok: true, detail: 'v22.0.0' }),
  chk('git', 'Git', 'agents', true, {
    detail: 'Not installed',
    hint: 'Friday uses Git to save the changes agents make. Press Install to add it.',
    fix: 'install-git',
  }),
  chk('git-identity', 'Your name on commits', 'agents', true, {
    detail: 'Not set',
    hint: 'Every change an agent saves carries a name and email. Enter yours below.',
  }),
  chk('claude', 'Claude account', 'agents', true, {
    detail: 'Installed, not signed in (2.1.241 (Claude Code))',
    hint: 'Agents run on this Claude account. Press Sign in to connect it.',
    fix: 'sign-in-claude',
    update: 'update-claude',
  }),
  chk('gh', 'GitHub account', 'github', false, {
    detail: 'Installed, not signed in',
    hint: 'Sign in so Friday can push changes and open pull requests for you.',
    fix: 'sign-in-github',
  }),
  chk('browser', 'Browser for checking apps', 'verification', false, {
    detail: 'Not installed',
    hint: 'Verification stages open your app in this browser. Press Install to add it.',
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
  'update-claude',
];

function makeSteps(over: Partial<Record<SetupStepId, Partial<SetupStepInfo>>> = {}): SetupStepInfo[] {
  return ALL_STEPS.map(id => ({ id, available: true, reason: '', terminal: '', ...over[id] }));
}

const JOB_BASE: SetupJob = {
  id: 'job-1',
  step: 'install-git',
  status: 'running',
  lines: [],
  prompt: null,
  started_at: '2026-09-06T00:00:00.000Z',
  ended_at: null,
  exit_code: null,
};

interface MockOptions {
  // Successive answers to GET /api/doctor; the last one repeats.
  reports?: DoctorReport[];
  steps?: SetupStepInfo[];
  accounts?: GhAccountRoster;
  identity?: GitIdentity;
  active?: SetupJob | null;
  // Successive answers to GET /api/setup/jobs/:id; the last one repeats, which is
  // how a job "advances" without the test having to drive a clock.
  frames?: Partial<SetupJob>[];
  models?: ModelEntry[];
}

// One fetch stub over every endpoint this tab reaches, with the job kept in
// memory so each poll sees the next frame the test scripted.
function installFetchMock(options: MockOptions = {}) {
  const reports = options.reports ?? [makeDoctor()];
  const frames = options.frames ?? [{ status: 'running' }];
  let identity: GitIdentity = options.identity ?? { name: '', email: '' };
  let started: SetupJob | null = options.active ?? null;
  let reportTick = 0;
  let frameTick = 0;

  const at = <T,>(list: T[], i: number): T => list[Math.min(i, list.length - 1)];
  const json = (data: unknown) => ({ ok: true, status: 200, json: async () => data }) as Response;

  const fetchMock = vi.fn(async (url: string, init: { method?: string; body?: string } = {}) => {
    const method = init.method ?? 'GET';
    if (url === '/api/doctor' && method === 'GET') return json(at(reports, reportTick++));
    if (url === '/api/doctor/refresh' && method === 'POST') return json(at(reports, reportTick++));
    if (url === '/api/github/accounts') return json(options.accounts ?? NO_ACCOUNTS);
    if (url === '/api/setup' && method === 'GET') {
      return json({
        platform: 'win32',
        steps: options.steps ?? makeSteps(),
        active: started?.status === 'running' ? started : null,
        git_identity: identity,
      });
    }
    if (url === '/api/setup/git-identity' && method === 'PUT') {
      identity = JSON.parse(init.body ?? '{}') as GitIdentity;
      return json(identity);
    }
    const step = /^\/api\/setup\/steps\/([a-z-]+)$/.exec(url);
    if (step && method === 'POST') {
      frameTick = 0;
      started = { ...JOB_BASE, step: step[1] as SetupStepId };
      return json(started);
    }
    if (/^\/api\/setup\/jobs\/[^/]+$/.test(url) && method === 'GET') {
      started = { ...JOB_BASE, ...(started ?? {}), ...at(frames, frameTick++) };
      return json(started);
    }
    if (/^\/api\/setup\/jobs\/[^/]+\/input$/.test(url) && method === 'POST') return json({ ok: true });
    if (/^\/api\/setup\/jobs\/[^/]+\/cancel$/.test(url) && method === 'POST') {
      started = { ...JOB_BASE, ...(started ?? {}), status: 'failed', exit_code: 1 };
      return json(started);
    }
    if (url === '/api/models/refresh' && method === 'POST') return json({ models: options.models ?? [] });
    throw new Error(`unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderHealth() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <ToastProvider>
        <MemoryRouter>
          <Health />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

const posted = (fetchMock: ReturnType<typeof installFetchMock>, url: string) =>
  fetchMock.mock.calls.filter(([u, init]) => u === url && init?.method === 'POST');

const doctorGets = (fetchMock: ReturnType<typeof installFetchMock>) =>
  fetchMock.mock.calls.filter(([u, init]) => u === '/api/doctor' && (init?.method ?? 'GET') === 'GET').length;

// One row of the checklist, found by its label: several rows carry the same
// words ("Sign in", "Installed, not signed in"), so every assertion about a
// badge or a button is scoped to the row it belongs to.
const rowNow = (label: string) => screen.getByText(label).closest('div.py-2\\.5') as HTMLElement;
const rowFor = async (label: string) => (await screen.findByText(label)).closest('div.py-2\\.5') as HTMLElement;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Health checklist', () => {
  it('groups the rows by what they unlock and gives each one of three states', async () => {
    installFetchMock();
    renderHealth();

    expect(await screen.findByRole('heading', { name: 'Run tasks' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Push and open pull requests' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Check apps on the web, a phone or the desktop' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Connected tools' })).toBeInTheDocument();

    expect(within(rowNow('Node.js')).getByText('Ready')).toBeInTheDocument();
    expect(within(rowNow('Git')).getByText('Needs attention')).toBeInTheDocument();
    expect(within(rowNow('GitHub account')).getByText('Optional')).toBeInTheDocument();

    // The engineer words the old page led with are gone.
    for (const word of ['System doctor', 'OK', 'FAIL', 'WARN', 'PATH'])
      expect(screen.queryByText(word)).not.toBeInTheDocument();
  });

  it('sums up what is still missing above the groups', async () => {
    installFetchMock();
    renderHealth();

    expect(await screen.findByText('Friday needs 3 things before it can run tasks.')).toBeInTheDocument();
  });

  it('counts the optional rows separately once the required ones are done', async () => {
    installFetchMock({
      reports: [makeDoctor({ git: { ok: true }, 'git-identity': { ok: true }, claude: { ok: true } })],
    });
    renderHealth();

    expect(await screen.findByText('Ready to run tasks; 2 optional items are not set up.')).toBeInTheDocument();
  });

  it('says everything is ready when nothing is missing', async () => {
    installFetchMock({
      reports: [
        makeDoctor({
          git: { ok: true },
          'git-identity': { ok: true },
          claude: { ok: true },
          gh: { ok: true },
          browser: { ok: true },
        }),
      ],
    });
    renderHealth();

    expect(await screen.findByText('Everything Friday needs is ready.')).toBeInTheDocument();
  });
});

describe('Running a setup step', () => {
  it('labels the video rendering step Install, not Sign in', async () => {
    installFetchMock({
      reports: [
        makeDoctor({
          browser: { id: 'video_render', label: 'Video rendering', fix: 'video_render' },
        }),
      ],
      steps: [...makeSteps(), { id: 'video_render', available: true, reason: '', terminal: '' }],
    });
    renderHealth();

    const row = await rowFor('Video rendering');
    expect(within(row).getByRole('button', { name: /install/i })).toBeInTheDocument();
    expect(within(row).queryByRole('button', { name: /sign in/i })).not.toBeInTheDocument();
  });

  it('installs Git from the row, shows its output, and re-runs the checks when it finishes', async () => {
    const fetchMock = installFetchMock({
      reports: [
        makeDoctor(),
        makeDoctor({ git: { ok: true, detail: 'git version 2.47.0', hint: '', fix: undefined } }),
      ],
      frames: [
        { status: 'running', lines: ['Found Git [Git.Git]', 'Downloading installer...'] },
        { status: 'done', exit_code: 0, lines: ['Found Git [Git.Git]', 'Successfully installed'] },
      ],
    });
    const user = userEvent.setup();
    renderHealth();

    const gitRow = await rowFor('Git');
    await user.click(within(gitRow).getByRole('button', { name: /install/i }));

    expect(await screen.findByText(/Downloading installer/)).toBeInTheDocument();
    expect(screen.getByText('Installing...')).toBeInTheDocument();
    expect(posted(fetchMock, '/api/setup/steps/install-git')).toHaveLength(1);

    // The server refreshes its own doctor cache when a job ends, so the page only
    // has to refetch: no second Re-check, and the row flips on its own.
    await waitFor(() => expect(doctorGets(fetchMock)).toBeGreaterThan(1), { timeout: 5000 });
    expect(await screen.findByText('git version 2.47.0')).toBeInTheDocument();
    expect(posted(fetchMock, '/api/doctor/refresh')).toHaveLength(0);
  });

  it('offers Try again when the step did not finish', async () => {
    installFetchMock({
      frames: [
        { status: 'running', lines: ['Resolving package...'] },
        { status: 'failed', exit_code: 1, lines: ['Resolving package...', 'No package found matching Git.Git'] },
      ],
    });
    const user = userEvent.setup();
    renderHealth();

    const gitRow = await rowFor('Git');
    await user.click(within(gitRow).getByRole('button', { name: /install/i }));

    expect(await screen.findByText('Did not finish', undefined, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByText(/No package found matching Git.Git/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('hands over the command for a step this machine cannot run itself', async () => {
    const fetchMock = installFetchMock({
      steps: makeSteps({
        'install-git': {
          available: false,
          reason: 'Friday cannot run your package manager as an administrator.',
          terminal: 'sudo apt-get install -y git',
        },
      }),
    });
    const user = userEvent.setup();
    renderHealth();

    expect(await screen.findByText('Friday cannot run your package manager as an administrator.')).toBeInTheDocument();
    const gitRow = rowNow('Git');
    expect(within(gitRow).queryByRole('button', { name: /install/i })).not.toBeInTheDocument();
    // Readable before it is copied, so nobody pastes a command they have not seen.
    expect(within(gitRow).getByText('sudo apt-get install -y git')).toBeInTheDocument();

    await user.click(within(gitRow).getByRole('button', { name: 'Copy command' }));

    await waitFor(async () => expect(await navigator.clipboard.readText()).toBe('sudo apt-get install -y git'));
    // The point of the row: it never asks the server to open a console window.
    expect(posted(fetchMock, '/api/setup/steps/install-git/terminal')).toHaveLength(0);
  });
});

describe('Signing in', () => {
  it('shows the GitHub one-time code with somewhere to enter it', async () => {
    installFetchMock({
      frames: [
        {
          step: 'sign-in-github',
          status: 'running',
          lines: ['! First copy your one-time code: A404-D78E'],
          prompt: { url: 'https://github.com/login/device', code: 'A404-D78E', wants_input: false },
        },
      ],
    });
    const user = userEvent.setup();
    renderHealth();

    const ghRow = await rowFor('GitHub account');
    await user.click(within(ghRow).getByRole('button', { name: /sign in/i }));

    expect(await screen.findByText('Your one-time code')).toBeInTheDocument();
    expect(screen.getByText('A404-D78E')).toBeInTheDocument();
    expect(screen.getByText('Enter the code on the page that opens, then come back here.')).toBeInTheDocument();

    const open = vi.spyOn(window, 'open').mockReturnValue(null);
    await user.click(screen.getByRole('button', { name: /open github/i }));
    expect(open).toHaveBeenCalledWith('https://github.com/login/device', '_blank');

    await user.click(screen.getByRole('button', { name: /copy/i }));
    expect(await navigator.clipboard.readText()).toBe('A404-D78E');
    open.mockRestore();
  });

  // Adding a second account used to pop a console window on this machine, which
  // is where gh printed the one-time code - behind the browser, or on a headless
  // box, nowhere at all. It now runs as the same setup step every other row uses,
  // and reports under the button that started it rather than in the row above.
  it('adds a second GitHub account from the roster card, with the code in that card', async () => {
    const fetchMock = installFetchMock({
      accounts: {
        available: true,
        accounts: [{ login: 'octo-personal', active: true, scopes: ['repo', 'workflow'], projects: [] }],
        orphaned: [],
      },
      frames: [
        {
          step: 'sign-in-github',
          status: 'running',
          lines: ['! First copy your one-time code: B512-C90F'],
          prompt: { url: 'https://github.com/login/device', code: 'B512-C90F', wants_input: false },
        },
      ],
    });
    const user = userEvent.setup();
    renderHealth();

    const card = within((await screen.findByText('octo-personal')).closest('section')!);
    await user.click(card.getByRole('button', { name: 'Add another account' }));

    expect(await card.findByText('Your one-time code')).toBeInTheDocument();
    expect(card.getByText('B512-C90F')).toBeInTheDocument();
    // One panel, in the card - not a second copy under the GitHub check row.
    expect(screen.getAllByText('Your one-time code')).toHaveLength(1);
    expect(posted(fetchMock, '/api/setup/steps/sign-in-github')).toHaveLength(1);
    expect(posted(fetchMock, '/api/github/accounts')).toHaveLength(0);
  });

  it('asks for the Claude code only once the CLI wants it, and sends what is pasted', async () => {
    const fetchMock = installFetchMock({
      frames: [
        {
          step: 'sign-in-claude',
          status: 'running',
          lines: ['Opening browser to sign in'],
          prompt: { url: 'https://claude.com/cai/oauth/authorize?code=true', code: '', wants_input: false },
        },
        {
          step: 'sign-in-claude',
          status: 'running',
          lines: ['Opening browser to sign in', 'Paste code here if prompted > '],
          prompt: { url: 'https://claude.com/cai/oauth/authorize?code=true', code: '', wants_input: true },
        },
      ],
    });
    const user = userEvent.setup();
    renderHealth();

    const claudeRow = await rowFor('Claude account');
    await user.click(within(claudeRow).getByRole('button', { name: /sign in/i }));

    expect(await screen.findByRole('button', { name: /open claude/i })).toBeInTheDocument();
    expect(screen.queryByLabelText('Paste the code Claude shows you')).not.toBeInTheDocument();

    const field = await screen.findByLabelText('Paste the code Claude shows you', undefined, { timeout: 5000 });
    await user.type(field, 'sk-code-42');
    await user.click(screen.getByRole('button', { name: 'Continue' }));

    await waitFor(() => {
      const input = fetchMock.mock.calls.find(([u]) => String(u).endsWith('/input'));
      expect(input).toBeTruthy();
      expect(JSON.parse((input![1] as { body: string }).body)).toEqual({ text: 'sk-code-42' });
    });
  });
});

describe('Updating Claude Code', () => {
  it('offers Update alongside Sign in on the same row, independently of sign-in state', async () => {
    installFetchMock();
    renderHealth();

    const claudeRow = await rowFor('Claude account');
    expect(within(claudeRow).getByRole('button', { name: /sign in/i })).toBeInTheDocument();
    expect(within(claudeRow).getByRole('button', { name: 'Update' })).toBeInTheDocument();
  });

  it('runs the CLI self-update, streams its output, and the row reflects the new version without a manual Re-check', async () => {
    const fetchMock = installFetchMock({
      reports: [
        makeDoctor(),
        makeDoctor({
          claude: {
            detail: 'Installed, not signed in (2.1.251 (Claude Code))',
            hint: 'Agents run on this Claude account. Press Sign in to connect it.',
            fix: 'sign-in-claude',
            update: 'update-claude',
          },
        }),
      ],
      frames: [
        { step: 'update-claude', status: 'running', lines: ['Checking for updates...'] },
        {
          step: 'update-claude',
          status: 'done',
          exit_code: 0,
          lines: ['Checking for updates...', 'Updated to 2.1.251'],
        },
      ],
    });
    const user = userEvent.setup();
    renderHealth();

    const claudeRow = await rowFor('Claude account');
    await user.click(within(claudeRow).getByRole('button', { name: 'Update' }));

    expect(await screen.findByText(/Checking for updates/)).toBeInTheDocument();
    expect(posted(fetchMock, '/api/setup/steps/update-claude')).toHaveLength(1);

    // The server refreshes its own doctor cache when a job ends, so the page only
    // has to refetch: no second Re-check, and the row's version updates on its own.
    await waitFor(() => expect(doctorGets(fetchMock)).toBeGreaterThan(1), { timeout: 5000 });
    expect(await screen.findByText('Installed, not signed in (2.1.251 (Claude Code))')).toBeInTheDocument();
    expect(posted(fetchMock, '/api/doctor/refresh')).toHaveLength(0);
  });
});

describe('Refreshing the model list', () => {
  it('refreshes the model list from the Run tasks section, with no Anthropic key involved', async () => {
    const fetchMock = installFetchMock();
    const user = userEvent.setup();
    renderHealth();

    const section = (await screen.findByRole('heading', { name: 'Run tasks' })).closest('section')!;
    await user.click(within(section).getByRole('button', { name: /refresh model list/i }));

    await waitFor(() => expect(posted(fetchMock, '/api/models/refresh')).toHaveLength(1));
  });
});

describe('Your name on commits', () => {
  it('prefills from the Friday account when the machine has nothing, and saves it', async () => {
    const fetchMock = installFetchMock();
    const user = userEvent.setup();
    renderHealth();

    const name = await screen.findByLabelText('Name');
    expect(name).toHaveValue('Ada Lovelace');
    expect(screen.getByLabelText('Email')).toHaveValue('ada@example.com');

    await user.clear(name);
    await user.type(name, 'Grace Hopper');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => {
      const put = fetchMock.mock.calls.find(([u, init]) => u === '/api/setup/git-identity' && init?.method === 'PUT');
      expect(put).toBeTruthy();
      expect(JSON.parse((put![1] as { body: string }).body)).toEqual({
        name: 'Grace Hopper',
        email: 'ada@example.com',
      });
    });
    expect(await screen.findByText('Saved')).toBeInTheDocument();
  });

  it('keeps the identity the machine already has behind a Change link', async () => {
    installFetchMock({
      reports: [makeDoctor({ 'git-identity': { ok: true, detail: 'Ada Lovelace <ada@example.com>', hint: '' } })],
      identity: { name: 'Ada Lovelace', email: 'ada@example.com' },
    });
    const user = userEvent.setup();
    renderHealth();

    await user.click(await screen.findByRole('button', { name: 'Change' }));
    expect(screen.getByLabelText('Name')).toHaveValue('Ada Lovelace');
  });
});
