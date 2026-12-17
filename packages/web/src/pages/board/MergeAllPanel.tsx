import { X, Check, AlertTriangle } from 'lucide-react';
import { type BulkMergeJob } from '../../api';
import { Spinner } from '../../ui';

// ---------- merge all ----------

// Live progress (while running) or a summary (once done) for the button above
// it: one row per task, in the merge order Merge All is working through.
export function MergeAllPanel({ job, onDismiss }: { job: BulkMergeJob; onDismiss: () => void }) {
  const merged = job.items.filter(i => i.status === 'merged').length;
  const failed = job.items.filter(i => i.status === 'failed').length;
  return (
    <div className="rounded-lg border border-bord bg-panel2 p-2">
      <div className="flex items-center gap-2 mb-1.5">
        <span className="text-[11.5px] font-semibold text-ink flex-1">
          {job.status === 'running'
            ? 'Merging Review PRs, one at a time...'
            : `Merge all done: ${merged} merged${failed ? `, ${failed} failed` : ''}`}
        </span>
        {job.status === 'done' && (
          <button onClick={onDismiss} title="Dismiss" className="text-faint hover:text-ink transition-colors shrink-0">
            <X size={12} />
          </button>
        )}
      </div>
      <div className="space-y-1">
        {job.items.map(i => (
          <div key={i.task_id}>
            <div className="flex items-center gap-1.5 text-[11.5px]">
              {i.status === 'pending' && <span className="w-2.5 h-2.5 rounded-full border border-bord shrink-0" />}
              {(i.status === 'merging' || i.status === 'resolving') && <Spinner className="shrink-0" />}
              {i.status === 'merged' && <Check size={12} className="text-ok shrink-0" />}
              {i.status === 'failed' && <AlertTriangle size={12} className="text-danger shrink-0" />}
              <span className="truncate flex-1 text-muted" title={i.title}>
                {i.title}
              </span>
              {i.status === 'resolving' && <span className="text-[10px] text-faint shrink-0">resolving conflict</span>}
              {i.status === 'failed' && i.error && (
                <span className="text-[10px] text-danger shrink-0 truncate max-w-32" title={i.error}>
                  {i.error}
                </span>
              )}
            </div>
            {/* A task with more than one PR (docs/product-tasks-plan.md, Phase 4c)
                merges them in dependency order - stated here so the order Merge
                All is following is never a surprise. */}
            {i.repos && i.repos.length > 1 && (
              <div className="pl-4 text-[10px] text-faint truncate" title={`Merge order: ${i.repos.join(', ')}`}>
                Merge order: {i.repos.join(', ')}
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
