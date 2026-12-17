import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQueryClient } from '@tanstack/react-query';
import { FolderGit2, GitPullRequest, Plus, Sparkles } from 'lucide-react';
import { api, type DashboardProject } from '../../api';
import { Avatar, Button, EmptyState, timeAgo, toastError } from '../../ui';
import { SectionLabel } from './SectionLabel';
import { COUNT_META, plural } from './helpers';

// One card per project the person can see. The counts have always been here; what
// is new is the bar above them, which turns "87 done, 0 elsewhere" and "10 running"
// into two shapes you can tell apart without reading.

export function ProjectCards({ projects, onNewProject }: { projects: DashboardProject[]; onNewProject: () => void }) {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const [demoBusy, setDemoBusy] = useState(false);

  const createDemo = async () => {
    setDemoBusy(true);
    try {
      const r = await api.post<{ project_id: number }>('/api/create-demo');
      await qc.invalidateQueries();
      navigate(`/projects/${r.project_id}/board`);
    } catch (err) {
      toastError(err);
    } finally {
      setDemoBusy(false);
    }
  };

  return (
    <section className="flex-1 min-w-0 max-lg:w-full">
      {/* Starting a project is the dashboard's main verb, so it lives on the
          heading rather than only behind the sidebar's "+". */}
      <SectionLabel
        icon={<FolderGit2 size={13} />}
        action={
          <Button size="sm" variant="primary" onClick={onNewProject}>
            <Plus size={13} /> New project
          </Button>
        }
      >
        Projects
      </SectionLabel>
      {projects.length === 0 ? (
        <div className="bg-panel border border-bord rounded-xl">
          <EmptyState icon={<Sparkles size={28} />} title="Welcome to Friday">
            Point Friday at a folder of code and it picks up the repositories inside, or spin up the demo project to
            watch an agent take a ticket from Backlog to Review.
            <div className="mt-4 flex items-center justify-center gap-2">
              <Button variant="primary" onClick={onNewProject}>
                <Plus size={13} /> New project
              </Button>
              <Button onClick={() => void createDemo()} disabled={demoBusy}>
                {demoBusy ? 'Creating demo...' : 'Create demo project'}
              </Button>
            </div>
          </EmptyState>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-3 gap-3">
          {projects.map(p => (
            <ProjectCard key={p.id} project={p} />
          ))}
        </div>
      )}
    </section>
  );
}

function ProjectCard({ project: p }: { project: DashboardProject }) {
  const total = Object.values(p.counts).reduce((a, b) => a + b, 0);
  return (
    <Link
      to={`/projects/${p.id}/board`}
      className="bg-panel border border-bord rounded-xl p-4 hover:border-accent/60 transition-colors group"
    >
      <div className="flex items-center gap-2 mb-3">
        <span className="text-[14.5px] font-semibold text-ink-strong group-hover:text-accent transition-colors truncate flex-1">
          {p.name}
        </span>
        {p.failed > 0 && (
          <span
            title={`${plural(p.failed, 'failed run')}`}
            className="w-2 h-2 rounded-full bg-danger shrink-0"
            aria-label={`${plural(p.failed, 'failed run')}`}
          />
        )}
        <div className="flex -space-x-1.5 shrink-0">
          {p.members.slice(0, 3).map(m => (
            <Avatar key={m.id} name={m.name} color={m.avatar_color} size={20} />
          ))}
        </div>
      </div>

      {/* Each status as its share of the project's tasks, so the mix is legible at a
          glance. An empty project keeps a flat rail rather than collapsing to nothing. */}
      <div className="h-1.5 rounded-full overflow-hidden flex bg-panel3 mb-2.5">
        {total > 0 &&
          COUNT_META.map(c => {
            const n = p.counts[c.id] ?? 0;
            return n > 0 ? <span key={c.id} className={c.bar} style={{ width: `${(n / total) * 100}%` }} /> : null;
          })}
      </div>

      <div className="flex items-center gap-3 flex-wrap">
        {COUNT_META.map(
          c =>
            (p.counts[c.id] ?? 0) > 0 && (
              <span key={c.id} className="text-[12px] text-muted">
                <b className={`font-semibold ${c.cls}`}>{p.counts[c.id]}</b> {c.label.toLowerCase()}
              </span>
            ),
        )}
        {total === 0 && <span className="text-[12px] text-faint">No tasks yet</span>}
        {p.open_prs > 0 && (
          <span className="text-[12px] text-ok inline-flex items-center gap-1">
            <GitPullRequest size={11.5} />
            <b className="font-semibold">{p.open_prs}</b> {p.open_prs === 1 ? 'PR' : 'PRs'}
          </span>
        )}
      </div>
      <div className="text-[11.5px] text-faint mt-3">Active {timeAgo(p.last_activity)}</div>
    </Link>
  );
}
