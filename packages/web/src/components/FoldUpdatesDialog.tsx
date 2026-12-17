import { useEffect, useState } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { api, type FoldProposal, type TaskUpdate } from '../api';
import { Button, MarkdownView, Spinner, Textarea, toastError, useToast } from '../ui';

// The review dialog folding opens from the Review row's nudge. Two panes: the spec
// as it stands, and the agent's rewrite, editable, saved only when a human presses
// Save. Nothing is written until then - Cancel (or the X, or Escape) leaves the
// task exactly as it was.
export function FoldUpdatesDialog({
  taskId,
  taskTitle,
  updateIds: scopedUpdateIds,
  heading = 'Fold updates into spec',
  onClose,
}: {
  taskId: number;
  taskTitle: string;
  updateIds?: number[];
  heading?: string;
  onClose: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [updateIds, setUpdateIds] = useState<number[]>([]);
  const [current, setCurrent] = useState('');
  const [proposed, setProposed] = useState('');
  const [nextVersion, setNextVersion] = useState<number | null>(null);

  useEffect(() => {
    let cancelled = false;
    const run = async () => {
      try {
        // A caller that already knows exactly which updates to fold (the refine
        // path, scoped to the one note it just wrote) skips the "every open
        // update" fetch entirely.
        let openIds = scopedUpdateIds;
        if (!openIds) {
          const rows = await api.get<TaskUpdate[]>(`/api/tasks/${taskId}/updates`);
          openIds = rows.filter(r => r.status === 'open').map(r => r.id);
        }
        if (!openIds.length) {
          if (!cancelled) {
            setError('Every update on this task is already folded into the spec.');
            setLoading(false);
          }
          return;
        }
        const proposal = await api.post<FoldProposal>(`/api/tasks/${taskId}/fold-updates`, { update_ids: openIds });
        if (cancelled) return;
        setUpdateIds(proposal.update_ids);
        setCurrent(proposal.current_description);
        setProposed(proposal.proposed_description);
        setNextVersion(proposal.next_version);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Something went wrong');
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [taskId, scopedUpdateIds]);

  const save = async () => {
    setSaving(true);
    try {
      // The version in the toast comes from the response, not the guess the button
      // showed - another fold could have landed since propose, and the save route
      // recomputes the real next version rather than trusting the client's.
      const saved = await api.post<{ version: number }>(`/api/tasks/${taskId}/fold-updates`, {
        update_ids: updateIds,
        description: proposed,
        save: true,
      });
      void qc.invalidateQueries();
      toast(`Saved as v${saved.version}`);
      onClose();
    } catch (err) {
      toastError(err);
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogPrimitive.Root
      open
      onOpenChange={next => {
        if (!next) onClose();
      }}
    >
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/55 data-[state=open]:animate-in data-[state=open]:fade-in-0" />
        <DialogPrimitive.Content className="fixed z-50 left-1/2 top-[5vh] -translate-x-1/2 w-[1080px] max-w-[97vw] h-[88vh] bg-panel border border-bord rounded-xl shadow-[var(--shadow)] flex flex-col overflow-hidden data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 duration-150 max-lg:inset-0 max-lg:top-0 max-lg:left-0 max-lg:translate-x-0 max-lg:w-full max-lg:max-w-full max-lg:h-full max-lg:rounded-none max-lg:border-0 safe-top safe-bottom">
          <div className="shrink-0 flex items-center gap-3 px-5 h-12 border-b border-bord">
            <DialogPrimitive.Title className="text-[14px] font-semibold text-ink truncate flex-1">
              {heading} &middot; <span className="text-faint font-normal">{taskTitle}</span>
            </DialogPrimitive.Title>
            <DialogPrimitive.Description className="sr-only">
              Review the spec Friday drafted from the selected updates before saving it as a new version.
            </DialogPrimitive.Description>
            <button onClick={onClose} className="text-faint hover:text-ink transition-colors">
              <X size={16} />
            </button>
          </div>

          {loading ? (
            <div className="flex-1 flex items-center justify-center">
              <Spinner />
            </div>
          ) : error ? (
            <div className="flex-1 flex items-center justify-center text-[13px] text-faint px-10 text-center">
              {error}
            </div>
          ) : (
            <div className="flex-1 min-h-0 grid grid-cols-2 divide-x divide-bord">
              <div className="min-h-0 flex flex-col">
                <div className="shrink-0 px-4 py-2 text-[11px] font-semibold uppercase tracking-wider text-faint border-b border-bord">
                  Current spec
                </div>
                <div className="flex-1 overflow-y-auto px-4 py-3">
                  <MarkdownView text={current.trim() || '(empty)'} mode="preview" />
                </div>
              </div>
              <div className="min-h-0 flex flex-col">
                <div className="shrink-0 px-4 py-2 text-[11px] font-semibold uppercase tracking-wider text-faint border-b border-bord">
                  Proposed spec (editable)
                </div>
                <Textarea
                  value={proposed}
                  onChange={e => setProposed(e.target.value)}
                  className="flex-1 min-h-0 w-full rounded-none border-0 resize-none px-4 py-3 text-[13.5px] leading-relaxed focus:border-0"
                />
              </div>
            </div>
          )}

          <div className="shrink-0 flex justify-end gap-2 px-5 h-14 items-center border-t border-bord">
            <Button onClick={onClose}>Cancel</Button>
            <Button
              variant="primary"
              disabled={loading || saving || !!error || !proposed.trim()}
              onClick={() => void save()}
            >
              {saving ? 'Saving...' : `Save as v${nextVersion ?? '?'}`}
            </Button>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
