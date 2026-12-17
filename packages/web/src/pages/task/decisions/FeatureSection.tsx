import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Ban, FileText, GitBranch, Zap } from 'lucide-react';
import { api, type FeatureChild, type FeatureDetail } from '../../../api';
import { Badge, formatTaskId } from '../../../ui';
import { SectionTitle } from '../tabs/spec/parts';
import { DecisionRow } from './DecisionRow';

// docs/autopilot-plan.md, Chunk G2: what a person reads when they come back to a
// feature they walked away from. An umbrella's own page, above its spec: the
// plan document and how many handoffs it holds, the tasks in the order they run
// with their pull requests, what has been spent against the caps, and every
// decision Autopilot made under the feature, each one reopenable.

const STATUS_COLOR: Record<string, string> = {
  done: 'var(--green)',
  review: 'var(--green)',
  running: 'var(--accent)',
  waiting: 'var(--yellow)',
  ready: 'var(--accent)',
  backlog: 'var(--muted)',
};

function Meter({ label, used, cap, unit }: { label: string; used: number; cap: number | null; unit: string }) {
  const pct = cap ? Math.min(100, Math.round((used / cap) * 100)) : 0;
  return (
    <div className="flex-1 min-w-[170px]">
      <div className="flex items-baseline justify-between text-[12px]">
        <span className="text-muted">{label}</span>
        <span className="text-ink font-medium">
          {used}
          {cap != null ? ` of ${cap}` : ''} {unit}
          {cap == null && <span className="text-faint font-normal"> · no cap</span>}
        </span>
      </div>
      {cap != null && (
        <div
          role="progressbar"
          aria-label={label}
          aria-valuenow={used}
          aria-valuemax={cap}
          className="mt-1 h-1.5 rounded-full bg-bord overflow-hidden"
        >
          <div className={`h-full ${pct >= 100 ? 'bg-danger' : 'bg-accent'}`} style={{ width: `${pct}%` }} />
        </div>
      )}
    </div>
  );
}

function ChildRow({
  c,
  prefix,
  onOpenTask,
  numberOf,
}: {
  c: FeatureChild;
  prefix: string | null;
  onOpenTask: (id: number) => void;
  numberOf: (id: number) => number | undefined;
}) {
  return (
    <div className="flex items-center gap-2 px-3 py-2 rounded-lg border border-bord bg-panel2">
      <button
        type="button"
        onClick={() => onOpenTask(c.id)}
        className="min-w-0 flex-1 flex items-center gap-2 text-left hover:text-accent transition-colors"
      >
        <Badge color={STATUS_COLOR[c.status] ?? 'var(--muted)'} soft>
          {c.status}
        </Badge>
        <span className="text-[11px] text-faint font-medium shrink-0">{formatTaskId(prefix, c.task_number, c.id)}</span>
        <span className="text-[13px] text-ink truncate">{c.title}</span>
      </button>
      {c.waits_for.length > 0 && (
        <span
          title="Waits for tasks that are not done yet"
          className="shrink-0 px-1.5 h-4.5 rounded-full bg-panel border border-bord text-[10px] font-medium text-faint inline-flex items-center gap-1"
        >
          <Ban size={9} /> waits for {c.waits_for.map(id => formatTaskId(prefix, numberOf(id), id)).join(', ')}
        </span>
      )}
      {c.decision_count > 0 && (
        <span className="text-[11px] text-faint shrink-0">
          {c.decision_count} decision{c.decision_count === 1 ? '' : 's'}
        </span>
      )}
      {c.pr_urls.map(url => (
        <a
          key={url}
          href={url}
          target="_blank"
          rel="noreferrer"
          title="Open pull request"
          className="text-accent hover:brightness-125 shrink-0"
        >
          <GitBranch size={12} />
        </a>
      ))}
    </div>
  );
}

export function FeatureSection({
  taskId,
  projectId,
  prefix,
  onOpenTask,
}: {
  taskId: number;
  projectId: number;
  prefix: string | null;
  onOpenTask: (id: number) => void;
}) {
  const { data } = useQuery<FeatureDetail>({
    queryKey: ['feature', taskId],
    queryFn: () => api.get<FeatureDetail>(`/api/tasks/${taskId}/feature`),
  });
  if (!data) return null;
  const numbers = new Map(data.children.map(c => [c.id, c.task_number]));
  const { spend } = data;
  return (
    <section className="mb-6" aria-label="Feature">
      <SectionTitle
        icon={<Zap size={12} />}
        right={
          <div className="flex items-center gap-2">
            {data.shipped_at && (
              <Badge color="var(--green)" soft>
                Shipped
              </Badge>
            )}
            <Badge color={data.driving ? 'var(--accent)' : 'var(--muted)'} soft>
              {data.driving ? 'Autopilot on' : 'Autopilot off'}
            </Badge>
          </div>
        }
      >
        Feature
      </SectionTitle>
      <div className="space-y-3">
        {data.plan_doc && (
          <div className="flex items-center gap-2 text-[12.5px]">
            <FileText size={12} className="text-faint shrink-0" />
            <Link
              to={`/projects/${projectId}/docs/${data.plan_doc.slug}`}
              className="text-accent hover:underline truncate"
            >
              {data.plan_doc.title}
            </Link>
            <span className="text-faint shrink-0">
              · {data.plan_doc.handoffs} handoff{data.plan_doc.handoffs === 1 ? '' : 's'}
            </span>
          </div>
        )}
        <div className="space-y-1.5">
          {data.children.map(c => (
            <ChildRow key={c.id} c={c} prefix={prefix} onOpenTask={onOpenTask} numberOf={id => numbers.get(id)} />
          ))}
        </div>
        <div className="flex gap-4 flex-wrap px-3.5 py-2.5 rounded-lg border border-bord bg-panel2">
          <Meter label="Agent turns" used={spend.turns} cap={spend.max_turns} unit="turns" />
          <Meter label="Time running" used={spend.hours} cap={spend.max_hours} unit="h" />
        </div>
        {data.decisions.length > 0 && (
          <div>
            <div className="text-[11.5px] font-medium text-muted mb-1.5 uppercase tracking-wide">
              Decisions · {data.decisions.length}
            </div>
            <div className="space-y-1.5">
              {data.decisions.map(d => (
                <DecisionRow
                  key={d.id}
                  d={d}
                  taskId={taskId}
                  task={{ number: d.task_number, title: d.task_title }}
                  prefix={prefix}
                />
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}
