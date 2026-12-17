import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Plug } from 'lucide-react';
import { api, type McpServerStatus } from '../api';

// The MCP servers this project's agents may use, as a small chip beside a
// composer: a reader writing "go through AI-123" wants to know Linear is
// reachable before pressing the button. Quiet when nothing is enabled.
export function ConnectedTools({ projectId }: { projectId: number }) {
  const { data } = useQuery<{ servers: McpServerStatus[] }>({
    queryKey: ['mcp', projectId],
    queryFn: () => api.get(`/api/projects/${projectId}/mcp`),
    staleTime: 60_000,
  });
  const on = (data?.servers ?? []).filter(s => s.enabled);
  if (!on.length) return null;
  const off = on.filter(s => s.status === 'needs_auth' || s.status === 'failed');
  return (
    <Link
      to={`/projects/${projectId}/settings`}
      title={
        off.length
          ? `${off.map(s => s.name).join(', ')} not signed in; see Project settings, Connected tools`
          : 'Agents may use these; change it under Project settings, Connected tools'
      }
      className={`inline-flex items-center gap-1.5 h-6 px-2 rounded-md border text-[11.5px] ${off.length ? 'border-warn/40 text-warn bg-warn/10' : 'border-bord text-muted hover:text-ink'}`}
      aria-label="Connected tools"
    >
      <Plug size={11} /> {on.map(s => s.name).join(', ')}
      {off.length ? ' · not signed in' : ''}
    </Link>
  );
}
