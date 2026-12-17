import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, Outlet } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import Memory from './Memory';
import type { MemoryFile, ProjectContext, ProjectDetail } from '../api';

// A tiny in-memory stand-in for the /api/projects/:id/memory* routes, so the page's
// fetch calls and the react-query refetch after each mutation exercise real state
// instead of a fixed canned response.

function makeState(): Record<string, MemoryFile[]> {
  return {
    project: [
      { name: 'lessons.md', content: '# Friday memory - project tier\n- one', updated_at: '2026-08-01T00:00:00.000Z' },
    ],
    system: [],
    global: [{ name: 'lessons.md', content: '# Friday memory - global tier\n- g', updated_at: null }],
  };
}

function installFetchMock(projectId: number, state: Record<string, MemoryFile[]>, context?: ProjectContext) {
  const base = `/api/projects/${projectId}/memory`;
  const fetchMock = vi.fn(async (url: string, opts: any = {}) => {
    const method = opts.method ?? 'GET';
    const body = opts.body ? JSON.parse(opts.body) : {};
    const json = (data: unknown, status = 200) => ({ ok: status < 400, status, json: async () => data }) as Response;

    if (url === base && method === 'GET') return json(state);

    // What memory holds of the repositories; a refresh flips it to running. A
    // fresh copy each time, so react-query sees the change rather than the same
    // object it already holds.
    if (context && url === `/api/projects/${projectId}/context` && method === 'GET') return json({ ...context });
    if (context && url === `/api/projects/${projectId}/context/sync` && method === 'POST') {
      context.running = true;
      return json({ ...context }, 202);
    }

    const filesMatch = url.match(new RegExp(`^${base}/(project|system|global)/files$`));
    if (filesMatch && method === 'POST') {
      const tier = filesMatch[1];
      const name = `${String(body.name).trim()}.md`;
      if (state[tier].some(f => f.name === name)) return json({ error: `${name} already exists in this tier` }, 400);
      const file: MemoryFile = { name, content: body.content ?? `# ${name}\n`, updated_at: '2026-08-02T00:00:00.000Z' };
      state[tier] = [...state[tier], file];
      return json(file);
    }

    const fileMatch = url.match(new RegExp(`^${base}/(project|system|global)/files/([^/]+)$`));
    if (fileMatch && method === 'PUT') {
      const [, tier, rawName] = fileMatch;
      const name = decodeURIComponent(rawName);
      let file = state[tier].find(f => f.name === name)!;
      if (body.name !== undefined) {
        file = { ...file, name: `${String(body.name).trim()}.md` };
      }
      if (body.content !== undefined) file = { ...file, content: body.content };
      state[tier] = state[tier].map(f => (f.name === name ? file : f));
      return json(file);
    }
    if (fileMatch && method === 'DELETE') {
      const [, tier, rawName] = fileMatch;
      const name = decodeURIComponent(rawName);
      state[tier] = state[tier].filter(f => f.name !== name);
      return json({ ok: true });
    }

    const optimizeMatch = url.match(new RegExp(`^${base}/(project|system|global)/optimize$`));
    if (optimizeMatch && method === 'POST') {
      const tier = optimizeMatch[1];
      const before = state[tier].length;
      state[tier] = [{ name: 'lessons.md', content: '# optimized', updated_at: '2026-08-03T00:00:00.000Z' }];
      return json({ files: state[tier], before, after: state[tier].length, cost_usd: 0.02 });
    }

    const entriesMatch = url.match(new RegExp(`^${base}/(project|system|global)/entries$`));
    if (entriesMatch && method === 'POST') {
      const tier = entriesMatch[1];
      const name = body.category ? `${body.category}.md` : 'lessons.md';
      const existing = state[tier].find(f => f.name === name);
      const file: MemoryFile = {
        name,
        content: `${existing?.content ?? (body.category ? `# ${body.category}\n` : '')}\n- (2026-09-04, Test Owner) ${String(body.text).trim()}\n`,
        updated_at: '2026-09-04T00:00:00.000Z',
      };
      state[tier] = existing ? state[tier].map(f => (f.name === name ? file : f)) : [...state[tier], file];
      return json(file);
    }

    throw new Error(`unhandled fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

// The shell hands the project down through the outlet; the page reads the role
// and the repo list from it. Without one, the page renders as for a viewer.
function renderMemory(projectId: number, detail?: ProjectDetail) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={[`/projects/${projectId}/memory`]}>
        <Routes>
          <Route path="/projects/:projectId" element={<Outlet context={detail} />}>
            <Route path="memory" element={<Memory />} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function makeDetail(role: 'admin' | 'member', repoCount = 1): ProjectDetail {
  return {
    project: {
      id: 7,
      name: 'Smoke',
      role,
      auto_run: false,
      max_concurrent: 2,
      max_run_cost: 0,
      auto_approve_plans: false,
      path: '/tmp/smoke',
      prefix: null,
      default_repo_id: null,
      github_account: null,
    },
    repos: Array.from({ length: repoCount }, (_, i) => ({
      id: i + 1,
      project_id: 7,
      name: `repo${i + 1}`,
      path: `/tmp/repo${i + 1}`,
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
    })),
    labels: [],
    members: [],
    workflows: [],
    spend: 0,
  };
}

describe('Memory page', () => {
  beforeEach(() => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows the project tier files by default and switches tiers without refetching', async () => {
    const user = userEvent.setup();
    const state = makeState();
    const fetchMock = installFetchMock(7, state);
    renderMemory(7);

    expect(await screen.findByRole('button', { name: 'lessons.md' })).toBeInTheDocument();
    // The file list and the auto-selected file's content settle in separate renders,
    // so wait for the editor rather than assuming it is there the same tick. The
    // editable source only shows in Raw mode; Preview is the default.
    await user.click(await screen.findByRole('button', { name: 'raw' }));
    expect(await screen.findByDisplayValue(/project tier/)).toBeInTheDocument();

    await user.click(screen.getByRole('tab', { name: 'Global' }));
    expect(await screen.findByDisplayValue(/global tier/)).toBeInTheDocument();

    // Only the initial GET; tabs just filter the already-fetched tiers.
    expect(fetchMock.mock.calls.filter(c => c[1]?.method === undefined || c[1].method === 'GET')).toHaveLength(1);
  });

  it('edits and saves a file, sending the new content as a PUT', async () => {
    const user = userEvent.setup();
    const state = makeState();
    const fetchMock = installFetchMock(7, state);
    renderMemory(7);

    await user.click(await screen.findByRole('button', { name: 'raw' }));
    const textarea = await screen.findByDisplayValue(/project tier/);
    await user.type(textarea, '\n- two');

    const saveBtn = screen.getByRole('button', { name: /Save lessons\.md/ });
    expect(saveBtn).toBeEnabled();
    await user.click(saveBtn);

    const putCall = fetchMock.mock.calls.find(c => c[1]?.method === 'PUT');
    expect(putCall).toBeTruthy();
    expect(putCall![0]).toBe('/api/projects/7/memory/project/files/lessons.md');
    expect(JSON.parse(putCall![1].body).content).toContain('- two');
  });

  it('creates a new file via the New file modal', async () => {
    const user = userEvent.setup();
    const state = makeState();
    const fetchMock = installFetchMock(7, state);
    renderMemory(7);

    await screen.findByRole('button', { name: 'lessons.md' });
    await user.click(screen.getByRole('button', { name: /New file/ }));
    await user.type(screen.getByPlaceholderText('code-style'), 'code style');
    await user.click(screen.getByRole('button', { name: 'Create' }));

    const postCall = fetchMock.mock.calls.find(
      c => c[1]?.method === 'POST' && c[0] === '/api/projects/7/memory/project/files',
    );
    expect(postCall).toBeTruthy();
    expect(JSON.parse(postCall![1].body)).toEqual({ name: 'code style' });
    expect(await screen.findByRole('button', { name: 'code style.md' })).toBeInTheDocument();
  });

  it('deletes the selected file after confirming', async () => {
    const user = userEvent.setup();
    const state = makeState();
    state.project.push({ name: 'scratch.md', content: '# scratch', updated_at: null });
    const fetchMock = installFetchMock(7, state);
    renderMemory(7);

    await user.click(await screen.findByText('scratch.md'));
    await user.click(screen.getByTitle('Delete'));

    expect(window.confirm).toHaveBeenCalled();
    const delCall = fetchMock.mock.calls.find(c => c[1]?.method === 'DELETE');
    expect(delCall![0]).toBe('/api/projects/7/memory/project/files/scratch.md');
    await screen.findByRole('button', { name: 'lessons.md' });
    expect(screen.queryByText('scratch.md')).not.toBeInTheDocument();
  });

  it('optimizes the active tier and reloads the collapsed file list', async () => {
    const user = userEvent.setup();
    const state = makeState();
    state.project.push({ name: 'scratch.md', content: '# scratch', updated_at: null });
    const fetchMock = installFetchMock(7, state);
    renderMemory(7);

    await screen.findByText('scratch.md');
    await user.click(await screen.findByRole('button', { name: 'raw' }));
    await user.click(screen.getByRole('button', { name: /Optimize project/ }));

    const optimizeCall = fetchMock.mock.calls.find(
      c => c[1]?.method === 'POST' && c[0] === '/api/projects/7/memory/project/optimize',
    );
    expect(optimizeCall).toBeTruthy();

    expect(await screen.findByDisplayValue(/optimized/)).toBeInTheDocument();
    expect(screen.queryByText('scratch.md')).not.toBeInTheDocument();
  });

  it('adds a manual entry through the compose box and shows it appended to lessons.md', async () => {
    const user = userEvent.setup();
    const state = makeState();
    const fetchMock = installFetchMock(7, state);
    renderMemory(7);

    await screen.findByRole('button', { name: 'lessons.md' });
    await user.click(await screen.findByRole('button', { name: 'raw' }));
    const box = screen.getByPlaceholderText(/Tell Friday something to remember/);
    await user.type(box, 'always run the linter first');
    await user.click(screen.getByRole('button', { name: /Add to memory/ }));

    const postCall = fetchMock.mock.calls.find(
      c => c[1]?.method === 'POST' && c[0] === '/api/projects/7/memory/project/entries',
    );
    expect(postCall).toBeTruthy();
    expect(JSON.parse(postCall![1].body)).toEqual({ text: 'always run the linter first' });
    expect(await screen.findByDisplayValue(/always run the linter first/)).toBeInTheDocument();
    expect((box as HTMLTextAreaElement).value).toBe('');
  });

  it('lets a manual entry target any tier from the compose box, not just project', async () => {
    const user = userEvent.setup();
    const state = makeState();
    const fetchMock = installFetchMock(7, state);
    renderMemory(7);

    await screen.findByRole('button', { name: 'lessons.md' });
    await user.click(screen.getByRole('combobox', { name: /Tier to add this entry to/i }));
    await user.click(screen.getByRole('option', { name: 'Global' }));
    await user.type(screen.getByPlaceholderText(/Tell Friday something to remember/), 'cross-project note');
    await user.click(screen.getByRole('button', { name: /Add to memory/ }));

    const postCall = fetchMock.mock.calls.find(
      c => c[1]?.method === 'POST' && c[0] === '/api/projects/7/memory/global/entries',
    );
    expect(postCall).toBeTruthy();
    expect(JSON.parse(postCall![1].body)).toEqual({ text: 'cross-project note' });
  });

  it('adds a manual entry with a category through the compose box and posts it', async () => {
    const user = userEvent.setup();
    const state = makeState();
    const fetchMock = installFetchMock(7, state);
    renderMemory(7);

    await screen.findByRole('button', { name: 'lessons.md' });
    await user.click(screen.getByRole('combobox', { name: /Category for this entry/i }));
    await user.click(screen.getByRole('option', { name: 'git' }));
    await user.type(screen.getByPlaceholderText(/Tell Friday something to remember/), 'rebase before opening a PR');
    await user.click(screen.getByRole('button', { name: /Add to memory/ }));

    const postCall = fetchMock.mock.calls.find(
      c => c[1]?.method === 'POST' && c[0] === '/api/projects/7/memory/project/entries',
    );
    expect(postCall).toBeTruthy();
    expect(JSON.parse(postCall![1].body)).toEqual({ text: 'rebase before opening a PR', category: 'git' });
    expect(await screen.findByRole('button', { name: 'Save git.md' })).toBeInTheDocument();
  });

  it('leaves category at none and posts no category', async () => {
    const user = userEvent.setup();
    const state = makeState();
    const fetchMock = installFetchMock(7, state);
    renderMemory(7);

    await screen.findByRole('button', { name: 'lessons.md' });
    await user.type(screen.getByPlaceholderText(/Tell Friday something to remember/), 'always run the linter first');
    await user.click(screen.getByRole('button', { name: /Add to memory/ }));

    const postCall = fetchMock.mock.calls.find(
      c => c[1]?.method === 'POST' && c[0] === '/api/projects/7/memory/project/entries',
    );
    expect(postCall).toBeTruthy();
    expect(JSON.parse(postCall![1].body)).toEqual({ text: 'always run the linter first' });
  });

  it('shows a category badge next to a file named after a category', async () => {
    const state = makeState();
    state.project.push({ name: 'git.md', content: '# Git\n- rebase, do not merge', updated_at: null });
    installFetchMock(7, state);
    renderMemory(7);

    await screen.findByRole('button', { name: 'lessons.md' });
    const gitButton = await screen.findByRole('button', { name: /git\.md/ });
    expect(gitButton).toHaveTextContent('git');
  });

  it('previews the selected file as rendered Markdown by default, and keeps unsaved raw edits when toggling back', async () => {
    const user = userEvent.setup();
    const state = makeState();
    installFetchMock(7, state);
    renderMemory(7);

    await screen.findByRole('button', { name: 'lessons.md' });
    // Preview is the default: the heading renders as an element, not literal `#` text.
    expect(await screen.findByRole('heading', { name: 'Friday memory - project tier' })).toBeInTheDocument();
    expect(screen.queryByDisplayValue(/project tier/)).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'raw' }));
    const textarea = await screen.findByDisplayValue(/project tier/);
    await user.type(textarea, '\n- unsaved edit');

    await user.click(screen.getByRole('button', { name: 'preview' }));
    expect(await screen.findByText(/unsaved edit/)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'raw' }));
    expect(await screen.findByDisplayValue(/unsaved edit/)).toBeInTheDocument();
  });

  it('disables the Optimize button for a tier with no files', async () => {
    const user = userEvent.setup();
    const state = makeState();
    installFetchMock(7, state);
    renderMemory(7);

    await screen.findByRole('button', { name: 'lessons.md' });
    await user.click(screen.getByRole('tab', { name: 'System' }));

    const btn = await screen.findByRole('button', { name: /Optimize system/ });
    expect(btn).toBeDisabled();
  });
});

