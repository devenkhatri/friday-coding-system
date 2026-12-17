import { useQuery } from '@tanstack/react-query';
import { Clapperboard } from 'lucide-react';
import { api, type MediaSpendRow, type MediaUsage as MediaUsageData } from '../../api';
import { Spinner } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';

const money = (n: number) => `$${n.toFixed(2)}`;
const cell = 'px-1.5 sm:px-3 py-1.5 text-right tabular-nums';
const head = 'px-1.5 sm:px-3 py-2 text-right';

const PROVIDER_NAME: Record<string, string> = {
  google: 'Google',
  openai: 'OpenAI',
  elevenlabs: 'ElevenLabs',
  runway: 'Runway',
  kling: 'Kling',
  local: 'Local',
  fake: 'Dry run',
};

// One table of media spend, a row per provider or per project, over the same
// windows as the agent spend table above it.
function SpendTable({ label, rows }: { label: string; rows: (MediaSpendRow & { key: string; name: string })[] }) {
  return (
    <div className="border border-bord rounded-lg overflow-x-auto" data-testid={`media-spend-${label.toLowerCase()}`}>
      <table className="w-full text-[13px]">
        <thead>
          <tr className="text-[11px] font-semibold text-faint uppercase tracking-wider bg-panel2">
            <th className="px-2 sm:px-3 py-2 text-left">{label}</th>
            <th className={head}>Today</th>
            <th className={head}>7 days</th>
            <th className={head}>30 days</th>
            <th className={head}>All time</th>
            <th className={`${head} hidden sm:table-cell`}>Jobs</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-bord/60">
          {rows.map(r => (
            <tr key={r.key}>
              <td className="px-2 sm:px-3 py-1.5 font-medium text-ink truncate max-w-32 sm:max-w-56">{r.name}</td>
              <td className={cell}>{money(r.today_usd)}</td>
              <td className={cell}>{money(r.week_usd)}</td>
              <td className={cell}>{money(r.month_usd)}</td>
              <td className={`${cell} font-semibold text-ink-strong`}>{money(r.total_usd)}</td>
              <td className={`${cell} text-muted hidden sm:table-cell`}>{r.jobs}</td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr>
              <td className="px-3 py-2 text-[12.5px] text-faint" colSpan={6}>
                Nothing generated yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

// What clips, stills, voice and music cost across this instance
// (docs/video-plan.md, Sub-project 4, "Cost everywhere it is read"): per
// provider, per project and per day, from every finished generation.
export default function MediaUsage() {
  const { data } = useQuery<MediaUsageData>({
    queryKey: ['usage-media'],
    queryFn: () => api.get('/api/usage/media'),
  });

  return (
    <Section
      icon={<Clapperboard size={15} className="text-accent" />}
      title="Media spend"
      sub="What generated clips, stills, voice and music cost, on top of the agent spend above. A cache hit and a failed generation cost nothing."
    >
      {!data ? (
        <Spinner />
      ) : (
        <div className="space-y-3">
          <div className="text-[13px] text-ink" data-testid="media-spend-total">
            <b className="text-ink-strong tabular-nums">{money(data.totals.total_usd)}</b> all time,{' '}
            <span className="tabular-nums">{money(data.totals.today_usd)}</span> today.
          </div>
          <SpendTable
            label="Provider"
            rows={data.by_provider.map(p => ({ ...p, key: p.provider, name: PROVIDER_NAME[p.provider] ?? p.provider }))}
          />
          <SpendTable
            label="Project"
            rows={data.by_project.map(p => ({ ...p, key: String(p.project_id), name: p.project_name }))}
          />
          {data.by_day.length > 0 && (
            <div className="border border-bord rounded-lg overflow-x-auto" data-testid="media-spend-day">
              <table className="w-full text-[13px]">
                <thead>
                  <tr className="text-[11px] font-semibold text-faint uppercase tracking-wider bg-panel2">
                    <th className="px-3 py-2 text-left">Day (last 30)</th>
                    <th className={head}>Spend</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-bord/60">
                  {data.by_day.map(d => (
                    <tr key={d.day}>
                      <td className="px-3 py-1.5 text-ink">{d.day}</td>
                      <td className={cell}>{money(d.cost_usd)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </Section>
  );
}
