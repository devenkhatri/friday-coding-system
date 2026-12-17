import { useQuery } from '@tanstack/react-query';
import { api, type ClaudeUsage, type LimitBucket, type UsageBucket } from '../api';

// A plan limit as a share of its ceiling, the way the claude CLI's own usage view reads:
// bar plus percentage, warming through yellow into red as the limit gets close.
// `compact` drops the reset countdown, for a tile too narrow to hold three things on one line.
export function LimitBar({ bucket, compact = false }: { bucket: LimitBucket; compact?: boolean }) {
  const pct = Math.max(0, Math.min(100, bucket.percent));
  const color = bucket.percent >= 90 ? 'var(--red)' : bucket.percent >= 75 ? 'var(--yellow)' : 'var(--accent)';
  const resets = bucket.resets_at && !compact ? untilReset(bucket.resets_at) : '';
  return (
    <div>
      <div className="flex items-baseline gap-2">
        <span className="text-[12px] text-muted flex-1 truncate">{bucket.label}</span>
        {resets && <span className="text-[11.5px] text-faint">{resets}</span>}
        <span className="text-[12px] font-semibold text-ink-strong tabular-nums w-10 text-right">
          {Math.round(bucket.percent)}%
        </span>
      </div>
      <div className="h-1.5 bg-panel3 rounded-full overflow-hidden mt-1.5">
        <div className="h-full rounded-full transition-[width]" style={{ width: `${pct}%`, background: color }} />
      </div>
    </div>
  );
}

function untilReset(iso: string): string {
  const ms = new Date(iso).getTime() - Date.now();
  if (!Number.isFinite(ms)) return '';
  if (ms <= 0) return 'resetting';
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `resets in ${mins}m`;
  const hours = Math.round(mins / 60);
  if (hours < 48) return `resets in ${hours}h`;
  return `resets in ${Math.round(hours / 24)}d`;
}

// A single stat tile, the shape UsageTiles renders three of - broken out so the
// dashboard can render individual tiles (Spend today, alongside its other stats)
// with the same look without pulling in the whole usage query.
export function UsageTile({ label, value, sub }: { label: string; value: string; sub: string }) {
  return (
    <div className="bg-panel2 border border-bord rounded-lg px-3.5 py-2.5">
      <div className="text-[10.5px] font-semibold text-faint uppercase tracking-wider">{label}</div>
      <div className="text-[17px] font-semibold text-ink-strong tabular-nums leading-tight mt-1">{value}</div>
      <div className="text-[11.5px] text-muted mt-0.5">{sub}</div>
    </div>
  );
}

// Current Claude usage, from the two halves that exist. The spend the claude CLI reported
// back for every agent turn, which runs and chat sessions accumulate, and - when this machine
// is signed into a Claude subscription - how full that plan's limits are, which only Anthropic
// can say. Polls so the numbers move while agents work.
export function UsageTiles() {
  const { data } = useQuery<ClaudeUsage>({
    queryKey: ['usage'],
    queryFn: () => api.get('/api/usage'),
    refetchInterval: 15_000,
  });

  if (!data) return null;
  const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
  const bucket = (b: UsageBucket) => ({
    value: `$${b.cost_usd.toFixed(2)}`,
    sub: `${plural(b.runs, 'run')} · ${plural(b.chats, 'chat')}`,
  });
  const tiles = [
    { label: 'Today', ...bucket(data.today) },
    { label: 'All time', ...bucket(data.total) },
    {
      label: 'Right now',
      value: String(data.active_runs),
      sub: `${data.active_runs === 1 ? 'run' : 'runs'} in flight`,
    },
  ];
  const limits = data.plan_limits;
  const plan = limits?.plan ? limits.plan[0].toUpperCase() + limits.plan.slice(1) : null;

  return (
    <div className="mb-5">
      <div className="grid grid-cols-3 gap-2 max-sm:grid-cols-1">
        {tiles.map(t => (
          <UsageTile key={t.label} label={t.label} value={t.value} sub={t.sub} />
        ))}
      </div>
      {!!limits?.buckets.length && (
        <div className="bg-panel2 border border-bord rounded-lg px-3.5 py-3 mt-2">
          <div className="text-[10.5px] font-semibold text-faint uppercase tracking-wider mb-2.5">
            Plan limits{plan ? ` · ${plan}` : ''}
          </div>
          <div className="space-y-2.5">
            {limits.buckets.map(b => (
              <LimitBar key={b.id} bucket={b} />
            ))}
          </div>
        </div>
      )}
      <div className="text-[12px] text-faint mt-2">
        Spend the claude CLI reported for agent runs and chats on this instance, across every project. Today counts from
        local midnight.
        {limits?.unavailable && ` Plan limit percentages are unavailable: ${limits.unavailable}.`}
        {!!limits?.buckets.length &&
          ' Plan limits come from the Claude subscription this machine is signed into, and cover everything that login does - not just Friday.'}
      </div>
    </div>
  );
}