describe('Memory page, synced files', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('shows a file "Refresh repo memory" wrote as synced and read-only, without rename, delete or save', async () => {
    const user = userEvent.setup();
    const state = makeState();
    state.project.push({
      name: 'Repo web - synced.md',
      content: '<!-- synced from repository "web" -->\n# web\n',
      updated_at: '2026-09-03T00:00:00.000Z',
    });
    installFetchMock(7, state);
    renderMemory(7);
    await user.click(await screen.findByRole('button', { name: /Repo web - synced/ }));
    expect(await screen.findByText('synced from a repository')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'raw' }));
    const box = screen.getByDisplayValue(/synced from repository "web"/);
    expect((box as HTMLTextAreaElement).readOnly).toBe(true);
    expect(screen.queryByTitle('Rename')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Delete')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^Save / })).not.toBeInTheDocument();
  });
});

// "Refresh repo memory" lives on the Memory page, next to Optimize, for an admin
// of a project that has repositories. It reads the clones on disk into the
// project tier; it does not pull from GitHub.
describe('Memory page, Refresh repo memory', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const unread = (): ProjectContext => ({
    running: false,
    repos: [
      {
        repo_id: 1,
        name: 'repo1',
        synced_at: null,
        stale: true,
        error: null,
        cost_usd: 0,
        inventory: null,
        manifest_at: null,
      },
    ],
  });

  it('lets an admin read the repositories into memory, and shows the dot until they are', async () => {
    const user = userEvent.setup();
    const context = unread();
    const fetchMock = installFetchMock(7, makeState(), context);
    renderMemory(7, makeDetail('admin'));

    const button = await screen.findByRole('button', { name: 'Refresh repo memory' });
    await vi.waitFor(() => expect(screen.getByTestId('memory-dot')).toBeInTheDocument());
    expect(button).toHaveAttribute('title', 'The repositories have not been read into memory yet');

    await user.click(button);
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/projects/7/context/sync',
        expect.objectContaining({ method: 'POST' }),
      ),
    );
    expect(await screen.findByRole('button', { name: 'Refreshing repo memory' })).toBeDisabled();
  });

  it('is quiet once memory is up to date with the repositories', async () => {
    const context: ProjectContext = {
      running: false,
      repos: [
        {
          repo_id: 1,
          name: 'repo1',
          synced_at: '2026-09-03T00:00:00Z',
          stale: false,
          error: null,
          cost_usd: 0.04,
          inventory: null,
          manifest_at: null,
        },
      ],
    };
    installFetchMock(7, makeState(), context);
    renderMemory(7, makeDetail('admin'));
    const button = await screen.findByRole('button', { name: 'Refresh repo memory' });
    await vi.waitFor(() => expect(button).toHaveAttribute('title', 'Memory is up to date with the repositories'));
    expect(screen.queryByTestId('memory-dot')).not.toBeInTheDocument();
  });

  it('is absent for a member, for a project with no repositories, and on the other tiers', async () => {
    const user = userEvent.setup();
    installFetchMock(7, makeState(), unread());
    renderMemory(7, makeDetail('member'));
    expect(await screen.findByRole('button', { name: 'Optimize project' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Refresh repo memory' })).not.toBeInTheDocument();
    cleanup();

    installFetchMock(7, makeState(), unread());
    renderMemory(7, makeDetail('admin', 0));
    expect(await screen.findByRole('button', { name: 'Optimize project' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Refresh repo memory' })).not.toBeInTheDocument();
    cleanup();

    installFetchMock(7, makeState(), unread());
    renderMemory(7, makeDetail('admin'));
    expect(await screen.findByRole('button', { name: 'Refresh repo memory' })).toBeInTheDocument();
    await user.click(screen.getByRole('tab', { name: 'Global' }));
    expect(await screen.findByRole('button', { name: 'Optimize global' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Refresh repo memory' })).not.toBeInTheDocument();
  });
});
