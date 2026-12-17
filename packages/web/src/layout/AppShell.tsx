import { useEffect, useRef, useState } from 'react';
import { Outlet, NavLink, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  LayoutDashboard,
  Sparkles,
  Store,
  Settings,
  FolderGit2,
  Plus,
  LogOut,
  Menu,
  ArrowDownToLine,
} from 'lucide-react';
import { DesktopUpdate } from './DesktopUpdate';
import { RepoStatusFooter } from './RepoStatusFooter';
import { Logo } from '../components/Logo';
import { BrowseButton } from '../components/FolderPicker';
import { api, type DashboardPayload, type FoundRepo, type FoundRepos } from '../api';
import { Avatar, Badge, Button, Modal, Field, Input, Spinner, toastError, useToast } from '../ui';
import { useUser } from '../App';

// Desktop keeps the persistent (collapsible) sidebar; below lg it becomes a
// slide-in drawer behind a hamburger in a mobile top bar.
function useIsDesktop(): boolean {
  const supported = typeof window !== 'undefined' && typeof window.matchMedia === 'function';
  const [is, setIs] = useState(() => (supported ? window.matchMedia('(min-width: 1024px)').matches : true));
  useEffect(() => {
    if (!supported) return;
    const mq = window.matchMedia('(min-width: 1024px)');
    const fn = () => setIs(mq.matches);
    mq.addEventListener('change', fn);
    return () => mq.removeEventListener('change', fn);
  }, [supported]);
  return is;
}

function UpdateBanner() {
  const user = useUser();
  const toast = useToast();
  const [updating, setUpdating] = useState(false);
  const { data } = useQuery<{ behind: number; subject: string; unavailable?: boolean }>({
    queryKey: ['update-status'],
    queryFn: () => api.get('/api/update-status'),
    refetchInterval: 5 * 60 * 1000,
    staleTime: 60_000,
  });

  const isAdmin = user.role === 'owner' || user.role === 'admin';
  if (!isAdmin || !data || data.unavailable || data.behind === 0) return null;

  const update = async () => {
    if (
      !confirm(
        `Update Friday to the latest main (${data.behind} commit${data.behind > 1 ? 's' : ''})? It pulls, installs, tests, builds, and restarts. Active runs reattach automatically.`,
      )
    )
      return;
    setUpdating(true);
    try {
      await api.post('/api/update');
      toast('Updating; the app restarts itself when the new build is ready');
      // The old server keeps answering until the updater swaps it: wait for
      // health to go down and come back, then reload into the new bundle.
      let sawDown = false;
      const poll = setInterval(() => {
        void (async () => {
          try {
            await api.get('/api/health');
            if (sawDown) {
              clearInterval(poll);
              location.reload();
            }
          } catch {
            sawDown = true;
          }
        })();
      }, 2500);
      setTimeout(() => clearInterval(poll), 10 * 60_000);
    } catch (err) {
      toastError(err);
      setUpdating(false);
    }
  };

  return (
    <div className="shrink-0 flex items-center gap-3 px-4 h-9 bg-accent-soft border-b border-accent/40 text-[12.5px]">
      <ArrowDownToLine size={13} className="text-accent shrink-0" />
      <span className="text-ink truncate">
        Friday is{' '}
        <b>
          {data.behind} commit{data.behind > 1 ? 's' : ''}
        </b>{' '}
        behind main
        {data.subject && <span className="text-muted max-sm:hidden"> · latest: {data.subject}</span>}
      </span>
      <span className="flex-1" />
      <Button
        size="sm"
        variant="primary"
        className="shrink-0 whitespace-nowrap"
        onClick={() => void update()}
        disabled={updating}
      >
        {updating ? 'Updating...' : 'Update and restart'}
      </Button>
    </div>
  );
}

export function useDashboardData() {
  return useQuery<DashboardPayload>({
    queryKey: ['dashboard'],
    queryFn: () => api.get('/api/dashboard'),
  });
}

