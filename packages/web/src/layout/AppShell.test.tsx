import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AppShell } from './AppShell';

const currentUser = vi.hoisted(() => ({ role: 'owner' }));

vi.mock('../App', () => ({
  useUser: () => ({ id: 1, email: 'a@b.com', name: 'Ada Lovelace', role: currentUser.role, avatar_color: '#6e8bff' }),
}));

const postMock = vi.hoisted(() => vi.fn().mockResolvedValue({ id: 42 }));
const getMock = vi.hoisted(() => vi.fn());

vi.mock('../api', async () => {
  const actual = await vi.importActual<typeof import('../api')>('../api');
  return {
    ...actual,
    api: {
      ...actual.api,
      get: getMock,
      post: postMock,
    },
  };
});

// Radix keeps a closing dialog's content mounted for its exit animation, but jsdom has
// no real CSS animation to wait on, so the real Modal unmounts a closed dialog's content
// on the very next render - it never shows a test what NewProjectModal renders for that
// last, closing frame. `alwaysMounted` swaps in a stand-in that keeps rendering
// regardless of `open`, so a test can see whether that frame is the empty "no folder
// chosen yet" state; every other test leaves it off and gets the real Modal.
const modalMountMode = vi.hoisted(() => ({ alwaysMounted: false }));

vi.mock('../components/ui/dialog', async () => {
  const actual = await vi.importActual<typeof import('../components/ui/dialog')>('../components/ui/dialog');
  return {
    ...actual,
    Modal: (props: Parameters<typeof actual.Modal>[0]) =>
      modalMountMode.alwaysMounted ? (
        <div data-state={props.open ? 'open' : 'closed'}>
          {props.title !== undefined && <h2>{props.title}</h2>}
          {props.children}
        </div>
      ) : (
        <actual.Modal {...props} />
      ),
  };
});

