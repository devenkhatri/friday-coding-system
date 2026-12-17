import { useState } from 'react';
import { Link, useOutletContext, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Brain, FolderGit2, FolderSymlink, Github, Plus, RefreshCw, Star, Trash2 } from 'lucide-react';
import { api, type GithubPanel, type ProjectDetail, type Repo } from '../../api';
import { BrowseButton } from '../../components/FolderPicker';
import { Avatar, Badge, Button, Input, Select, Spinner, timeAgo, toastError, useToast } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';
import { useUser } from '../../App';
import { useCodeMap, useRepoContext } from '../../hooks';
import { useProjectAct } from './useProjectAct';
import { AccountPicker } from './AccountPicker';
import { BaseBranchPicker } from './BaseBranchPicker';
import { RepoPicker } from './RepoPicker';
import { ReferenceModal } from './ReferenceModal';
import { RoleAndConsumes } from './RoleAndConsumes';
import { ManifestStatus } from './ManifestStatus';
import { CodeMapStatus } from './CodeMapStatus';
import { VideoWorkspaceRow } from './VideoWorkspaceRow';

// The GitHub card and repo list are per-user: two different members of the same
// project can see two different connections and two different sets of reachable
// repos.
export default function RepositoriesTab() {
  const { projectId } = useParams();
  const project = useOutletContext<ProjectDetail>();
  const user = useUser();
  const qc = useQueryClient();
  const toast = useToast();
  const act = useProjectAct();
  const isAdmin = project.project.role === 'admin';
  const isInstanceAdmin = user.role === 'owner' || user.role === 'admin';

  const [repoMode, setRepoMode] = useState<'path' | 'url'>('path');
  const [repoVal, setRepoVal] = useState('');
  const [pickerOpen, setPickerOpen] = useState(false);
  const [refRepo, setRefRepo] = useState<Repo | null>(null);
  const [syncing, setSyncing] = useState(0);
  // The video workspace is Friday's own: a read-only row of its own, never one of the
  // product's repositories (no role, consumes, sibling or default-repo choice).
  const productRepos = project.repos.filter(r => r.role !== 'video');
  const videoRepos = project.repos.filter(r => r.role === 'video');

  // Per-user GitHub state for this project: whose account is connected, and what
  // that account can reach. Another member sees their own answer here, not this one's.
  const { data: gh } = useQuery<GithubPanel>({
    queryKey: ['github', projectId],
    queryFn: () => api.get(`/api/projects/${projectId}/github`),
    enabled: !!projectId,
  });
  const repoState = (id: number) => gh?.repos.find(r => r.id === id);

  // What memory holds of each repository: read when, changed since, or failed.
  // One repository can be re-read on its own from its row; the whole project
  // from the Memory page.
  const { data: ctx } = useRepoContext(project.project.id, project.repos.length > 0);
  const memoryState = (id: number) => ctx?.repos.find(r => r.repo_id === id);

  // docs/code-map-plan.md: the docs/map/ folder each non-reference repository
  // keeps about itself. A reference repo is never written to, so it gets no
  // map row at all.
  const { data: codeMap } = useCodeMap(
    project.project.id,
    productRepos.some(r => !r.is_reference),
  );
  const codeMapState = (id: number) => codeMap?.repos.find(r => r.repo_id === id);

  const reread = async (repo: Repo) => {
    try {
      await api.post(`/api/projects/${projectId}/context/sync`, { repo_id: repo.id });
      toast(`Reading ${repo.name} into memory`);
      void qc.invalidateQueries({ queryKey: ['context', project.project.id] });
    } catch (err) {
      toastError(err);
    }
  };

  const sync = async (repo: Repo) => {
    setSyncing(repo.id);
    try {
      const res = await api.post<{ action: string }>(`/api/projects/${projectId}/repos/${repo.id}/sync`);
      await qc.invalidateQueries();
      toast(res.action === 'cloned' ? `${repo.name} cloned into the project folder` : `${repo.name} updated`);
    } catch (err) {
      toastError(err);
    } finally {
      setSyncing(0);
    }
  };

  return (
    <>
      <Section
        id="repositories"
        icon={<FolderGit2 size={15} className="text-accent" />}
        title="Repositories"
        sub="The repositories Friday can work in. A task with a whole-project workflow decides for itself which ones it touches; the starred one is where a task runs when its workflow needs a single repository and nobody picked one."
      >
        <div className="space-y-2 mb-4">
          {productRepos.map(r => {
            const st = repoState(r.id);
            const mem = memoryState(r.id);
            const noAccess = st?.access === false;
            const isDefault = project.project.default_repo_id === r.id;
            return (
              <div key={r.id} className="bg-panel2 border border-bord rounded-lg px-3.5 py-2 space-y-1.5">
                {/* The second and third lines of a row are the product-tasks
                    additions (docs/product-tasks-plan.md, Phase 1): what part of
                    the product the repository is and what it consumes, and
                    whether its interface manifest has been written. */}
                <div className="flex items-center gap-3 flex-wrap">
                  {/* The default is a one-click property of the row rather than a
                    separate dropdown: it is a choice between the repos already
                    listed here, so it belongs on them. */}
                  <button
                    onClick={() => {
                      if (isAdmin)
                        void act(
                          () => api.patch(`/api/projects/${projectId}`, { default_repo_id: isDefault ? null : r.id }),
                          isDefault ? 'New tasks no longer default to a repo' : `New tasks default to ${r.name}`,
                        );
                    }}
                    disabled={!isAdmin}
                    title={
                      isDefault
                        ? 'New tasks start on this repo - click to clear'
                        : 'Make this the repo new tasks start on'
                    }
                    aria-pressed={isDefault}
                    className={`shrink-0 transition-colors disabled:cursor-default ${isDefault ? 'text-warn' : 'text-faint enabled:hover:text-warn disabled:opacity-40'}`}
                  >
                    <Star size={14} fill={isDefault ? 'currentColor' : 'none'} />
                  </button>
                  <span className={`text-[13px] font-medium ${noAccess ? 'text-faint' : ''}`}>
                    {r.full_name ?? r.name}
                  </span>
                  <span className="text-[12px] text-faint truncate flex-1 min-w-24">{r.path}</span>
                  {isAdmin ? <BaseBranchPicker projectId={projectId!} repo={r} /> : <Badge>{r.default_branch}</Badge>}
                  {!!r.is_reference && (
                    <Badge color="var(--accent)" soft>
                      reference
                    </Badge>
                  )}
                  {r.source === 'github' && st && !st.cloned && <Badge>not cloned</Badge>}
                  {noAccess && (
                    <Badge color="var(--red)" soft>
                      no access
                    </Badge>
                  )}
                  {st?.mismatch && (
                    <Badge color="var(--yellow)" soft>
                      origin mismatch
                    </Badge>
                  )}
                  {r.source !== 'github' &&
                    (r.has_remote ? (
                      <Badge color="var(--green)" soft>
                        remote
                      </Badge>
                    ) : (
                      <Badge>local only</Badge>
                    ))}
                  {mem?.error ? (
                    <span title={mem.error}>
                      <Badge color="var(--red)" soft>
                        memory read failed
                      </Badge>
                    </span>
                  ) : mem && !mem.synced_at ? (
                    <Badge>not in memory yet</Badge>
                  ) : mem?.stale ? (
                    <Badge color="var(--yellow)" soft>
                      changed since memory was read
                    </Badge>
                  ) : null}
                  {isAdmin && (
                    <button
                      onClick={() => void reread(r)}
                      disabled={!!ctx?.running}
                      title={
                        ctx?.running
                          ? 'The repositories are being read into memory'
                          : "Read this repository's CLAUDE.md, rules, skills, commands, agents and hooks into memory"
                      }
                      aria-label={`Refresh memory of ${r.name}`}
                      className="text-faint hover:text-accent transition-colors disabled:opacity-40 disabled:hover:text-faint"
                    >
                      <Brain size={14} className={ctx?.running ? 'animate-pulse' : ''} />
                    </button>
                  )}
                  {!r.is_reference && (
                    <CodeMapStatus
                      projectId={projectId!}
                      repo={r}
                      row={codeMapState(r.id)}
                      running={!!codeMap?.running}
                      isAdmin={isAdmin}
                    />
                  )}
                  {/* Any repo with a remote can be pulled, whether it came from
                      GitHub or was added by path - the same rule the sidebar's
                      status row follows. */}
                  {!!r.has_remote && (
                    <button
                      onClick={() => void sync(r)}
                      disabled={syncing === r.id || noAccess}
                      aria-label={`Sync ${r.name}`}
                      title={
                        noAccess
                          ? `${gh?.connection?.login ?? 'your GitHub account'} has no access to this repo`
                          : r.source !== 'github' || st?.cloned
                            ? 'Pull the latest'
                            : 'Clone into the project folder'
                      }
                      className="text-faint hover:text-accent transition-colors disabled:opacity-40 disabled:hover:text-faint"
                    >
                      <RefreshCw size={14} className={syncing === r.id ? 'animate-spin' : ''} />
                    </button>
                  )}
                  {r.source === 'github' && isAdmin && (
                    <button
                      onClick={() => setRefRepo(r)}
                      title="Point at an existing clone elsewhere"
                      className="text-faint hover:text-accent transition-colors"
                    >
                      <FolderSymlink size={14} />
                    </button>
                  )}
                  {isAdmin && (
                    <button
                      onClick={() =>
                        void act(() => api.del(`/api/projects/${projectId}/repos/${r.id}`), 'Repo unregistered')
                      }
                      title="Unregister from Friday; the folder on disk is kept"
                      aria-label={`Unregister ${r.name}`}
                      className="text-faint hover:text-danger transition-colors"
                    >
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
                <RoleAndConsumes
                  projectId={projectId!}
                  repo={r}
                  siblings={productRepos.filter(o => o.id !== r.id)}
                  isAdmin={isAdmin}
                />
                <ManifestStatus role={r.role} manifestAt={mem?.manifest_at} />
              </div>
            );
          })}
          {videoRepos.map(r => (
            <VideoWorkspaceRow key={r.id} repo={r} />
          ))}
          {project.repos.length === 0 && <div className="text-[13px] text-faint">No repositories yet.</div>}
        </div>
        {isAdmin && (
          <div className="flex gap-2 max-sm:flex-wrap">
            <Select
              className="max-sm:w-full"
              value={repoMode}
              onChange={e => setRepoMode(e.target.value as 'path' | 'url')}
            >
              <option value="path">Local path</option>
              <option value="url">Clone URL</option>
            </Select>
            <Input
              value={repoVal}
              onChange={e => setRepoVal(e.target.value)}
              className={`max-sm:basis-full ${repoMode === 'path' ? 'font-mono text-[12px]' : ''}`}
              placeholder={repoMode === 'path' ? 'C:\\path\\to\\repo' : 'https://github.com/you/repo.git'}
            />
            {repoMode === 'path' && (
              <BrowseButton value={repoVal} title="Choose a repository folder" onPick={setRepoVal} />
            )}
            <Button
              onClick={() =>
                void act(async () => {
                  await api.post(
                    `/api/projects/${projectId}/repos`,
                    repoMode === 'path' ? { path: repoVal } : { cloneUrl: repoVal },
                  );
                  setRepoVal('');
                }, 'Repository added')
              }
              disabled={!repoVal.trim()}
            >
              <Plus size={13} /> Add
            </Button>
          </div>
        )}
      </Section>

      <Section
        icon={<Github size={15} className="text-accent" />}
        title="Pushes as"
        sub="The GitHub account this project's branches, pushes and pull requests come from - including the runs the scheduler starts while nobody is watching. Each project picks its own, so two projects on this machine can be two different accounts."
      >
        {!gh ? <Spinner /> : <AccountPicker projectId={projectId!} panel={gh} disabled={!isAdmin} />}
      </Section>

      <Section
        icon={<Github size={15} className="text-accent" />}
        title="Your GitHub connection"
        sub="What you can see and clone. Every member connects their own account, and Friday only ever clones and pulls with your token, so you reach exactly the repos your account can."
      >
        {!gh ? (
          <Spinner />
        ) : !gh.configured ? (
          <div className="space-y-3">
            <div className="text-[13px] text-muted">
              No GitHub OAuth App is registered on this instance, so browsing repos uses the account above instead.{' '}
              {isInstanceAdmin ? (
                <>
                  Add one in{' '}
                  <Link to="/settings" className="text-accent hover:underline">
                    Settings
                  </Link>{' '}
                  to give every member their own connection.
                </>
              ) : (
                'An instance admin can add one in Settings to give every member their own connection.'
              )}
            </div>
            {isAdmin && gh.account.effective && (
              <Button size="sm" variant="primary" onClick={() => setPickerOpen(true)}>
                <Plus size={13} /> Include repos from {gh.account.effective}
              </Button>
            )}
          </div>
        ) : gh.connection ? (
          <div className="flex items-center gap-3 flex-wrap">
            {gh.connection.avatar_url ? (
              <img src={gh.connection.avatar_url} alt="" width={26} height={26} className="rounded-full" />
            ) : (
              <Avatar name={gh.connection.login} color="var(--accent)" size={26} />
            )}
            <span className="text-[13px] font-medium text-ink-strong">{gh.connection.login}</span>
            <span className="text-[12px] text-faint flex-1">connected {timeAgo(gh.connection.connected_at)}</span>
            {isAdmin && (
              <Button size="sm" variant="primary" onClick={() => setPickerOpen(true)}>
                <Plus size={13} /> Include repos
              </Button>
            )}
            <Button
              size="sm"
              onClick={() =>
                void act(() => api.del(`/api/projects/${projectId}/github`), 'GitHub account disconnected')
              }
            >
              Disconnect
            </Button>
          </div>
        ) : (
          <div className="flex items-center gap-3 flex-wrap">
            <Button
              variant="primary"
              onClick={() => {
                location.href = `/api/github/connect?project_id=${projectId}`;
              }}
            >
              <Github size={14} /> Connect GitHub account
            </Button>
            <span className="text-[12.5px] text-muted">
              One click, sign in, done. Nothing is cloned for you until you do.
            </span>
          </div>
        )}
      </Section>

      <RepoPicker projectId={projectId!} open={pickerOpen} onClose={() => setPickerOpen(false)} />
      <ReferenceModal
        key={refRepo?.id ?? 'none'}
        projectId={projectId!}
        repo={refRepo}
        onClose={() => setRefRepo(null)}
      />
    </>
  );
}