function UserMenu({ collapsed, onNavigate }: { collapsed: boolean; onNavigate: () => void }) {
  const user = useUser();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const logout = async () => {
    await api.post('/api/auth/logout');
    location.href = '/';
  };

  return (
    <div ref={ref} className="relative">
      {open && (
        <div
          role="menu"
          className={`absolute bottom-11 bg-panel border border-bord rounded-xl shadow-[var(--shadow)] p-1.5 fade-in z-20 ${collapsed ? 'left-0 w-56' : 'left-0 right-0'}`}
        >
          <div className="px-2.5 py-2 border-b border-bord mb-1">
            <div className="text-[13px] font-semibold text-ink-strong truncate">{user.name}</div>
            <div className="text-[11.5px] text-muted truncate">
              {user.email} · {user.role}
            </div>
          </div>
          {/* Theme, accent, notifications and the password now live on the
              Settings page's Personal tab, which every user can open, so this
              menu is down to who you are and the two ways out of it. */}
          <button
            onClick={() => {
              setOpen(false);
              onNavigate();
              navigate('/settings');
            }}
            className="flex items-center gap-2 w-full px-2.5 h-8 rounded-lg text-[13px] text-muted hover:text-ink hover:bg-panel2 transition-colors"
          >
            <Settings size={14} /> Settings
          </button>
          <button
            onClick={() => void logout()}
            className="flex items-center gap-2 w-full px-2.5 h-8 rounded-lg text-[13px] text-danger hover:bg-danger-soft transition-colors"
          >
            <LogOut size={14} /> Sign out
          </button>
        </div>
      )}
      <button
        onClick={() => setOpen(o => !o)}
        title={collapsed ? user.name : undefined}
        className={`flex items-center w-full h-11 rounded-lg hover:bg-panel2 transition-colors ${collapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'}`}
      >
        <Avatar name={user.name} color={user.avatar_color} size={26} />
        {!collapsed && <span className="text-[13px] font-medium truncate">{user.name}</span>}
      </button>
    </div>
  );
}

const navCls =
  (collapsed: boolean) =>
  ({ isActive }: { isActive: boolean }) =>
    `flex items-center h-8.5 rounded-lg text-[13px] font-medium transition-colors ${collapsed ? 'justify-center px-0' : 'gap-2.5 px-2.5'} ${
      isActive ? 'bg-accent-soft text-accent' : 'text-muted hover:text-ink hover:bg-panel2'
    }`;

