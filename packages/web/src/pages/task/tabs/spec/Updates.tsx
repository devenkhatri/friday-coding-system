import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { History } from 'lucide-react';
import { api, type TaskUpdate } from '../../../../api';
import { Badge, timeAgo, toastError } from '../../../../ui';
import { SectionTitle } from './parts';

// What was added to the task after the spec was written: its own list, not a
// rewrite of the spec above, so an author, a time, a source and a folded state
// survive hand-editing the description (docs/task-tabs-plan.md, "Spec tab").
// Ported from the pre-tabs UpdatesSection.tsx - same endpoint, same copy - since
// that file is deleted alongside the old Overview tab it belonged to.
const UPDATE_SOURCE_LABEL: Record<TaskUpdate['source'], string> = {
  manual: 'added',
  run_message: 'during a run',
  intervention: 'during a run',
  followup: 'quick change',
};

export function Updates({ taskId, updates }: { taskId: number; updates: TaskUpdate[] }) {
  if (updates.length === 0) return null;
  return (
    <section className="mb-6">
      <SectionTitle icon={<History size={12} />}>Updates</SectionTitle>
      <div className="space-y-1.5">
        {updates.map(u => (
          <UpdateRow key={u.id} taskId={taskId} u={u} />
        ))}
      </div>
    </section>
  );
}

function UpdateRow({ taskId, u }: { taskId: number; u: TaskUpdate }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const folded = u.status === 'folded';

  const fold = async () => {
    setBusy(true);
    try {
      await api.post(`/api/tasks/${taskId}/updates/${u.id}/fold`, {});
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className={`flex items-start gap-2.5 px-3.5 py-2.5 rounded-lg border border-bord bg-panel2 ${folded ? 'opacity-60' : ''}`}
    >
      <div className="min-w-0 flex-1">
        <div className="text-[13.5px] text-ink leading-relaxed">{u.body}</div>
        <div className="text-[11.5px] text-faint mt-1 flex items-center gap-1.5 flex-wrap">
          <span>{u.user_name ?? 'Someone'}</span>
          <span>· {timeAgo(u.created_at)}</span>
          <Badge soft>{UPDATE_SOURCE_LABEL[u.source]}</Badge>
          {folded && (
            <Badge color="var(--green)" soft>
              folded
            </Badge>
          )}
        </div>
      </div>
      {!folded && (
        <button
          onClick={() => void fold()}
          disabled={busy}
          className="text-[12px] text-muted hover:text-ink transition-colors shrink-0 whitespace-nowrap"
        >
          Mark as folded
        </button>
      )}
    </div>
  );
}
