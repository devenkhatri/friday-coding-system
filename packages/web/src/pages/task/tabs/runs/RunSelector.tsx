import { GitBranch } from 'lucide-react';
import type { ProjectDetail, Run, TaskDetail } from '../../../../api';
import { Badge, StatusDot, timeAgo } from '../../../../ui';
import { anchors } from '../types';
import { durationText } from './duration';
import { formatContextChars, newestFirst, scopeLabel, spansScopes } from './runOrder';

// Every attempt at the task, newest first, one row each: the run's number, the
// workflow that drove it, where it got to, the branch it built on, how long it
// took, what it cost and how much context it carried
// (docs/task-tabs-plan.md, "Runs tab"). Picking a row is the only thing this
// does; everything below it belongs to the run that is picked.

const STATUS_COLOR: Record<string, string> = {
  done: 'var(--green)',
  failed: 'var(--red)',
  canceled: 'var(--red)',
  waiting: 'var(--yellow)',
  running: 'var(--accent)',
};

function RunRow({
  run,
  selected,
  scope,
  onSelect,
}: {
  run: Run;
  selected: boolean;
  scope: string | null;
  onSelect: () => void;
}) {
  const duration = durationText(run.started_at, run.finished_at);
  return (
    <button
      type="button"
      data-anchor={anchors.run(run.id)}
      aria-pressed={selected}
      onClick={onSelect}
      className={`w-full text-left flex items-center gap-2.5 flex-wrap px-3.5 py-2.5 rounded-xl border transition-colors ${
        selected ? 'bg-panel2 border-accent/50' : 'bg-panel2/40 border-bord hover:border-accent/35'
      }`}
    >
      <StatusDot status={run.status} />
      <span className="text-[13px] font-semibold text-ink-strong">Run {run.run_number}</span>
      <span className="text-[12.5px] text-muted">{run.workflow_name}</span>
      {scope && <Badge color="var(--accent)">{scope}</Badge>}
      <Badge color={STATUS_COLOR[run.status]} soft={!!STATUS_COLOR[run.status]}>
        {run.status}
      </Badge>
      <span className="flex-1" />
      <span className="inline-flex items-center gap-1 text-[12px] text-faint">
        <GitBranch size={12} /> {run.branch}
      </span>
      {duration && <span className="text-[12px] text-faint">{duration}</span>}
      <span className="text-[12px] text-faint">${(run.cost_usd ?? 0).toFixed(3)}</span>
      {run.media_cost_usd != null && (
        <span className="text-[12px] text-faint" title="What this run's clips, stills, voice and music cost">
          ${run.media_cost_usd.toFixed(2)} media
        </span>
      )}
      {run.context_chars > 0 && (
        <span className="text-[12px] text-faint">{formatContextChars(run.context_chars)} context</span>
      )}
      <span className="text-[12px] text-faint">{timeAgo(run.started_at)}</span>
    </button>
  );
}

export function RunSelector({
  data,
  project,
  selectedId,
  onSelect,
}: {
  data: TaskDetail;
  project: ProjectDetail;
  selectedId: number | null;
  onSelect: (id: number) => void;
}) {
  const runs = newestFirst(data.runs);
  const showScope = spansScopes(data.runs);
  return (
    <div className="space-y-1.5" aria-label="Runs">
      {runs.map(run => (
        <RunRow
          key={run.id}
          run={run}
          selected={run.id === selectedId}
          scope={showScope ? scopeLabel(run, project) : null}
          onSelect={() => onSelect(run.id)}
        />
      ))}
    </div>
  );
}