function renderShell(initialEntries = ['/']) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <MemoryRouter initialEntries={initialEntries}>
        <Routes>
          <Route element={<AppShell />}>
            <Route index element={<div>page content</div>} />
            <Route path="assistant" element={<div>assistant page</div>} />
            <Route path="settings" element={<div>settings page</div>} />
            <Route path="projects/:projectId/board" element={<div>board page</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function mockDashboard(
  projects: Array<{ id: number; name: string; counts: Record<string, number>; drafting?: number }>,
) {
  getMock.mockImplementation(async (url: string) => {
    if (url === '/api/dashboard') {
      return { projects: projects.map(p => ({ ...p, members: [], last_activity: '' })), waiting: [] };
    }
    if (url === '/api/update-status') return { behind: 0, subject: '' };
    throw new Error(`unhandled GET ${url}`);
  });
}

describe('AppShell sidebar collapse', () => {
  beforeEach(() => {
    localStorage.clear();
    mockDashboard([{ id: 1, name: 'Project Alpha', counts: {} }]);
  });

  afterEach(() => {
    cleanup();
  });

  it('starts expanded showing nav labels and persists collapsed state on toggle', async () => {
    const user = userEvent.setup();
    renderShell();

    expect(await screen.findByText('Dashboard')).toBeInTheDocument();
    expect(screen.getByText('Marketplace')).toBeInTheDocument();
    expect(await screen.findByText('Project Alpha')).toBeInTheDocument();

    const toggle = screen.getByTitle('Collapse sidebar');
    await user.click(toggle);

    expect(screen.queryByText('Dashboard')).not.toBeInTheDocument();
    expect(screen.queryByText('Marketplace')).not.toBeInTheDocument();
    expect(screen.queryByText('Project Alpha')).not.toBeInTheDocument();
    expect(screen.getByTitle('Expand sidebar')).toBeInTheDocument();
    expect(localStorage.getItem('friday.sidebarCollapsed')).toBe('1');

    await user.click(screen.getByTitle('Expand sidebar'));

    expect(await screen.findByText('Dashboard')).toBeInTheDocument();
    expect(localStorage.getItem('friday.sidebarCollapsed')).toBe('0');
  });

  // The collapsed rail peeks open under the mouse and shuts again when it
  // leaves, without touching the saved preference.
  it('peeks open while the mouse is over the collapsed rail and shuts when it leaves', async () => {
    localStorage.setItem('friday.sidebarCollapsed', '1');
    const user = userEvent.setup();
    renderShell();

    const rail = await screen.findByRole('complementary');
    await screen.findByTitle('Expand sidebar');

    await user.hover(rail);
    expect(await screen.findByText('Dashboard')).toBeInTheDocument();
    expect(await screen.findByText('Project Alpha')).toBeInTheDocument();
    expect(screen.getByTitle('Keep sidebar open')).toBeInTheDocument();
    expect(localStorage.getItem('friday.sidebarCollapsed')).toBe('1');

    await user.unhover(rail);
    expect(screen.queryByText('Dashboard')).not.toBeInTheDocument();
    expect(screen.getByTitle('Expand sidebar')).toBeInTheDocument();
  });

  it('stays open once a peek is pinned, and shuts at once when collapsed under the mouse', async () => {
    localStorage.setItem('friday.sidebarCollapsed', '1');
    const user = userEvent.setup();
    renderShell();

    const rail = await screen.findByRole('complementary');
    await user.hover(rail);
    await user.click(await screen.findByTitle('Keep sidebar open'));
    expect(localStorage.getItem('friday.sidebarCollapsed')).toBe('0');

    await user.unhover(rail);
    expect(screen.getByText('Dashboard')).toBeInTheDocument();
    expect(screen.getByTitle('Collapse sidebar')).toBeInTheDocument();

    // Collapsing while the mouse is still over the sidebar shuts it and holds
    // it shut until the mouse leaves and comes back.
    await user.click(screen.getByTitle('Collapse sidebar'));
    expect(screen.queryByText('Dashboard')).not.toBeInTheDocument();
    await new Promise<void>(resolve => {
      setTimeout(resolve, 200);
    });
    expect(screen.queryByText('Dashboard')).not.toBeInTheDocument();
    expect(screen.getByTitle('Expand sidebar')).toBeInTheDocument();
    expect(localStorage.getItem('friday.sidebarCollapsed')).toBe('1');
  });

  it('renders collapsed on mount when localStorage has a saved preference', async () => {
    localStorage.setItem('friday.sidebarCollapsed', '1');
    renderShell();

    await screen.findByTitle('Expand sidebar');
    expect(screen.queryByText('Dashboard')).not.toBeInTheDocument();
  });
});

// Task #145: the corner orb's conversation also has a page of its own, and the
// only way to it is this nav entry - on the rail and in the mobile drawer alike.
describe('AppShell Friday nav entry', () => {
  beforeEach(() => {
    localStorage.clear();
    mockDashboard([{ id: 1, name: 'Project Alpha', counts: {} }]);
  });

  afterEach(() => {
    cleanup();
  });

  it('sits between Dashboard and Marketplace and opens the full-screen page', async () => {
    const user = userEvent.setup();
    renderShell();

    const friday = await screen.findByRole('link', { name: 'Friday' });
    expect(friday).toHaveAttribute('href', '/assistant');

    const labels = screen.getAllByRole('link').map(a => a.getAttribute('href'));
    expect(labels.slice(0, 3)).toEqual(['/', '/assistant', '/marketplace']);

    await user.click(friday);
    expect(await screen.findByText('assistant page')).toBeInTheDocument();
  });

  it('keeps its icon and title on the collapsed rail', async () => {
    const user = userEvent.setup();
    renderShell();

    await screen.findByText('Dashboard');
    await user.click(screen.getByTitle('Collapse sidebar'));

    expect(screen.getByTitle('Friday')).toHaveAttribute('href', '/assistant');
  });
});

describe('AppShell new project modal', () => {
  beforeEach(() => {
    mockDashboard([{ id: 1, name: 'Project Alpha', counts: {} }]);
  });

  afterEach(() => {
    cleanup();
    postMock.mockClear();
    modalMountMode.alwaysMounted = false;
  });

  it('sends the chosen folder as root_path when one is typed', async () => {
    const user = userEvent.setup();
    renderShell();

    await user.click(screen.getByTitle('New project'));
    await user.type(screen.getByPlaceholderText('My Product'), 'My Product');
    await user.type(screen.getByPlaceholderText(/C:\\code\\/), 'C:\\code\\my-product');
    await user.click(screen.getByRole('button', { name: 'Create project' }));

    await vi.waitFor(() => expect(postMock).toHaveBeenCalled());
    expect(postMock).toHaveBeenCalledWith('/api/projects', { name: 'My Product', root_path: 'C:\\code\\my-product' });
  });

  it('omits root_path when the folder field is left blank', async () => {
    const user = userEvent.setup();
    renderShell();

    await user.click(screen.getByTitle('New project'));
    await user.type(screen.getByPlaceholderText('My Product'), 'Default Folder Project');
    await user.click(screen.getByRole('button', { name: 'Create project' }));

    await vi.waitFor(() => expect(postMock).toHaveBeenCalled());
    expect(postMock).toHaveBeenCalledWith('/api/projects', { name: 'Default Folder Project' });
  });

  // The dialog used to flash back to its empty, no-folder-chosen state for one frame
  // between a project being created and the app navigating away: the scan effect
  // cleared `scan` whenever `open` changed at all, including the moment it turned
  // false to close, not only when someone cleared the folder field while open.
  it('closes the dialog and lands on the new project board, without a stale empty state', async () => {
    const user = userEvent.setup();
    renderShell();

    await user.click(screen.getByTitle('New project'));
    await user.type(screen.getByPlaceholderText('My Product'), 'My Product');
    await user.click(screen.getByRole('button', { name: 'Create project' }));

    await vi.waitFor(() => expect(postMock).toHaveBeenCalled());
    expect(screen.queryByText('New project')).not.toBeInTheDocument();
    expect(await screen.findByText('board page')).toBeInTheDocument();
  });

  it('does not clear its found repositories back to empty as it closes', async () => {
    // The real Modal unmounts a closed dialog's content before a test ever gets to
    // see it in jsdom, so this test swaps in the always-rendered stand-in to look at
    // the frame the dialog renders right as it closes.
    modalMountMode.alwaysMounted = true;
    getMock.mockImplementation(async (url: string) => {
      if (url === '/api/dashboard') return { projects: [], waiting: [] };
      if (url === '/api/update-status') return { behind: 0, subject: '' };
      if (url.startsWith('/api/fs/repos')) {
        return {
          path: 'C:\\code\\my-product',
          is_repo: false,
          truncated: false,
          repos: [{ path: 'C:\\code\\my-product\\api', name: 'api', remote: null, default_branch: 'main' }],
        };
      }
      throw new Error(`unhandled GET ${url}`);
    });
    const user = userEvent.setup();
    renderShell();

    await user.click(screen.getByTitle('New project'));
    await user.type(screen.getByPlaceholderText('My Product'), 'My Product');
    await user.type(screen.getByPlaceholderText(/C:\\code\\/), 'C:\\code\\my-product');
    await screen.findByText('1 repository found');

    await user.click(screen.getByRole('button', { name: 'Create project' }));
    await vi.waitFor(() => expect(postMock).toHaveBeenCalled());

    // "Add later" only shows once the found repositories are gone, which is exactly
    // the empty state the close used to flash back to.
    expect(screen.queryByText('Add later')).not.toBeInTheDocument();
  });
});

// Task #74: a project row in the drawer is the only place a running task shows up
// before you open the project, so the live counts from /api/dashboard have to reach it.
describe('AppShell running-task indicators', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it('shows a running-count badge and a waiting dot on a project row with both', async () => {
    mockDashboard([{ id: 1, name: 'Project Alpha', counts: { running: 3, waiting: 1 } }]);
    renderShell();

    const badge = await screen.findByTitle('3 running');
    expect(badge).toHaveTextContent('3');
    expect(screen.getByTitle('waiting for you')).toBeInTheDocument();
  });

  it('shows nothing extra on a project row with nothing running or waiting', async () => {
    mockDashboard([{ id: 1, name: 'Project Alpha', counts: {} }]);
    renderShell();

    await screen.findByText('Project Alpha');
    expect(screen.queryByTitle(/running/)).not.toBeInTheDocument();
    expect(screen.queryByTitle('waiting for you')).not.toBeInTheDocument();
  });

  it('collapses to a single rail dot per project, with waiting outranking running', async () => {
    const user = userEvent.setup();
    mockDashboard([
      { id: 1, name: 'Project Alpha', counts: { running: 2, waiting: 1 } },
      { id: 2, name: 'Project Beta', counts: { running: 2 } },
    ]);
    renderShell();

    await screen.findByText('Project Alpha');
    await user.click(screen.getByTitle('Collapse sidebar'));
    await screen.findByTitle('Expand sidebar');

    // Collapsed, the running badge's own title is gone - only a rail dot is left, and
    // a question waiting on a human (Alpha) outranks a run that is merely busy (Beta).
    expect(screen.queryByTitle('2 running')).not.toBeInTheDocument();
    const alphaRow = screen.getByTitle('Project Alpha');
    const betaRow = screen.getByTitle('Project Beta');
    expect(alphaRow.querySelector('.bg-warn')).toBeTruthy();
    expect(alphaRow.querySelector('.bg-ember')).toBeFalsy();
    expect(betaRow.querySelector('.bg-ember')).toBeTruthy();
    expect(betaRow.querySelector('.bg-warn')).toBeFalsy();
  });
});

