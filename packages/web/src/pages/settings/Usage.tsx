import { useQuery } from '@tanstack/react-query';
import { Gauge } from 'lucide-react';
import { api, type ProjectUsage } from '../../api';
import { Spinner } from '../../ui';
import { Section } from '../../components/settings/SettingsShell';
import { UsageTiles } from '../../components/usage';
import MediaUsage from './MediaUsage';

const money = (n: number) => `$${n.toFixed(2)}`;
const cell = 'px-3 py-1.5 text-right tabular-nums';

// What this instance has spent: the tiles the dashboard also shows, then the same
// money split by project so a single expensive project is visible without opening
// each one's settings.
export default function Usage() {
  const { data } = useQuery<ProjectUsage>({
    queryKey: ['usage-projects'],
    queryFn: () => api.get('/api/usage/projects'),
  });

  return (
    <>
      <Section
        icon={<Gauge size={15} className="text-accent" />}
        title="Usage"
        sub="Spend the claude CLI reported back for every agent turn on this instance, across runs and chats."
      >
        <UsageTiles />

        {!data ? (
          <Spinner />
        ) : (
          <div className="border border-bord rounded-lg overflow-x-auto">
            <table className="w-full text-[13px]">
              <thead>
                <tr className="text-[11px] font-semibold text-faint uppercase tracking-wider bg-panel2">
                  <th className="px-3 py-2 text-left">Project</th>
                  <th className="px-3 py-2 text-right">Today</th>
                  <th className="px-3 py-2 text-right">7 days</th>
                  <th className="px-3 py-2 text-right">30 days</th>
                  <th className="px-3 py-2 text-right">All time</th>
                  <th className="px-3 py-2 text-right">Runs</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-bord/60">
                {data.projects.map(p => (
                  <tr key={p.project_id}>
                    <td className="px-3 py-1.5 font-medium text-ink truncate max-w-56">{p.project_name}</td>
                    <td className={cell}>{money(p.today_usd)}</td>
                    <td className={cell}>{money(p.week_usd)}</td>
                    <td className={cell}>{money(p.month_usd)}</td>
                    <td className={`${cell} font-semibold text-ink-strong`}>{money(p.total_usd)}</td>
                    <td className={`${cell} text-muted`}>{p.runs_total}</td>
                  </tr>
                ))}
                {data.projects.length === 0 && (
                  <tr>
                    <td className="px-3 py-2 text-[12.5px] text-faint" colSpan={6}>
                      No projects yet.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        )}

        <div className="text-[12px] text-faint mt-2">
          A run counts on the day it started and a chat on the day it was last used, so day windows are approximate for
          anything long-running. Today counts from local midnight.
        </div>
      </Section>
      <MediaUsage />
    </>
  );
}