export function AppShell() {
  const { data } = useDashboardData();
  const navigate = useNavigate();
  const [newOpen, setNewOpen] = useState(false);
  const isDesktop = useIsDesktop();
  const [mobileOpen, setMobileOpen] = useState(false);
  const [collapsedPref, setCollapsed] = useState(() => {
    try {
      return localStorage.getItem('friday.sidebarCollapsed') === '1';
    } catch {
      return false;
    }
  });
  // A collapsed rail peeks open while the mouse is over it and shuts again when
  // the mouse leaves, so the labels are a glance away without giving up the
  // room. The peek overlays the page rather than pushing it, and the short
  // delay keeps a cursor that merely crosses the rail from flashing it open.
  const [peek, setPeek] = useState(false);
  const peekTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelPeek = () => {
    if (peekTimer.current) clearTimeout(peekTimer.current);
    peekTimer.current = null;
  };
  useEffect(
    () => () => {
      if (peekTimer.current) clearTimeout(peekTimer.current);
    },
    [],
  );
  const onRailEnter = () => {
    if (!isDesktop || !collapsedPref) return;
    cancelPeek();
    peekTimer.current = setTimeout(() => setPeek(true), 120);
  };
  const onRailLeave = () => {
    cancelPeek();
    setPeek(false);
  };
  // The drawer is always fully expanded on mobile; collapse is a desktop idea.
  const peeking = isDesktop && collapsedPref && peek;
  const collapsed = isDesktop && collapsedPref && !peek;

  useEffect(() => {
    try {
      localStorage.setItem('friday.sidebarCollapsed', collapsedPref ? '1' : '0');
    } catch {
      /* private mode */
    }
  }, [collapsedPref]);

  // Pinning either way settles the sidebar where the button says: a collapse
  // must not hang open just because the mouse is still over it.
  const togglePinned = () => {
    cancelPeek();
    setPeek(false);
    setCollapsed(c => !c);
  };

  const closeDrawer = () => setMobileOpen(false);

  const waitingCount = data?.waiting.length ?? 0;

  return (
    <div className="h-full flex">
      {mobileOpen && !isDesktop && <div className="fixed inset-0 z-30 bg-black/55 lg:hidden" onClick={closeDrawer} />}
      {/* The rail's slot in the row keeps the pinned width while the aside
          itself peeks open over the page. */}
      <div
        className={`shrink-0 relative max-lg:w-0 transition-[width] duration-150 ${collapsedPref ? 'lg:w-16' : 'lg:w-[228px]'}`}
      >
        <aside
          onMouseEnter={onRailEnter}
          onMouseLeave={onRailLeave}
          className={`border-r border-bord bg-panel flex flex-col transition-[width,transform] duration-150 safe-top
        max-lg:fixed max-lg:inset-y-0 max-lg:left-0 max-lg:z-40 max-lg:w-[264px] max-lg:shadow-[var(--shadow)]
        ${mobileOpen ? 'max-lg:translate-x-0' : 'max-lg:-translate-x-full'}
        lg:absolute lg:inset-y-0 lg:left-0 ${collapsed ? 'lg:w-16' : 'lg:w-[228px]'}
        ${peeking ? 'lg:z-40 lg:shadow-[var(--shadow)]' : ''}`}
        >
          <div className={`flex items-center h-14 shrink-0 ${collapsed ? 'justify-center px-2' : 'gap-2.5 px-4'}`}>
            {!collapsed && (
              <>
                <Logo size={24} wordSize={16} className="truncate flex-1" />
              </>
            )}
            <button
              onClick={() => (isDesktop ? togglePinned() : closeDrawer())}
              title={
                !isDesktop
                  ? 'Close menu'
                  : peeking
                    ? 'Keep sidebar open'
                    : collapsed
                      ? 'Expand sidebar'
                      : 'Collapse sidebar'
              }
              className="w-7 h-7 shrink-0 rounded-lg text-muted hover:text-ink hover:bg-panel2 transition-colors inline-flex items-center justify-center"
            >
              <Menu size={16} />
            </button>
          </div>
          <nav className="px-2.5 space-y-0.5">
            <NavLink
              to="/"
              end
              onClick={closeDrawer}
              className={navCls(collapsed)}
              title={collapsed ? 'Dashboard' : undefined}
            >
              <span className="relative inline-flex">
                <LayoutDashboard size={15} />
                {collapsed && waitingCount > 0 && (
                  <span className="absolute -top-1 -right-1.5 w-1.5 h-1.5 rounded-full bg-warn" />
                )}
              </span>
              {!collapsed && (
                <>
                  Dashboard
                  {waitingCount > 0 && (
                    <span className="ml-auto min-w-[18px] h-[18px] px-1 rounded-full bg-warn-soft text-warn text-[10.5px] font-bold inline-flex items-center justify-center">
                      {waitingCount}
                    </span>
                  )}
                </>
              )}
            </NavLink>
            {/* The corner orb's conversation at full size - the same session,
              not a second one. It sits straight under Dashboard because it is
              the other thing a person opens Friday to do. */}
            <NavLink
              to="/assistant"
              onClick={closeDrawer}
              className={navCls(collapsed)}
              title={collapsed ? 'Friday' : undefined}
            >
              <Sparkles size={15} /> {!collapsed && 'Friday'}
            </NavLink>
            <NavLink
              to="/marketplace"
              onClick={closeDrawer}
              className={navCls(collapsed)}
              title={collapsed ? 'Marketplace' : undefined}
            >
              <Store size={15} /> {!collapsed && 'Marketplace'}
            </NavLink>
            {/* Everyone has a settings page now: a member lands on Personal, which
              is where theme, notifications and their password live. */}
            <NavLink
              to="/settings"
              onClick={closeDrawer}
              className={navCls(collapsed)}
              title={collapsed ? 'Settings' : undefined}
            >
              <Settings size={15} /> {!collapsed && 'Settings'}
            </NavLink>
          </nav>
          <div className={`mt-5 flex items-center ${collapsed ? 'justify-center px-2' : 'justify-between px-4'}`}>
            {!collapsed && (
              <span className="text-[11px] font-semibold text-faint uppercase tracking-wider">Projects</span>
            )}
            <button
              onClick={() => setNewOpen(true)}
              className="text-muted hover:text-ink transition-colors"
              title="New project"
            >
              <Plus size={14} />
            </button>
          </div>
          <div data-assistant-scroll="Projects" className="mt-1.5 px-2.5 space-y-0.5 overflow-y-auto flex-1">
            {data?.projects.map(p => {
              const running = p.counts.running ?? 0;
              const waiting = p.counts.waiting ?? 0;
              const drafting = p.drafting ?? 0;
              return (
                <div key={p.id}>
                  <NavLink
                    to={`/projects/${p.id}/board`}
                    onClick={closeDrawer}
                    className={navCls(collapsed)}
                    title={collapsed ? p.name : undefined}
                  >
                    <span className="relative inline-flex">
                      <FolderGit2 size={15} />
                      {/* One dot fits on the collapsed rail, so a question waiting on a
                      human outranks a run that is merely busy, which in turn
                      outranks a ticket the AI is still drafting. */}
                      {collapsed && waiting > 0 && (
                        <span className="absolute -top-1 -right-1.5 w-1.5 h-1.5 rounded-full bg-warn pulse-dot" />
                      )}
                      {collapsed && waiting === 0 && running > 0 && (
                        <span className="absolute -top-1 -right-1.5 w-1.5 h-1.5 rounded-full bg-ember pulse-dot" />
                      )}
                      {collapsed && waiting === 0 && running === 0 && drafting > 0 && (
                        <span className="absolute -top-1 -right-1.5 w-1.5 h-1.5 rounded-full bg-accent pulse-dot" />
                      )}
                    </span>
                    {!collapsed && <span className="truncate">{p.name}</span>}
                    {!collapsed && (running > 0 || waiting > 0 || drafting > 0) && (
                      <span className="ml-auto flex items-center gap-1.5 shrink-0">
                        {running > 0 && (
                          <Badge color="var(--ember)" soft className="pulse-dot" title={`${running} running`}>
                            {running}
                          </Badge>
                        )}
                        {waiting > 0 && (
                          <span className="w-1.5 h-1.5 rounded-full bg-warn pulse-dot" title="waiting for you" />
                        )}
                        {drafting > 0 && (
                          <span className="w-1.5 h-1.5 rounded-full bg-accent pulse-dot" title="drafting a ticket" />
                        )}
                      </span>
                    )}
                  </NavLink>
                </div>
              );
            })}
            {data && data.projects.length === 0 && !collapsed && (
              <div className="px-2.5 py-2 text-[12px] text-faint">No projects yet</div>
            )}
          </div>
          <div className="p-2.5 border-t border-bord">
            <UserMenu collapsed={collapsed} onNavigate={closeDrawer} />
          </div>
        </aside>
      </div>

      <main className="flex-1 min-w-0 overflow-hidden flex flex-col">
        <div className="lg:hidden shrink-0 flex items-center gap-2.5 px-3 h-12 border-b border-bord bg-panel safe-top">
          <button
            onClick={() => setMobileOpen(true)}
            className="w-8 h-8 rounded-lg text-muted hover:text-ink inline-flex items-center justify-center"
            aria-label="Open menu"
          >
            <Menu size={18} />
          </button>
          <span className="w-6 h-6 rounded-md bg-accent text-accent-fg font-extrabold text-[13px] inline-flex items-center justify-center">
            F
          </span>
          <Logo size={20} wordSize={15} />
          {waitingCount > 0 && (
            <span className="ml-1 min-w-[18px] h-[18px] px-1 rounded-full bg-warn-soft text-warn text-[10.5px] font-bold inline-flex items-center justify-center">
              {waitingCount}
            </span>
          )}
        </div>
        <UpdateBanner />
        <DesktopUpdate />
        <Outlet />
        <RepoStatusFooter />
      </main>

      <NewProjectModal
        open={newOpen}
        onClose={() => setNewOpen(false)}
        onCreated={id => navigate(`/projects/${id}/board`)}
      />
    </div>
  );
}

