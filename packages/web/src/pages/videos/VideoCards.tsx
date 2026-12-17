import { Film } from 'lucide-react';
import { formatTaskId, timeAgo } from '../../ui';
import type { VideoCard } from '../../api';
import { statusTone } from './types';

const TONE = {
  warn: 'text-warn bg-warn/10 border-warn/35',
  run: 'text-accent bg-accent-soft border-accent/30',
  ok: 'text-ok bg-ok/10 border-ok/30',
  bad: 'text-danger bg-danger/10 border-danger/30',
} as const;

export function VideoCards({
  cards,
  prefix,
  onOpen,
}: {
  cards: VideoCard[];
  prefix: string | null;
  onOpen: (taskId: number) => void;
}) {
  return (
    <ul className="grid gap-4 grid-cols-[repeat(auto-fill,minmax(260px,1fr))]">
      {cards.map(c => (
        <li key={c.task_id}>
          <button
            type="button"
            onClick={() => onOpen(c.task_id)}
            className="w-full text-left bg-panel border border-bord rounded-xl overflow-hidden hover:border-bord2 transition-colors"
          >
            <div className="aspect-video bg-panel2 flex items-center justify-center">
              {c.still_attachment_id != null ? (
                <img
                  src={`/api/attachments/${c.still_attachment_id}`}
                  alt={`First still of ${c.title}`}
                  className="w-full h-full object-cover"
                />
              ) : (
                <Film size={26} className="text-faint" aria-label="No cut yet" />
              )}
            </div>
            <div className="px-3.5 py-3">
              <div className="text-[13.5px] font-medium text-ink truncate">{c.title}</div>
              <div className="mt-1.5 flex items-center gap-2 text-[12px] text-muted">
                <span
                  className={`px-2 py-0.5 rounded-full border text-[11.5px] font-medium ${TONE[statusTone(c.status)]}`}
                >
                  {c.status_label}
                </span>
                <span className="truncate">
                  {formatTaskId(prefix, c.task_number, c.task_id)} · {timeAgo(c.updated_at ?? c.created_at)}
                </span>
              </div>
            </div>
          </button>
        </li>
      ))}
    </ul>
  );
}