// Task #103: a draft the AI is still writing has no task row yet, so it shows
// up nowhere else on a project's sidebar entry until it reaches ready/error.
describe('AppShell drafting indicator', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it('shows a drafting dot on an otherwise idle project row', async () => {
    mockDashboard([{ id: 1, name: 'Project Alpha', counts: {}, drafting: 1 }]);
    renderShell();

    const dot = await screen.findByTitle('drafting a ticket');
    expect(dot).toBeInTheDocument();
  });

  it('shows nothing when no draft is in progress', async () => {
    mockDashboard([{ id: 1, name: 'Project Alpha', counts: {}, drafting: 0 }]);
    renderShell();

    await screen.findByText('Project Alpha');
    expect(screen.queryByTitle('drafting a ticket')).not.toBeInTheDocument();
  });

  it('collapses to a rail dot that yields to running and waiting', async () => {
    const user = userEvent.setup();
    mockDashboard([
      { id: 1, name: 'Project Alpha', counts: { running: 1 }, drafting: 1 },
      { id: 2, name: 'Project Beta', counts: {}, drafting: 1 },
    ]);
    renderShell();

    await screen.findByText('Project Alpha');
    await user.click(screen.getByTitle('Collapse sidebar'));
    await screen.findByTitle('Expand sidebar');

    const alphaRow = screen.getByTitle('Project Alpha');
    const betaRow = screen.getByTitle('Project Beta');
    // Alpha has a running task, so the ember dot wins over the drafting one.
    expect(alphaRow.querySelector('.bg-ember')).toBeTruthy();
    expect(alphaRow.querySelector('.bg-accent')).toBeFalsy();
    // Beta has nothing else going on, so the drafting dot shows.
    expect(betaRow.querySelector('.bg-accent')).toBeTruthy();
  });
});

