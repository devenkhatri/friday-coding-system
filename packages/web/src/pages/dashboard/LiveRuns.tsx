import { Link } from 'react-router-dom';
import { Activity } from 'lucide-react';
import type { DashboardRun } from '../../api';
import { formatTaskId, StatusDot } from '../../ui';
import { SectionLabel } from './SectionLabel';
import { formatElapsed, taskPath, useNow } from './helpers';

// What the agents are doing right now. A table on a wide screen, the same rows with
// their columns folded underneath the title on a narrow one.
//
// Everything here comes from the dashboard payload, which the live event stream
// refetches, except the elapsed clock: that ticks locally once a second so a run
// visibly ages between events instead of freezing until the next stage change.

const COLS = 'grid grid-cols-[minmax(0,1fr)_auto] lg:grid-cols-[minmax(0,1fr)_140px_150px_180px_76px_72px]';

export function LiveRuns({ runs }: { runs: DashboardRun[] }) {
  const now = useNow(runs.length > 0);
  if (!runs.length) return null;
  return (
    <section className="mb-8">
      {/* Not "Running now" - that is the stat tile above, and two headings with the
          same words on one page is one heading too many. */}
      <SectionLabel icon={<Activity size={13} />}>Live runs</SectionLabel>
      <div className="bg-panel border border-bord rounded-xl overflow-hidden">
        <div
          className={`${COLS} gap-x-4 px-4 py-2 border-b border-bord text-[11px] font-semibold text-faint uppercase tracking-wider max-lg:hidden`}
        >
          <span>Task</span>
          <span>Project</span>
          <span>Workflow</span>
          <span>Stage</span>
          <span className="text-right">Elapsed</span>
          <span className="text-right">Cost</span>
        </div>
        {runs.map(r => (
          <Link
            key={r.id}
            to={taskPath(r.project_id, r.task_id)}
            className={`${COLS} gap-x-4 items-center px-4 py-2.5 border-b border-bord last:border-b-0 hover:bg-panel2 transition-colors group`}
          >
            <span className="min-w-0 flex items-center gap-2">
              <StatusDot status={r.status} />
              <span className="text-[12.5px] font-mono text-muted shrink-0">
                {formatTaskId(r.project_prefix, r.task_number, r.task_id)}
              </span>
              <span className="text-[13px] text-ink truncate group-hover:text-accent transition-colors">
                {r.task_title}
              </span>
            </span>
            <span className="text-[12.5px] text-muted truncate max-lg:hidden">{r.project_name}</span>
            <span className="text-[12.5px] text-muted truncate max-lg:hidden">{r.workflow_name}</span>
            <span className="text-[12.5px] text-muted truncate max-lg:hidden">{stageLabel(r)}</span>
            <span className="text-[12.5px] text-ink tabular-nums text-right max-lg:hidden">
              {formatElapsed(r.started_at, now)}
            </span>
            <span className="text-[12.5px] text-muted tabular-nums text-right max-lg:hidden">
              ${r.cost_usd.toFixed(2)}
            </span>
            {/* The same facts, folded under the title, once the columns stop fitting. */}
            <span className="text-[12px] text-muted tabular-nums shrink-0 lg:hidden">
              {formatElapsed(r.started_at, now)}
            </span>
            <span className="text-[12px] text-muted col-span-2 truncate mt-0.5 lg:hidden">
              {r.project_name} · {r.workflow_name} · {stageLabel(r)} · ${r.cost_usd.toFixed(2)}
            </span>
          </Link>
        ))}
      </div>
    </section>
  );
}

/** "stage 2 of 4 · review", or just the position when the run's stage array is short. */
function stageLabel(r: DashboardRun): string {
  const position = `stage ${r.stage_index + 1} of ${r.stage_count || r.stage_index + 1}`;
  return r.stage_id ? `${position} · ${r.stage_id}` : position;
}
