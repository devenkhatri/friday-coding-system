import { Outlet, NavLink, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  KanbanSquare,
  GitBranch,
  Brain,
  BookOpen,
  Settings2,
  MessageCircle,
  PenLine,
  Clapperboard,
} from 'lucide-react';
import { api, type PlanSession, type ProjectDetail } from '../api';
import { Spinner, Avatar } from '../ui';
import { ProjectSwitcher } from './ProjectSwitcher';
import { usePlanSessions, useRepoContext } from '../hooks';

export function useProject() {
  const { projectId } = useParams();
  return useQuery<ProjectDetail>({
    queryKey: ['project', projectId],
    queryFn: () => api.get(`/api/projects/${projectId}`),
    enabled: !!projectId,
  });
}

const tabCls = ({ isActive }: { isActive: boolean }) =>
  `flex items-center gap-1.5 px-2.5 h-8 rounded-lg text-[13px] font-medium transition-colors ${
    isActive ? 'bg-accent-soft text-accent' : 'text-muted hover:text-ink hover:bg-panel2'
  }`;

// The Memory tab's dot: a repository changed since it was last read into memory
// or was never read, or a refresh is running right now. The action itself,
// "Refresh repo memory", lives on the Memory page where its files land; the tab
// only carries the signal, the way the Whiteboard tab shows a running session.
function MemoryTabDot({ projectId, repoCount }: { projectId: number; repoCount: number }) {
  const { data } = useRepoContext(projectId, repoCount > 0);
  if (!data) return null;
  if (data.running) {
    return (
      <span
        className="w-1.5 h-1.5 rounded-full bg-ember pulse-dot"
        title="the repositories are being read into memory"
        data-testid="memory-dot"
      />
    );
  }
  const never = data.repos.filter(r => !r.synced_at).length;
  const changed = data.repos.filter(r => r.stale).length;
  if (!never && !changed) return null;
  const title = never
    ? `${never === repoCount ? 'the repositories have' : `${never} repositor${never === 1 ? 'y has' : 'ies have'}`} not been read into memory yet`
    : `${changed} repositor${changed === 1 ? 'y' : 'ies'} changed since memory was last refreshed`;
  return <span className="w-1.5 h-1.5 rounded-full bg-ember" title={title} data-testid="memory-dot" />;
}

export function ProjectShell() {
  const { data, isLoading, error } = useProject();
  const { data: sessions } = usePlanSessions(data?.project.id);

  if (isLoading)
    return (
      <div className="flex-1 flex items-center justify-center">
        <Spinner />
      </div>
    );
  if (error || !data) {
    return (
      <div className="flex-1 flex items-center justify-center text-muted text-[13px]">
        Project not found or not accessible.
      </div>
    );
  }

  // Whiteboard resumes whatever is running rather than opening a fresh one: the
  // most recently updated running session wins when more than one is going.
  const lastRunning = (sessions ?? [])
    .filter(s => s.status === 'running')
    .reduce<PlanSession | null>((latest, s) => (!latest || s.updated_at > latest.updated_at ? s : latest), null);

  return (
    <>
      <header className="h-14 max-lg:h-12 shrink-0 border-b border-bord flex items-center gap-4 max-lg:gap-2.5 px-5 max-lg:px-3 overflow-x-auto overflow-y-hidden">
        <ProjectSwitcher projectId={data.project.id} name={data.project.name} />
        <nav className="flex items-center gap-1 shrink-0">
          <NavLink to={lastRunning ? `plan?session=${lastRunning.id}` : 'plan'} className={tabCls}>
            <PenLine size={14} /> <span className="max-sm:hidden">Whiteboard</span>
            {lastRunning && (
              <span className="w-1.5 h-1.5 rounded-full bg-ember pulse-dot" title="a whiteboard session is running" />
            )}
          </NavLink>
          <NavLink to="board" className={tabCls}>
            <KanbanSquare size={14} /> Tasks
          </NavLink>
          <NavLink to="videos" className={tabCls}>
            <Clapperboard size={14} /> <span className="max-sm:hidden">Videos</span>
          </NavLink>
          <NavLink to="chat" className={tabCls}>
            <MessageCircle size={14} /> Chat
          </NavLink>
          <NavLink to="workflows" className={tabCls}>
            <GitBranch size={14} /> <span className="max-sm:hidden">Workflows</span>
          </NavLink>
          <NavLink to="docs" className={tabCls}>
            <BookOpen size={14} /> <span className="max-sm:hidden">Docs</span>
          </NavLink>
          <NavLink to="memory" className={tabCls}>
            <Brain size={14} /> <span className="max-sm:hidden">Memory</span>
            {data.project.role === 'admin' && (
              <MemoryTabDot projectId={data.project.id} repoCount={data.repos.length} />
            )}
          </NavLink>
          <NavLink to="settings" className={tabCls}>
            <Settings2 size={14} /> <span className="max-sm:hidden">Settings</span>
          </NavLink>
        </nav>
        <div className="ml-auto flex items-center gap-3 shrink-0">
          <div className="flex items-center -space-x-1.5 max-md:hidden">
            {data.members.slice(0, 5).map(m => (
              <Avatar key={m.id} name={m.name} color={m.avatar_color} size={24} />
            ))}
          </div>
        </div>
      </header>
      <div className="flex-1 min-h-0 flex flex-col">
        <Outlet context={data} />
      </div>
    </>
  );
}