// Task #80: the profile avatar in the sidebar footer opens a dropdown rather than
// doing nothing - name/email, a Settings link for admins, and Escape-to-close.
describe('AppShell user menu', () => {
  beforeEach(() => {
    localStorage.clear();
    mockDashboard([]);
  });

  afterEach(() => {
    cleanup();
    currentUser.role = 'owner';
  });

  it('opens from the avatar button showing name and email, and closes on Escape', async () => {
    const user = userEvent.setup();
    renderShell();

    await user.click(screen.getByTitle('Ada Lovelace'));

    expect(screen.getByText('a@b.com · owner')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /sign out/i })).toBeInTheDocument();

    await user.keyboard('{Escape}');

    expect(screen.queryByRole('button', { name: /sign out/i })).not.toBeInTheDocument();
  });

  it('shows Settings for an owner and navigates to it, closing the menu', async () => {
    const user = userEvent.setup();
    renderShell();

    await user.click(screen.getByTitle('Ada Lovelace'));
    await user.click(screen.getByRole('button', { name: /^settings$/i }));

    expect(await screen.findByText('settings page')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /sign out/i })).not.toBeInTheDocument();
  });

  it('offers Settings to a member too, since the Personal tab is theirs', async () => {
    currentUser.role = 'member';
    const user = userEvent.setup();
    renderShell();

    await user.click(screen.getByTitle('Ada Lovelace'));
    await user.click(screen.getByRole('button', { name: /^settings$/i }));

    expect(await screen.findByText('settings page')).toBeInTheDocument();
  });

  // Theme, accent, notifications and the password moved onto the Settings page's
  // Personal tab, so the popover is down to identity, Settings, and Sign out.
  it('no longer carries theme, accent, notifications or the password form', async () => {
    const user = userEvent.setup();
    renderShell();

    await user.click(screen.getByTitle('Ada Lovelace'));

    expect(screen.queryByRole('button', { name: /theme/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /notifications/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /change password/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /accent/i })).not.toBeInTheDocument();
  });
});

