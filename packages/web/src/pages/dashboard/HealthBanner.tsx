import { Link } from 'react-router-dom';
import { AlertTriangle, ArrowRight } from 'lucide-react';
import type { DashboardHealth } from '../../api';
import { timeAgo } from '../../ui';

// Something on this machine is broken badly enough that runs will not work - a
// missing CLI, an unwritable folder. Only an instance admin is sent `health` at all
// (services/dashboard.ts), and only a *required* check earns this banner: an
// optional one that is merely absent is a warning, and warnings belong on the
// Health tab, not across the top of everyone's landing page.

export function HealthBanner({ health }: { health?: DashboardHealth }) {
  if (!health || health.ok) return null;
  const problems = health.problems.filter(p => p.required);
  if (!problems.length) return null;

  return (
    <section className="mb-8">
      <div className="bg-danger-soft border border-danger/40 rounded-xl px-4 py-3.5">
        <div className="flex items-center gap-2 mb-2.5">
          <AlertTriangle size={15} className="text-danger shrink-0" />
          <span className="text-[13px] font-semibold text-ink-strong flex-1">
            {problems.length === 1 ? 'Friday is missing something it needs' : 'Friday is missing things it needs'}
          </span>
          <span className="text-[11.5px] text-faint">Checked {timeAgo(health.checked_at)}</span>
        </div>
        <ul className="space-y-1.5">
          {problems.map(p => (
            <li key={p.id} className="text-[13px] text-ink leading-snug">
              <b className="font-semibold text-danger">{p.label}</b>
              {p.detail && <span className="text-muted"> - {p.detail}</span>}
              {p.hint && <div className="text-[12px] text-muted mt-0.5">{p.hint}</div>}
            </li>
          ))}
        </ul>
        <div className="flex items-center gap-4 mt-3">
          <Link
            to="/setup"
            className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-danger hover:underline"
          >
            Finish setting up <ArrowRight size={13} />
          </Link>
          <Link to="/settings/health" className="text-[12px] text-muted hover:underline">
            Open health settings
          </Link>
        </div>
      </div>
    </section>
  );
}
