import { useQuery } from '@tanstack/react-query';
import { api, type ClaudeUsage, type DashboardPayload, type StoppedStage } from '../../api';
import { useUser } from '../../App';
import { LimitBar, UsageTile } from '../../components/usage';
import { formatTaskId } from '../../ui';
import { plural } from './helpers';

// The four numbers the page is about, in the same tile the Usage tab uses, plus a
// fifth for an instance admin: what this machine has spent today.
//
// Spend is not part of the dashboard payload - it is instance-wide, it moves on its
// own clock, and /api/usage already answers it with a 15 second refetch. That
// endpoint is admin-only and 403s for a member, so the query is not merely hidden
// for a member, it is never made.

// The line under the Waiting on you number. One stopped stage is named
// ("Implement stopped on #102"); more are counted alongside the questions.
function waitingSub(questions: number, stopped: StoppedStage[]): string {
  if (stopped.length === 0) return plural(questions, 'question') + ' unanswered';
  if (stopped.length === 1 && questions === 0) {
    const s = stopped[0];
    return `${s.stage_title} stopped on ${formatTaskId(s.project_prefix, s.task_number, s.task_id)}`;
  }
  return `${plural(questions, 'question')} unanswered · ${plural(stopped.length, 'stage')} stopped`;
}

export function StatTiles({ data }: { data: DashboardPayload }) {
  const user = useUser();
  // Older payloads (fixtures written before stopped stages joined) carry none.
  const stopped = data.stopped_stages ?? [];
  const isAdmin = user.role === 'owner' || user.role === 'admin';
  const { data: usage } = useQuery<ClaudeUsage>({
    queryKey: ['usage'],
    queryFn: () => api.get('/api/usage'),
    refetchInterval: 15_000,
    enabled: isAdmin,
  });

  const tiles = [
    { label: 'Running now', value: String(data.stats.running), sub: plural(data.stats.running, 'run') + ' in flight' },
    {
      label: 'Waiting on you',
      // A stage a person stopped waits on them the same as an unanswered
      // question does (docs/task-chat-plan.md, decision 12).
      value: String(data.waiting.length + stopped.length),
      sub: waitingSub(data.waiting.length, stopped),
    },
    {
      label: 'Ready to merge',
      value: String(data.stats.review),
      sub: plural(data.stats.review, 'task') + ' in review',
    },
    { label: 'Done today', value: String(data.stats.done_today), sub: 'since local midnight' },
  ];

  // The bucket closest to its ceiling is the only one worth a bar here; the Usage
  // tab shows them all.
  const tightest = usage?.plan_limits?.buckets?.length
    ? usage.plan_limits.buckets.reduce((a, b) => (b.percent > a.percent ? b : a))
    : null;

  return (
    <div className={`grid gap-2 grid-cols-2 mb-8 ${isAdmin ? 'lg:grid-cols-5' : 'lg:grid-cols-4'}`}>
      {tiles.map(t => (
        <UsageTile key={t.label} label={t.label} value={t.value} sub={t.sub} />
      ))}
      {isAdmin && (
        <div className="bg-panel2 border border-bord rounded-lg px-3.5 py-2.5">
          <div className="text-[10.5px] font-semibold text-faint uppercase tracking-wider">Spend today</div>
          <div className="text-[17px] font-semibold text-ink-strong tabular-nums leading-tight mt-1">
            {usage ? `$${usage.today.cost_usd.toFixed(2)}` : '-'}
          </div>
          <div className="text-[11.5px] text-muted mt-0.5">
            {usage ? `${plural(usage.today.runs, 'run')} · ${plural(usage.today.chats, 'chat')}` : 'loading'}
          </div>
          {tightest && (
            <div className="mt-2">
              <LimitBar bucket={tightest} compact />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
