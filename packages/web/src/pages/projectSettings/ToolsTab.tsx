import { useOutletContext, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plug } from 'lucide-react';
import { api, type McpServerStatus, type ProjectDetail } from '../../api';
import { Badge, Spinner, toastError, useToast } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';

// The MCP servers this project's agents may use: found on this machine and
// in the repositories, off until turned on here, read-only unless allowed
// to change things. Read-only is enforced by tool name once a server's tools
// are known, so a server just turned on is asked what it has.
const MCP_STATUS: Record<McpServerStatus['status'], { label: string; color: string }> = {
  connected: { label: 'connected', color: 'var(--green)' },
  needs_auth: { label: 'needs sign-in', color: 'var(--yellow)' },
  failed: { label: 'not reachable', color: 'var(--red)' },
  unknown: { label: 'not checked', color: 'var(--muted)' },
};

export default function ToolsTab() {
  const { projectId } = useParams();
  const project = useOutletContext<ProjectDetail>();
  const isAdmin = project.project.role === 'admin';
  const qc = useQueryClient();
  const toast = useToast();
  const { data, isLoading, refetch } = useQuery<{ servers: McpServerStatus[] }>({
    queryKey: ['mcp', Number(projectId)],
    queryFn: () => api.get(`/api/projects/${projectId}/mcp`),
    refetchInterval: q => (q.state.data?.servers.some(s => s.discovering) ? 3000 : false),
  });
  const servers = data?.servers ?? [];
  const save = async (next: McpServerStatus[]) => {
    try {
      const r = await api.put<{ servers: McpServerStatus[] }>(`/api/projects/${projectId}/mcp`, {
        enabled: next.filter(s => s.enabled).map(s => s.name),
        write: next.filter(s => s.enabled && s.write).map(s => s.name),
      });
      qc.setQueryData(['mcp', Number(projectId)], r);
    } catch (err) {
      toastError(err);
    }
  };
  const toggle = (name: string, field: 'enabled' | 'write') =>
    save(
      servers.map(s =>
        s.name === name
          ? { ...s, [field]: !s[field], ...(field === 'enabled' && s.enabled ? { write: false } : {}) }
          : s,
      ),
    );
  const discover = async (name: string) => {
    try {
      const r = await api.post<{ tools: string[]; servers: McpServerStatus[] }>(
        `/api/projects/${projectId}/mcp/${encodeURIComponent(name)}/discover`,
        {},
      );
      qc.setQueryData(['mcp', Number(projectId)], { servers: r.servers });
      toast(`${name}: ${r.tools.length} tools found`);
    } catch (err) {
      toastError(err);
    }
  };
  const refresh = async () => {
    try {
      const r = await api.get<{ servers: McpServerStatus[] }>(`/api/projects/${projectId}/mcp?refresh=1`);
      qc.setQueryData(['mcp', Number(projectId)], r);
    } catch (err) {
      toastError(err);
    }
  };

  return (
    <Section
      id="tools"
      icon={<Plug size={15} className="text-accent" />}
      title="Connected tools"
      sub="MCP servers this project's agents may use in the whiteboard, when drafting a task, and while working a task. Found on this machine (claude mcp add) and in each repository's .mcp.json."
    >
      {isLoading ? (
        <Spinner />
      ) : servers.length === 0 ? (
        <p className="text-[12.5px] text-faint">
          None found. Add one with <code className="font-mono">claude mcp add</code> on this machine, or an{' '}
          <code className="font-mono">.mcp.json</code> in a repository, and it shows up here.
        </p>
      ) : (
        <div className="space-y-2">
          {servers.map(s => {
            const st = MCP_STATUS[s.status];
            return (
              <div
                key={s.name}
                className="flex items-start gap-3 rounded-lg border border-bord bg-panel2 px-3 py-2.5"
                aria-label={`MCP server ${s.name}`}
              >
                <label className="inline-flex items-center gap-2 pt-0.5 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={s.enabled}
                    disabled={!isAdmin}
                    onChange={() => void toggle(s.name, 'enabled')}
                    className="accent-(--accent)"
                    aria-label={`Use ${s.name}`}
                  />
                </label>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-[13px] font-medium text-ink">{s.name}</span>
                    <Badge color={st.color} soft>
                      {st.label}
                    </Badge>
                    <span className="text-[11.5px] text-faint">from {s.source}</span>
                    <span className="text-[11px] text-faint font-mono truncate max-w-[40%]" title={s.transport}>
                      {s.transport}
                    </span>
                  </div>
                  {s.enabled && (
                    <div className="mt-1.5 flex items-center gap-3 flex-wrap text-[12px]">
                      <label className="inline-flex items-center gap-1.5 cursor-pointer select-none text-ink">
                        <input
                          type="checkbox"
                          checked={s.write}
                          disabled={!isAdmin}
                          onChange={() => void toggle(s.name, 'write')}
                          className="accent-(--accent)"
                          aria-label={`Allow changes through ${s.name}`}
                        />
                        Allow changes
                      </label>
                      <span className="text-faint">
                        {s.discovering
                          ? 'finding its tools...'
                          : s.tools
                            ? `${s.tools.total} tools, ${s.tools.read} read-only${s.write ? '' : '; the rest are refused'}`
                            : 'tools not known yet: read-only is only asked for, not enforced'}
                      </span>
                      {isAdmin && !s.discovering && (
                        <button
                          type="button"
                          onClick={() => void discover(s.name)}
                          className="text-accent hover:underline"
                        >
                          {s.tools ? 'Find tools again' : 'Find tools'}
                        </button>
                      )}
                    </div>
                  )}
                  {s.status === 'needs_auth' && (
                    <p className="mt-1 text-[12px] text-warn">
                      Sign in on this machine first: run <code className="font-mono">claude mcp list</code> or{' '}
                      <code className="font-mono">/mcp</code> in Claude Code and complete the login.
                    </p>
                  )}
                </div>
              </div>
            );
          })}
          <div className="flex items-center gap-2 text-[12px] text-faint">
            <span>
              Read-only means the agent may look things up but not create, edit or delete. A judge is always read-only.
            </span>
            <span className="flex-1" />
            <button type="button" onClick={() => void refresh()} className="text-accent hover:underline">
              Check connections
            </button>
            <button type="button" onClick={() => void refetch()} className="sr-only">
              Reload
            </button>
          </div>
        </div>
      )}
    </Section>
  );
}
