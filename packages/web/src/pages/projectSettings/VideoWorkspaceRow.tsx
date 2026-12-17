import { Clapperboard } from 'lucide-react';
import type { Repo } from '../../api';
import { Badge } from '../../ui';

// The project's video repository (role 'video', docs/video-plan.md): Friday
// scaffolds and owns it, so the row is read-only. It shows the path and nothing
// to change - no default star, role, consumes, map, sync or unregister.
export function VideoWorkspaceRow({ repo }: { repo: Repo }) {
  return (
    <div
      className="bg-panel2 border border-bord rounded-lg px-3.5 py-2 flex items-center gap-3 flex-wrap"
      data-testid="video-workspace-row"
    >
      <Clapperboard size={14} className="text-faint shrink-0" />
      <span className="text-[13px] font-medium">Video workspace</span>
      <span className="text-[12px] text-faint truncate flex-1 min-w-24">{repo.path}</span>
      <Badge>managed by Friday</Badge>
    </div>
  );
}