// Task #111: the branch/sync row used to sit under each project name in the
// sidebar drawer; it now lives in a footer pinned to the bottom of the window,
// showing whichever project is currently open.
describe('AppShell repo status footer', () => {
  beforeEach(() => {
    localStorage.clear();
    mockDashboard([{ id: 1, name: 'Project Alpha', counts: {} }]);
    getMock.mockImplementation(async (url: string) => {
      if (url === '/api/dashboard') {
        return {
          projects: [{ id: 1, name: 'Project Alpha', counts: {}, members: [], last_activity: '' }],
          waiting: [],
        };
      }
      if (url === '/api/update-status') return { behind: 0, subject: '' };
      if (url === '/api/projects/1/repo-heads') {
        return {
          admin: true,
          repos: [
            {
              repo_id: 5,
              name: 'web',
              branch: 'main',
              dirty: false,
              default_branch: 'main',
              source: 'local',
              has_remote: true,
              cloned: true,
            },
          ],
        };
      }
      throw new Error(`unhandled GET ${url}`);
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('shows no branch/sync row under the project name in the drawer', async () => {
    renderShell();

    await screen.findByText('Project Alpha');
    expect(screen.queryByText('main')).not.toBeInTheDocument();
  });

  it('does not show the footer on a page with no project open', async () => {
    renderShell();

    await screen.findByText('page content');
    expect(screen.queryByText('main')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Sync web' })).not.toBeInTheDocument();
  });

  it('shows the footer with the branch and sync button for the open project', async () => {
    renderShell(['/projects/1/board']);

    await screen.findByText('board page');
    expect(await screen.findByText('main')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sync web' })).toBeInTheDocument();
  });

  it('keeps the footer visible when the sidebar is collapsed', async () => {
    const user = userEvent.setup();
    renderShell(['/projects/1/board']);

    await screen.findByText('board page');
    await screen.findByText('main');

    await user.click(screen.getByTitle('Collapse sidebar'));
    await screen.findByTitle('Expand sidebar');

    expect(screen.getByText('main')).toBeInTheDocument();
  });
});