// ---------- new project ----------

// Creating a project is really three decisions: what to call it, which folder it
// lives in, and which repos in that folder it works on. The folder is chosen from
// a real dialog rather than typed, and once it is chosen Friday looks inside it and
// offers what it found - so the common case, a folder that already holds a handful
// of checkouts, is a glance and a click rather than an add-a-repo chore repeated
// once per repo.
interface NewProjectBody {
  name: string;
  root_path?: string;
  repos?: { path: string; is_default: boolean }[];
  repo?: { path: string } | { cloneUrl: string };
}

export function NewProjectModal({
  open,
  onClose,
  onCreated,
}: {
  open: boolean;
  onClose: () => void;
  onCreated: (id: number) => void;
}) {
  const toast = useToast();
  const [name, setName] = useState('');
  const [rootPath, setRootPath] = useState('');
  const [scan, setScan] = useState<FoundRepos | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanError, setScanError] = useState('');
  const [chosen, setChosen] = useState<Set<string>>(new Set());
  const [defaultRepo, setDefaultRepo] = useState('');
  const [repoMode, setRepoMode] = useState<'none' | 'path' | 'url'>('none');
  const [repoVal, setRepoVal] = useState('');
  const [creating, setCreating] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName('');
    setRootPath('');
    setScan(null);
    setScanError('');
    setChosen(new Set());
    setDefaultRepo('');
    setRepoMode('none');
    setRepoVal('');
  }, [open]);

  // Look inside whatever folder is in the field. A typed path is debounced so the
  // scan does not fire on every keystroke; a path picked from the dialog arrives
  // complete and is scanned as soon as the debounce clears.
  //
  // Closing must not touch this state: the dialog keeps rendering for its closing
  // animation, and clearing `scan` here right as `open` goes false flashed the found
  // repos back to the empty "add a repo" state for that last frame. The reset-on-open
  // effect above already gives the next open a clean slate, so this effect only acts
  // while the dialog is actually open.
  useEffect(() => {
    if (!open) return;
    const folder = rootPath.trim();
    if (!folder) {
      setScan(null);
      setScanError('');
      return;
    }
    let alive = true;
    setScanning(true);
    const timer = setTimeout(() => {
      api
        .get<FoundRepos>(`/api/fs/repos?path=${encodeURIComponent(folder)}`)
        .then(found => {
          if (!alive) return;
          setScan(found);
          setScanError('');
          // Everything found is ticked: a folder's repos are what the project is
          // for, and unticking the odd one out is less work than ticking six.
          setChosen(new Set(found.repos.map(r => r.path)));
          setDefaultRepo(found.repos[0]?.path ?? '');
        })
        .catch((err: unknown) => {
          if (alive) {
            setScan(null);
            setScanError(err instanceof Error ? err.message : String(err));
          }
        })
        .finally(() => {
          if (alive) setScanning(false);
        });
    }, 450);
    return () => {
      alive = false;
      clearTimeout(timer);
      setScanning(false);
    };
  }, [open, rootPath]);

  const toggle = (repo: FoundRepo) => {
    setChosen(prev => {
      const next = new Set(prev);
      if (next.has(repo.path)) next.delete(repo.path);
      else next.add(repo.path);
      // Unticking the default hands the badge to whatever is still ticked, so the
      // project never gets created pointing at a repo that was left out.
      if (!next.has(defaultRepo)) setDefaultRepo([...next][0] ?? '');
      else if (!defaultRepo && next.size) setDefaultRepo([...next][0]);
      return next;
    });
  };

  const found = scan?.repos ?? [];
  const create = async () => {
    setCreating(true);
    try {
      const body: NewProjectBody = { name };
      if (rootPath.trim()) body.root_path = rootPath.trim();
      if (found.length) {
        body.repos = found
          .filter(r => chosen.has(r.path))
          .map(r => ({ path: r.path, is_default: r.path === defaultRepo }));
      } else if (repoMode !== 'none' && repoVal.trim()) {
        body.repo = repoMode === 'path' ? { path: repoVal.trim() } : { cloneUrl: repoVal.trim() };
      }
      const p = await api.post<{ id: number; skipped?: string[] }>('/api/projects', body);
      // A repo that could not be registered must not vanish silently: the project
      // is real either way, and the reason is what makes the gap fixable.
      if (p.skipped?.length)
        toast(`Added, but ${p.skipped.length} repo(s) were skipped: ${p.skipped.join('; ')}`, 'error');
      onClose();
      onCreated(p.id);
    } catch (err) {
      toastError(err);
    } finally {
      setCreating(false);
    }
  };

  return (
    <Modal open={open} onClose={onClose} title="New project" width={560}>
      <div className="space-y-3.5">
        <Field label="Name">
          <Input autoFocus value={name} onChange={e => setName(e.target.value)} placeholder="My Product" />
        </Field>

        <Field
          label="Project folder"
          hint="Where this project's repos live and its memory is kept. Leave blank for Friday's default folder. It cannot be changed later."
        >
          <div className="flex gap-2">
            <Input
              value={rootPath}
              onChange={e => setRootPath(e.target.value)}
              placeholder={`C:\\code\\${name.trim() || 'my-product'}`}
              className="font-mono text-[12px]"
            />
            <BrowseButton value={rootPath} title="Choose this project's folder" onPick={setRootPath} />
          </div>
        </Field>

        <Field
          label="Repositories"
          hint={
            found.length
              ? 'Found in that folder. Untick anything this project should not work on, and pick the one new tasks start on.'
              : 'Repositories inside the project folder are found automatically once you choose one.'
          }
        >
          {scanning && (
            <div className="flex items-center gap-2 text-[12.5px] text-muted py-1.5">
              <Spinner /> Looking for repositories...
            </div>
          )}
          {!scanning && scanError && <div className="text-[12.5px] text-danger py-1">{scanError}</div>}

          {!scanning && found.length > 0 && (
            <>
              <div className="flex items-center gap-2 mb-2">
                <span className="text-[12px] text-muted flex-1">
                  {found.length === 1 ? '1 repository found' : `${found.length} repositories found`}
                  {chosen.size !== found.length && ` · ${chosen.size} selected`}
                  {scan?.truncated && ' (first 100)'}
                </span>
                <button
                  onClick={() => {
                    const all = chosen.size === found.length;
                    setChosen(new Set(all ? [] : found.map(r => r.path)));
                    setDefaultRepo(all ? '' : found[0].path);
                  }}
                  className="text-[12px] text-accent hover:underline"
                >
                  {chosen.size === found.length ? 'Clear all' : 'Select all'}
                </button>
              </div>
              <div className="max-h-[34vh] overflow-y-auto border border-bord rounded-lg divide-y divide-bord/60">
                {found.map(repo => {
                  const on = chosen.has(repo.path);
                  return (
                    <div key={repo.path} className={`flex items-center gap-2.5 px-3 py-2 ${on ? '' : 'opacity-55'}`}>
                      <input
                        type="checkbox"
                        checked={on}
                        onChange={() => toggle(repo)}
                        aria-label={`Include ${repo.name}`}
                        className="size-3.5 accent-(--accent) shrink-0"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] font-medium text-ink truncate">{repo.name}</div>
                        <div className="text-[11.5px] text-faint truncate font-mono">{repo.remote ?? repo.path}</div>
                      </div>
                      <Badge>{repo.default_branch}</Badge>
                      {/* One repo per project is the one new tasks land on unless
                          the ticket says otherwise; without it every new task
                          starts with an empty repo field. */}
                      <label
                        className={`inline-flex items-center gap-1.5 text-[11.5px] shrink-0 ${on ? 'text-muted cursor-pointer' : 'text-faint'}`}
                      >
                        <input
                          type="radio"
                          name="default-repo"
                          disabled={!on}
                          checked={defaultRepo === repo.path}
                          onChange={() => setDefaultRepo(repo.path)}
                          className="size-3 accent-(--accent)"
                        />
                        default
                      </label>
                    </div>
                  );
                })}
              </div>
            </>
          )}

          {!scanning && !scanError && found.length === 0 && (
            <>
              <div className="flex gap-1.5 mb-2">
                {(['none', 'path', 'url'] as const).map(m => (
                  <Button
                    key={m}
                    size="sm"
                    variant={repoMode === m ? 'primary' : 'default'}
                    onClick={() => setRepoMode(m)}
                  >
                    {m === 'none' ? 'Add later' : m === 'path' ? 'Local path' : 'Clone URL'}
                  </Button>
                ))}
              </div>
              {repoMode === 'path' && (
                <div className="flex gap-2">
                  <Input
                    value={repoVal}
                    onChange={e => setRepoVal(e.target.value)}
                    placeholder="C:\path\to\existing\repo"
                    className="font-mono text-[12px]"
                  />
                  <BrowseButton value={repoVal} title="Choose a repository folder" onPick={setRepoVal} />
                </div>
              )}
              {repoMode === 'url' && (
                <Input
                  value={repoVal}
                  onChange={e => setRepoVal(e.target.value)}
                  placeholder="https://github.com/you/repo.git"
                />
              )}
              {rootPath.trim() && scan && (
                <div className="text-[12px] text-faint mt-2">No git repositories inside that folder yet.</div>
              )}
            </>
          )}
        </Field>

        <div className="flex justify-end gap-2 pt-1">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => void create()} disabled={!name.trim() || creating}>
            {creating ? 'Creating...' : 'Create project'}
          </Button>
        </div>
      </div>
    </Modal>
  );
}
