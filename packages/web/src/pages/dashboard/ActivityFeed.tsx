import { Link } from 'react-router-dom';
import { History } from 'lucide-react';
import type { DashboardActivity } from '../../api';
import { formatTaskId, timeAgo } from '../../ui';
import { activityText } from '../task/tabs/activity/activityText';
import { SectionLabel } from './SectionLabel';
import { taskPath } from './helpers';

// The last 25 things that happened across every project the person can see, in the
// same words the task page's Details sheet (its activity log) uses - the phrasing
// lives in pages/task/activityText.ts precisely so these two cannot drift.

export function ActivityFeed({ activity }: { activity: DashboardActivity[] }) {
  return (
    <section className="w-[320px] shrink-0 max-lg:w-full">
      <SectionLabel icon={<History size={13} />}>Recent activity</SectionLabel>
      <div className="bg-panel border border-bord rounded-xl px-3.5 py-1">
        {activity.length === 0 ? (
          <div className="text-[12.5px] text-faint py-3">Nothing has happened yet.</div>
        ) : (
          activity.map(a => (
            <Link
              key={a.id}
              to={taskPath(a.project_id, a.task_id)}
              className="block py-2.5 border-b border-bord last:border-b-0 group"
            >
              <div className="text-[13px] text-ink leading-snug">
                <b className="font-semibold">{a.user_id ? (a.user_name ?? 'Someone') : 'Friday'}</b>{' '}
                <span className="text-muted">{activityText(a.type, a.data)}</span>
              </div>
              <div className="text-[11.5px] text-faint mt-0.5 truncate">
                <span className="font-mono group-hover:text-accent transition-colors">
                  {formatTaskId(a.project_prefix, a.task_number, a.task_id)}
                </span>{' '}
                · {a.project_name} · {timeAgo(a.created_at)}
              </div>
            </Link>
          ))
        )}
      </div>
    </section>
  );
}
