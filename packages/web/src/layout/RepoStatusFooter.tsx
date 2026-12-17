import { useParams } from 'react-router-dom';
import { ProjectRepoStatus } from './ProjectRepoStatus';
import { useRepoHeads } from '../hooks';

// The branch/sync strip used to sit under each project name in the sidebar
// drawer; it now lives here, pinned to the bottom of the window so it stays
// put whether the sidebar is collapsed, expanded, or a mobile drawer.
// It only has a project to show once the URL is under /projects/:projectId,
// so it renders nothing on Dashboard, Marketplace and Settings.
export function RepoStatusFooter() {
  const { projectId } = useParams();
  const id = projectId ? Number(projectId) : undefined;
  const enabled = id != null && Number.isFinite(id);
  // Reads the same cached query ProjectRepoStatus itself reads, so a project
  // with no repositories yet does not draw an empty bar along the bottom.
  const { data } = useRepoHeads(enabled ? id : undefined, enabled);
  if (!enabled || !data?.repos.length) return null;

  return (
    <footer className="shrink-0 border-t border-bord bg-panel safe-bottom">
      <div className="max-w-70">
        <ProjectRepoStatus projectId={id} />
      </div>
    </footer>
  );
}
