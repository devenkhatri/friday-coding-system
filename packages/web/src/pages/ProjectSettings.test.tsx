import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Navigate, Outlet, Route, Routes } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import ProjectSettings from './ProjectSettings';
import type {
  GithubPanel,
  GithubRepoOption,
  McpServerStatus,
  ProjectCodeMap,
  ProjectContext,
  ProjectDetail,
  Repo,
} from '../api';

// The GitHub card and repo list are per-user: two different members of the same
// project can see two different connections and two different sets of reachable
// repos, so these tests exercise what each state renders and what each action posts.

vi.mock('../App', () => ({
  useUser: () => ({ id: 1, email: 'a@b.com', name: 'Ada Lovelace', role: 'owner', avatar_color: '#6e8bff' }),
}));

function makeRepo(over: Partial<Repo> = {}): Repo {
  return {
    id: 1,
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

const project: ProjectDetail = {
  project: {
    id: 7,
    name: 'Smoke',
    role: 'admin',
    auto_run: false,
    max_concurrent: 2,
    max_run_cost: 0,
    auto_approve_plans: false,
    path: 'C:\\proj\\Smoke',
    prefix: null,
    default_repo_id: null,
    github_account: null,
  },
  repos: [],
  labels: [],
  members: [],
  workflows: [],
  spend: 0,
};

// No GitHub CLI account signed in on the machine, which is the quiet default most
// of these cases are about; the account-picker tests pass their own.
const NO_ACCOUNTS: GithubPanel['account'] = { chosen: null, missing: false, available: [], effective: null };

const mcpServer = (over: Partial<McpServerStatus> = {}): McpServerStatus => ({
  name: 'linear',
  source: 'this machine',
  transport: 'HTTP https://mcp.linear.app/mcp',
  status: 'connected',
  enabled: false,
  write: false,
  tools: null,
  discovering: false,
  ...over,
});

function installFetchMock(opts: {
  gh: Omit<GithubPanel, 'account'> & Partial<Pick<GithubPanel, 'account'>>;
  repoOptions?: GithubRepoOption[];
  // The per-repo digest and manifest status (Phase 1c of docs/product-tasks-plan.md).
  // Absent means no repo has synced yet - the quiet default most cases here don't
  // care about, since RepositoriesTab only asks for it once the project has repos.
  context?: ProjectContext;
  // The per-repo code map status (docs/code-map-plan.md). Absent means no repo
  // has one yet - the quiet default most cases here don't care about, since
  // RepositoriesTab only asks for it once the project has a non-reference repo.
  codeMap?: ProjectCodeMap;
  onCall?: (url: string, opts: any) => void;
}) {
  const gh: GithubPanel = { account: NO_ACCOUNTS, ...opts.gh };
  const context: ProjectContext = opts.context ?? { running: false, repos: [] };
  const codeMap: ProjectCodeMap = opts.codeMap ?? { running: false, repos: [] };
  const fetchMock = vi.fn(async (url: string, init: any = {}) => {
    opts.onCall?.(url, init);
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;
    if (url === '/api/users') return json([]);
    // What memory holds of each repository; a refresh flips it to running. A
    // fresh copy each time, so react-query sees the change rather than the same
    // object it already holds.
    if (url === '/api/projects/7/context' && (init.method ?? 'GET') === 'GET') return json({ ...context });
    if (url === '/api/projects/7/context/sync' && init.method === 'POST') {
      context.running = true;
      return json({ ...context }, 202);
    }
    if (url === '/api/projects/7/code-map' && (init.method ?? 'GET') === 'GET') return json({ ...codeMap });
    if (url === '/api/projects/7/code-map/sync' && init.method === 'POST') {
      codeMap.running = true;
      return json({ ...codeMap }, 202);
    }
    if (url === '/api/projects/7/github' && (init.method ?? 'GET') === 'GET') return json(gh);
    if (url === '/api/projects/7/context' && (init.method ?? 'GET') === 'GET')
      return json(opts.context ?? { running: false, repos: [] });
    if (url.match(/\/api\/projects\/7\/github\/account/) && init.method === 'PUT')
      return json({ ok: true, note: 'pushes as octo-work' });
    if (url === '/api/projects/7' && init.method === 'PATCH') return json({ ok: true });
    if (url.match(/\/api\/projects\/7\/repos\/\d+$/) && init.method === 'PATCH')
      return json({ ok: true, note: 'saved' });
    if (url === '/api/projects/7/github/repos' && (init.method ?? 'GET') === 'GET')
      return json({ repos: opts.repoOptions ?? [] });
    if (url === '/api/projects/7/github/repos' && init.method === 'POST')
      return json({ action: 'cloned', repo: makeRepo() });
    if (url.match(/\/api\/projects\/7\/repos\/\d+\/sync/))
      return json({ ok: true, action: 'updated', repo: makeRepo() });
    if (url.match(/\/api\/projects\/7\/repos\/\d+\/reference/) && init.method === 'PUT')
      return json({ ok: true, warning: null, repo: makeRepo({ is_reference: 1 }) });
    if (url === '/api/projects/7/github' && init.method === 'DELETE') return json({ ok: true });
    // Connected tools: one server on the machine, off until the test turns it on.
    if (url.startsWith('/api/projects/7/mcp') && (init.method ?? 'GET') === 'GET')
      return json({ servers: [mcpServer()] });
    if (url === '/api/projects/7/mcp' && init.method === 'PUT') {
      const body = JSON.parse(init.body);
      return json({
        servers: [
          mcpServer({
            enabled: body.enabled.includes('linear'),
            write: body.write.includes('linear'),
            tools: body.enabled.includes('linear')
              ? { total: 30, read: 18, discovered_at: '2026-09-03T00:00:00Z' }
              : null,
          }),
        ],
      });
    }
    throw new Error(`unhandled fetch: ${init.method ?? 'GET'} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

// Most cases below exercise the repositories tab, since that is where the
// GitHub account, pushes-as and repo-list sections all landed; a few pass a
// different tab explicitly.
function renderSettings(detail: ProjectDetail = project, tab = 'repositories') {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[`/projects/7/settings/${tab}`]}>
        <Routes>
          <Route path="/projects/:projectId" element={<Outlet context={detail} />}>
            <Route path="settings/:tab" element={<ProjectSettings />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const resetBetweenTests = () => {
  cleanup();
  vi.unstubAllGlobals();
};

describe('ProjectSettings - GitHub account card', () => {
  afterEach(resetBetweenTests);

  it('points at Settings for an OAuth App when GitHub is not set up on the instance', async () => {
    installFetchMock({ gh: { configured: false, connection: null, project_path: project.project.path, repos: [] } });
    renderSettings();

    expect(await screen.findByText(/No GitHub OAuth App is registered on this instance/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Connect GitHub account/ })).not.toBeInTheDocument();
  });

  it('offers a one-click connect when configured but this user has not connected yet', async () => {
    installFetchMock({ gh: { configured: true, connection: null, project_path: project.project.path, repos: [] } });
    renderSettings();

    // Settle on the GitHub query's own text first: a bare findByRole('button', ...)
    // here has to compute an accessible name for every button on this fully-rendered
    // page (General, MCP, repos, members, labels...), which is
    // expensive enough on every 50ms poll that the default 1s findBy timeout was
    // seen to be missed under a fully loaded test run. Once the panel's own text is
    // in the document the button is already there too, so the role lookup below is
    // a single synchronous check, not a repeated scan of the whole tree.
    await screen.findByText('One click, sign in, done. Nothing is cloned for you until you do.');
    expect(screen.getByRole('button', { name: /Connect GitHub account/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Include repos/ })).not.toBeInTheDocument();
  });

  it('shows the connected account and lets an admin include repos or disconnect', async () => {
    const fetchMock = installFetchMock({
      gh: {
        configured: true,
        connection: { login: 'octocat', avatar_url: null, connected_at: '2026-08-27T00:00:00.000Z' },
        project_path: project.project.path,
        repos: [],
      },
    });
    const user = userEvent.setup();
    renderSettings();

    expect(await screen.findByText('octocat')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Include repos/ })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Disconnect/ }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith('/api/projects/7/github', expect.objectContaining({ method: 'DELETE' })),
    );
  });
});

describe('ProjectSettings - which account the project pushes as', () => {
  afterEach(resetBetweenTests);

  it('says how to sign one in when the GitHub CLI holds no accounts', async () => {
    installFetchMock({ gh: { configured: true, connection: null, project_path: project.project.path, repos: [] } });
    renderSettings();

    expect(await screen.findByText(/No GitHub CLI accounts are signed in on this machine/)).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /pushes as/i })).not.toBeInTheDocument();
  });

  it("pins the project to one of the machine's accounts", async () => {
    const fetchMock = installFetchMock({
      gh: {
        configured: true,
        connection: null,
        project_path: project.project.path,
        repos: [],
        account: {
          chosen: null,
          missing: false,
          effective: 'octo-personal',
          available: [
            { login: 'octo-personal', active: true, scopes: ['repo'] },
            { login: 'octo-work', active: false, scopes: ['repo'] },
          ],
        },
      },
    });
    const user = userEvent.setup();
    renderSettings();

    await user.click(await screen.findByRole('combobox', { name: /The GitHub account this project pushes as/i }));
    // Following gh's active account is the honest description of the unpinned
    // state, so the placeholder names who that is rather than saying "none".
    expect(await screen.findByRole('option', { name: /Machine default \(octo-personal\)/ })).toBeInTheDocument();

    await user.click(screen.getByRole('option', { name: /^octo-work$/ }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/projects/7/github/account',
        expect.objectContaining({ method: 'PUT', body: JSON.stringify({ login: 'octo-work' }) }),
      ),
    );
  });

  it('warns rather than silently falling back when the pinned account is gone from gh', async () => {
    installFetchMock({
      gh: {
        configured: true,
        connection: null,
        project_path: project.project.path,
        repos: [],
        account: {
          chosen: 'octo-work',
          missing: true,
          effective: 'octo-personal',
          available: [{ login: 'octo-personal', active: true, scopes: ['repo'] }],
        },
      },
    });
    renderSettings();

    expect(await screen.findByText(/The GitHub CLI no longer holds/)).toBeInTheDocument();
    expect(screen.getByText(/Runs will not push as somebody else instead/)).toBeInTheDocument();
  });
});

describe('ProjectSettings - the repo new tasks start on', () => {
  afterEach(resetBetweenTests);

  it('stars the default repo and clears it when the star is pressed again', async () => {
    const detail: ProjectDetail = {
      ...project,
      project: { ...project.project, default_repo_id: 5 },
      repos: [makeRepo({ id: 5, name: 'web' })],
    };
    const fetchMock = installFetchMock({
      gh: { configured: true, connection: null, project_path: project.project.path, repos: [] },
    });
    const user = userEvent.setup();
    renderSettings(detail);

    const star = await screen.findByRole('button', { name: /New tasks start on this repo/i });
    expect(star).toHaveAttribute('aria-pressed', 'true');

    await user.click(star);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/projects/7',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ default_repo_id: null }) }),
      ),
    );
  });

  it('promotes another repo to the default', async () => {
    const detail: ProjectDetail = {
      ...project,
      repos: [makeRepo({ id: 5, name: 'web' }), makeRepo({ id: 6, name: 'api' })],
    };
    const fetchMock = installFetchMock({
      gh: { configured: true, connection: null, project_path: project.project.path, repos: [] },
    });
    const user = userEvent.setup();
    renderSettings(detail);

    const stars = await screen.findAllByRole('button', { name: /Make this the repo new tasks start on/i });
    await user.click(stars[1]);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/projects/7',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ default_repo_id: 6 }) }),
      ),
    );
  });
});

describe('ProjectSettings - Auto Approve Plans', () => {
  afterEach(resetBetweenTests);

  it('reflects the saved setting and posts a PATCH when switched on', async () => {
    const fetchMock = installFetchMock({
      gh: { configured: true, connection: null, project_path: project.project.path, repos: [] },
    });
    const user = userEvent.setup();
    renderSettings(project, 'runs');

    const field = (await screen.findByText('Auto Approve Plans')).closest('label')!;
    expect(within(field).getByRole('combobox')).toHaveTextContent(/^off/);

    await user.click(within(field).getByRole('combobox'));
    await user.click(await screen.findByRole('option', { name: /^on/ }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/projects/7',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ auto_approve_plans: true }) }),
      ),
    );
  });

  it('is disabled for a non-admin', async () => {
    installFetchMock({ gh: { configured: true, connection: null, project_path: project.project.path, repos: [] } });
    renderSettings({ ...project, project: { ...project.project, role: 'member' } }, 'runs');

    const field = (await screen.findByText('Auto Approve Plans')).closest('label')!;
    expect(within(field).getByRole('combobox')).toBeDisabled();
  });
});

describe('ProjectSettings - Default workflow', () => {
  afterEach(resetBetweenTests);

  const workflows = [
    { id: 1, name: 'Bugfix', description: '', source: 'builtin' },
    { id: 2, name: 'Feature', description: '', source: 'builtin' },
  ];

  it('reflects the saved default and PATCHes the id of the workflow chosen', async () => {
    const fetchMock = installFetchMock({
      gh: { configured: true, connection: null, project_path: project.project.path, repos: [] },
    });
    const user = userEvent.setup();
    renderSettings({ ...project, workflows, project: { ...project.project, default_workflow_id: 2 } }, 'runs');

    const field = (await screen.findByText('Default workflow')).closest('label')!;
    expect(within(field).getByRole('combobox')).toHaveTextContent('Feature');

    await user.click(within(field).getByRole('combobox'));
    await user.click(await screen.findByRole('option', { name: 'Bugfix' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/projects/7',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ default_workflow_id: 1 }) }),
      ),
    );
  });

  it('PATCHes null when "Friday picks" is chosen', async () => {
    const fetchMock = installFetchMock({
      gh: { configured: true, connection: null, project_path: project.project.path, repos: [] },
    });
    const user = userEvent.setup();
    renderSettings({ ...project, workflows, project: { ...project.project, default_workflow_id: 2 } }, 'runs');

    const field = (await screen.findByText('Default workflow')).closest('label')!;
    await user.click(within(field).getByRole('combobox'));
    await user.click(await screen.findByRole('option', { name: /Friday picks/ }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/projects/7',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ default_workflow_id: null }) }),
      ),
    );
  });

  it('is disabled for a non-admin', async () => {
    installFetchMock({ gh: { configured: true, connection: null, project_path: project.project.path, repos: [] } });
    renderSettings({ ...project, workflows, project: { ...project.project, role: 'member' } }, 'runs');

    const field = (await screen.findByText('Default workflow')).closest('label')!;
    expect(within(field).getByRole('combobox')).toBeDisabled();
  });

  it('is disabled with only the blank option when the project has no workflows', async () => {
    installFetchMock({ gh: { configured: true, connection: null, project_path: project.project.path, repos: [] } });
    renderSettings(project, 'runs');

    const field = (await screen.findByText('Default workflow')).closest('label')!;
    expect(within(field).getByRole('combobox')).toBeDisabled();
  });
});

describe('ProjectSettings - repo list state', () => {
  afterEach(resetBetweenTests);

  it('greys out a repo the connected account cannot reach, without hiding it', async () => {
    const detail: ProjectDetail = {
      ...project,
      repos: [
        makeRepo({ id: 5, full_name: 'acme/web', source: 'github', clone_url: 'https://github.com/acme/web.git' }),
      ],
    };
    installFetchMock({
      gh: {
        configured: true,
        connection: { login: 'octocat', avatar_url: null, connected_at: '2026-08-27T00:00:00.000Z' },
        project_path: project.project.path,
        repos: [{ id: 5, access: false, cloned: false, mismatch: false }],
      },
    });
    renderSettings(detail);

    expect(await screen.findByText('acme/web')).toBeInTheDocument();
    expect(await screen.findByText('no access')).toBeInTheDocument();
    expect(screen.getByText('not cloned')).toBeInTheDocument();
  });

  it('flags a reference repo whose folder points at a different remote', async () => {
    const detail: ProjectDetail = {
      ...project,
      repos: [
        makeRepo({
          id: 5,
          full_name: 'acme/web',
          source: 'github',
          is_reference: 1,
          clone_url: 'https://github.com/acme/web.git',
        }),
      ],
    };
    installFetchMock({
      gh: {
        configured: true,
        connection: { login: 'octocat', avatar_url: null, connected_at: '2026-08-27T00:00:00.000Z' },
        project_path: project.project.path,
        repos: [{ id: 5, access: true, cloned: true, mismatch: true }],
      },
    });
    renderSettings(detail);

    expect(await screen.findByText('reference')).toBeInTheDocument();
    expect(await screen.findByText('origin mismatch')).toBeInTheDocument();
  });

  it('shows connection as unknown, not denied, before this user connects', async () => {
    const detail: ProjectDetail = {
      ...project,
      repos: [
        makeRepo({ id: 5, full_name: 'acme/web', source: 'github', clone_url: 'https://github.com/acme/web.git' }),
      ],
    };
    installFetchMock({
      gh: {
        configured: true,
        connection: null,
        project_path: project.project.path,
        repos: [{ id: 5, access: null, cloned: false, mismatch: false }],
      },
    });
    renderSettings(detail);

    expect(await screen.findByText('acme/web')).toBeInTheDocument();
    expect(screen.queryByText('no access')).not.toBeInTheDocument();
  });

  // The per-repo side of "Refresh repo memory": each row says whether memory
  // still matches the repository, and an admin can re-read just that one.
  it('flags a repo that changed since memory read it, and re-reads one repo on its own', async () => {
    const user = userEvent.setup();
    const detail: ProjectDetail = { ...project, repos: [makeRepo({ id: 5, name: 'web' })] };
    const calls: { url: string; body: unknown }[] = [];
    installFetchMock({
      gh: { configured: false, connection: null, project_path: project.project.path, repos: [] },
      context: {
        running: false,
        repos: [
          {
            repo_id: 5,
            name: 'web',
            synced_at: '2026-09-03T00:00:00Z',
            stale: true,
            error: null,
            cost_usd: 0.04,
            inventory: null,
            manifest_at: null,
          },
        ],
      },
      onCall: (url, init) => {
        if (init.method === 'POST') calls.push({ url, body: JSON.parse(init.body) });
      },
    });
    renderSettings(detail);

    expect(await screen.findByText('changed since memory was read')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Refresh memory of web' }));
    await waitFor(() => expect(calls).toEqual([{ url: '/api/projects/7/context/sync', body: { repo_id: 5 } }]));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh memory of web' })).toBeDisabled());
  });

  it('says when a repo has not been read into memory, or when the last read failed', async () => {
    const detail: ProjectDetail = {
      ...project,
      repos: [makeRepo({ id: 5, name: 'web' }), makeRepo({ id: 6, name: 'api', path: 'C:\\proj\\api' })],
    };
    installFetchMock({
      gh: { configured: false, connection: null, project_path: project.project.path, repos: [] },
      context: {
        running: false,
        repos: [
          {
            repo_id: 5,
            name: 'web',
            synced_at: null,
            stale: true,
            error: null,
            cost_usd: 0,
            inventory: null,
            manifest_at: null,
          },
          {
            repo_id: 6,
            name: 'api',
            synced_at: '2026-09-03T00:00:00Z',
            stale: false,
            error: 'C:\\proj\\api is not readable',
            cost_usd: 0,
            inventory: null,
            manifest_at: null,
          },
        ],
      },
    });
    renderSettings(detail);

    expect(await screen.findByText('not in memory yet')).toBeInTheDocument();
    const failed = await screen.findByText('memory read failed');
    expect(failed.closest('[title]')).toHaveAttribute('title', 'C:\\proj\\api is not readable');
  });
});

describe('ProjectSettings - repository role and consumes edges', () => {
  afterEach(resetBetweenTests);

  it("posts the chosen role and shows Friday's guess only while it is still proposed", async () => {
    const detail: ProjectDetail = {
      ...project,
      repos: [
        makeRepo({ id: 5, name: 'web', role: 'web', role_source: 'proposed' }),
        makeRepo({ id: 6, name: 'backend' }),
      ],
    };
    const fetchMock = installFetchMock({
      gh: { configured: true, connection: null, project_path: project.project.path, repos: [] },
    });
    const user = userEvent.setup();
    renderSettings(detail);

    expect(await screen.findByText("Friday's guess")).toBeInTheDocument();
    const select = screen.getByRole('combobox', { name: 'What part of the product web is' });
    expect(select).toHaveTextContent('Web');

    await user.click(select);
    await user.click(await screen.findByRole('option', { name: 'Backend' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/projects/7/repos/5',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ role: 'backend' }) }),
      ),
    );
  });

  it("hides Friday's guess once a person has saved the role", async () => {
    const detail: ProjectDetail = {
      ...project,
      repos: [makeRepo({ id: 5, name: 'web', role: 'web', role_source: 'set' })],
    };
    installFetchMock({ gh: { configured: true, connection: null, project_path: project.project.path, repos: [] } });
    renderSettings(detail);

    await screen.findByRole('combobox', { name: 'What part of the product web is' });
    expect(screen.queryByText("Friday's guess")).not.toBeInTheDocument();
  });

  it('toggles a consumes edge with a checkbox chip', async () => {
    const detail: ProjectDetail = {
      ...project,
      repos: [makeRepo({ id: 5, name: 'web' }), makeRepo({ id: 6, name: 'backend' })],
    };
    const fetchMock = installFetchMock({
      gh: { configured: true, connection: null, project_path: project.project.path, repos: [] },
    });
    const user = userEvent.setup();
    renderSettings(detail);

    const chip = await screen.findByRole('button', { name: 'backend' });
    await user.click(chip);

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/projects/7/repos/5',
        expect.objectContaining({ method: 'PATCH', body: JSON.stringify({ consumes: [6] }) }),
      ),
    );
  });

  it('shows the role as text, not a select, for a non-admin', async () => {
    const detail: ProjectDetail = {
      ...project,
      project: { ...project.project, role: 'member' },
      repos: [makeRepo({ id: 5, name: 'web', role: 'web', role_source: 'set' })],
    };
    installFetchMock({ gh: { configured: true, connection: null, project_path: project.project.path, repos: [] } });
    renderSettings(detail);

    expect(await screen.findByText('Web')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /What part of the product/ })).not.toBeInTheDocument();
  });
});

// Product tasks plan, Phase 1c (finished late, see docs/product-tasks-plan.md's
// Status section): the interface manifest is a second digest per repository,
// and the tab shows whether one exists beside the ordinary sync status.
describe('ProjectSettings - interface manifest status', () => {
  afterEach(resetBetweenTests);

  const hoursAgo = (n: number) => new Date(Date.now() - n * 3600_000).toISOString();

  it('shows when the interface manifest was last written', async () => {
    const detail: ProjectDetail = {
      ...project,
      repos: [makeRepo({ id: 5, name: 'backend', role: 'backend', role_source: 'set' })],
    };
    installFetchMock({
      gh: { configured: true, connection: null, project_path: project.project.path, repos: [] },
      context: {
        running: false,
        repos: [
          {
            repo_id: 5,
            name: 'backend',
            synced_at: hoursAgo(1),
            stale: false,
            error: null,
            cost_usd: 0.01,
            inventory: null,
            manifest_at: hoursAgo(3),
          },
        ],
      },
    });
    renderSettings(detail);

    expect(await screen.findByText(/^interface manifest \d+h ago$/)).toBeInTheDocument();
  });

  it('says there is no interface manifest yet for a role that gets one', async () => {
    const detail: ProjectDetail = {
      ...project,
      repos: [makeRepo({ id: 5, name: 'web', role: 'web', role_source: 'set' })],
    };
    installFetchMock({
      gh: { configured: true, connection: null, project_path: project.project.path, repos: [] },
      context: {
        running: false,
        repos: [
          {
            repo_id: 5,
            name: 'web',
            synced_at: hoursAgo(1),
            stale: false,
            error: null,
            cost_usd: 0.01,
            inventory: null,
            manifest_at: null,
          },
        ],
      },
    });
    renderSettings(detail);

    expect(await screen.findByText('no interface manifest yet')).toBeInTheDocument();
  });

  it('says nothing about the manifest for an infra repo, synced or not', async () => {
    const detail: ProjectDetail = {
      ...project,
      repos: [makeRepo({ id: 5, name: 'ops', role: 'infra', role_source: 'set' })],
    };
    installFetchMock({
      gh: { configured: true, connection: null, project_path: project.project.path, repos: [] },
      context: {
        running: false,
        repos: [
          {
            repo_id: 5,
            name: 'ops',
            synced_at: hoursAgo(1),
            stale: false,
            error: null,
            cost_usd: 0.01,
            inventory: null,
            manifest_at: null,
          },
        ],
      },
    });
    renderSettings(detail);

    await screen.findByText('ops');
    expect(screen.queryByText('no interface manifest yet')).not.toBeInTheDocument();
    expect(screen.queryByText(/interface manifest/)).not.toBeInTheDocument();
  });
});

describe('ProjectSettings - repo picker', () => {
  afterEach(resetBetweenTests);

  it('includes a repo, which clones it into the project folder', async () => {
    const fetchMock = installFetchMock({
      gh: {
        configured: true,
        connection: { login: 'octocat', avatar_url: null, connected_at: '2026-08-27T00:00:00.000Z' },
        project_path: project.project.path,
        repos: [],
      },
      repoOptions: [
        {
          full_name: 'acme/web',
          name: 'web',
          clone_url: 'https://github.com/acme/web.git',
          default_branch: 'main',
          private: false,
          description: '',
          pushed_at: null,
          included: false,
        },
      ],
    });
    const user = userEvent.setup();
    renderSettings();

    await user.click(await screen.findByRole('button', { name: /Include repos/ }));
    expect(await screen.findByText('acme/web')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /Include/ }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/projects/7/github/repos',
        expect.objectContaining({ method: 'POST', body: JSON.stringify({ full_name: 'acme/web' }) }),
      ),
    );
  });

  it('filters the picker by owner or name', async () => {
    installFetchMock({
      gh: {
        configured: true,
        connection: { login: 'octocat', avatar_url: null, connected_at: '2026-08-27T00:00:00.000Z' },
        project_path: project.project.path,
        repos: [],
      },
      repoOptions: [
        {
          full_name: 'acme/web',
          name: 'web',
          clone_url: '',
          default_branch: 'main',
          private: false,
          description: '',
          pushed_at: null,
          included: false,
        },
        {
          full_name: 'acme/mobile',
          name: 'mobile',
          clone_url: '',
          default_branch: 'main',
          private: false,
          description: '',
          pushed_at: null,
          included: false,
        },
      ],
    });
    const user = userEvent.setup();
    renderSettings();

    await user.click(await screen.findByRole('button', { name: /Include repos/ }));
    expect(await screen.findByText('acme/web')).toBeInTheDocument();
    expect(screen.getByText('acme/mobile')).toBeInTheDocument();

    await user.type(screen.getByPlaceholderText('Filter by owner or name...'), 'mobile');
    expect(screen.queryByText('acme/web')).not.toBeInTheDocument();
    expect(screen.getByText('acme/mobile')).toBeInTheDocument();
  });
});

describe('ProjectSettings - reference path', () => {
  afterEach(resetBetweenTests);

  it('points a repo at an existing clone elsewhere instead of cloning into the project folder', async () => {
    const detail: ProjectDetail = {
      ...project,
      repos: [
        makeRepo({ id: 5, full_name: 'acme/web', source: 'github', clone_url: 'https://github.com/acme/web.git' }),
      ],
    };
    const fetchMock = installFetchMock({
      gh: {
        configured: true,
        connection: { login: 'octocat', avatar_url: null, connected_at: '2026-08-27T00:00:00.000Z' },
        project_path: project.project.path,
        repos: [{ id: 5, access: true, cloned: false, mismatch: false }],
      },
    });
    const user = userEvent.setup();
    renderSettings(detail);

    await screen.findByText('acme/web');
    await user.click(screen.getByTitle('Point at an existing clone elsewhere'));
    await user.type(screen.getByPlaceholderText('C:\\code\\existing-clone'), 'C:\\code\\already-cloned-web');
    await user.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/projects/7/repos/5/reference',
        expect.objectContaining({ method: 'PUT', body: JSON.stringify({ path: 'C:\\code\\already-cloned-web' }) }),
      ),
    );
  });
});

// Connected tools: the MCP servers found on this machine and in the repos,
// off until a project turns one on, and read-only until it allows changes.
describe('ProjectSettings connected tools', () => {
  afterEach(resetBetweenTests);

  it('lists the server with where it comes from and whether it is signed in, turns it on, and then offers Allow changes with the tool counts', async () => {
    const fetchMock = installFetchMock({
      gh: { configured: false, connection: null, project_path: '/tmp/p', repos: [] },
    });
    renderSettings(project, 'tools');
    const row = await screen.findByLabelText('MCP server linear');
    expect(within(row).getByText('connected')).toBeInTheDocument();
    expect(within(row).getByText('from this machine')).toBeInTheDocument();
    expect(within(row).queryByLabelText('Allow changes through linear')).not.toBeInTheDocument();

    await userEvent.setup().click(within(row).getByLabelText('Use linear'));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/projects/7/mcp',
        expect.objectContaining({ method: 'PUT', body: JSON.stringify({ enabled: ['linear'], write: [] }) }),
      ),
    );
    expect(await within(row).findByLabelText('Allow changes through linear')).not.toBeChecked();
    expect(within(row).getByText('30 tools, 18 read-only; the rest are refused')).toBeInTheDocument();
  });
});

// The shell around the six tabs: the plain /settings route, the rail, and
// that each tab renders the section it owns.
describe('ProjectSettings - tabbed shell', () => {
  afterEach(resetBetweenTests);

  function renderShell(initialPath: string, detail: ProjectDetail = project) {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <QueryClientProvider client={qc}>
        <MemoryRouter initialEntries={[initialPath]}>
          <Routes>
            <Route path="/projects/:projectId" element={<Outlet context={detail} />}>
              <Route path="settings" element={<Navigate to="general" replace />} />
              <Route path="settings/:tab" element={<ProjectSettings />} />
            </Route>
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }

  it('redirects /projects/7/settings to the general tab', async () => {
    installFetchMock({ gh: { configured: false, connection: null, project_path: project.project.path, repos: [] } });
    renderShell('/projects/7/settings');

    expect(await screen.findByDisplayValue('Smoke')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /General/ }).className).toContain('text-accent');
  });

  it('lists the six tabs in the rail for an admin, and no Verification tab', async () => {
    installFetchMock({ gh: { configured: false, connection: null, project_path: project.project.path, repos: [] } });
    renderShell('/projects/7/settings/general');

    for (const label of ['General', 'Runs', 'Repositories', 'Tools', 'People', 'Data']) {
      expect(await screen.findByRole('link', { name: label })).toBeInTheDocument();
    }
    expect(screen.queryByRole('link', { name: 'Verification' })).not.toBeInTheDocument();
  });

  it('sends an old /settings/verification link to the general tab', async () => {
    installFetchMock({ gh: { configured: false, connection: null, project_path: project.project.path, repos: [] } });
    renderShell('/projects/7/settings/verification');

    expect(await screen.findByDisplayValue('Smoke')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /General/ }).className).toContain('text-accent');
  });

  it('shows the whole project folder path, wrapped, with a copy button', async () => {
    const user = userEvent.setup();
    const long = 'C:\Users\someone\Desktop\a-very-long-folder-name\nested\deeper\and-deeper\Smoke';
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    installFetchMock({ gh: { configured: false, connection: null, project_path: long, repos: [] } });
    renderShell('/projects/7/settings/general', { ...project, project: { ...project.project, path: long } });

    const folder = await screen.findByTestId('project-folder');
    expect(folder.textContent).toBe(long);
    expect(folder).toHaveAttribute('title', long);
    expect(folder.className).toContain('break-all');

    await user.click(screen.getByRole('button', { name: 'Copy project folder path' }));
    expect(writeText).toHaveBeenCalledWith(long);
  });

  it('hides the admin-only Data tab from a member', async () => {
    installFetchMock({ gh: { configured: false, connection: null, project_path: project.project.path, repos: [] } });
    renderShell('/projects/7/settings/general', { ...project, project: { ...project.project, role: 'member' } });

    await screen.findByDisplayValue('Smoke');
    expect(screen.queryByRole('link', { name: 'Data' })).not.toBeInTheDocument();
  });

  it("renders the runs tab's own section when navigated to directly", async () => {
    installFetchMock({ gh: { configured: false, connection: null, project_path: project.project.path, repos: [] } });
    renderShell('/projects/7/settings/runs');

    expect(await screen.findByText('Auto-run from Ready')).toBeInTheDocument();
    expect(screen.queryByDisplayValue('Smoke')).not.toBeInTheDocument();
  });
});

describe('ProjectSettings - the video workspace row', () => {
  afterEach(resetBetweenTests);

  it('lists the video repository as one read-only row with its path and no repository controls', async () => {
    installFetchMock({ gh: { configured: false, connection: null, project_path: project.project.path, repos: [] } });
    const detail: ProjectDetail = {
      ...project,
      repos: [
        makeRepo({ id: 1, name: 'web' }),
        makeRepo({ id: 2, name: 'Video workspace', path: 'C:/proj/Smoke/video', role: 'video', role_source: 'set' }),
      ],
    };
    renderSettings(detail);

    const row = await screen.findByTestId('video-workspace-row');
    expect(within(row).getByText('Video workspace')).toBeInTheDocument();
    expect(within(row).getByText('C:/proj/Smoke/video')).toBeInTheDocument();
    // No default star, role, sync, memory or unregister controls on the row.
    expect(within(row).queryByRole('button')).not.toBeInTheDocument();
    expect(within(row).queryByRole('combobox')).not.toBeInTheDocument();
    // The product repository keeps its controls, and only it is offered a role.
    expect(screen.getByRole('button', { name: 'Unregister web' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Unregister Video workspace/ })).not.toBeInTheDocument();
    expect(screen.getAllByRole('combobox', { name: /What part of the product/ })).toHaveLength(1);
    expect(screen.queryByRole('option', { name: 'Video' })).not.toBeInTheDocument();
  });
});
