import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Check, ExternalLink, Plus, RotateCcw } from 'lucide-react';
import { api, FIX_CONFLICTS_INSTRUCTION, stripMarkers, type ProposedFollowUp, type TaskDetail } from '../../../api';
import { Button, MarkdownView, toastError, useToast } from '../../../ui';
import { FixConflictsButton } from '../../Board';
import { anchors, type TabId } from '../tabs/types';
import { CardLabel, CardShell } from './parts';
import type { ReviewItem } from './types';

// The end of a run, and the one moment on this page the work is handed back:
// what was done, the change ready to merge, and the two buttons that settle it.
// The evidence and the diff are the record underneath - docs/task-tabs-plan.md
// moved both in full to their own tabs, so this card only points at them; a
// reviewer who wants either follows the link rather than reading it inline.

export function ReviewCard({
  item,
  detail,
  finish,
  onActed,
  onGoTo,
  onFollowUp,
}: {
  item: ReviewItem;
  detail: TaskDetail;
  finish: (action: 'approve' | 'reopen') => Promise<void>;
  // Called once Approve/Send back has resolved, so the shell can take the
  // reader back to the tail.
  onActed?: () => void;
  // Opens the Evidence or Runs tab at what this card used to show inline.
  // Optional so a caller that has not wired up the tab shell yet still
  // compiles; the links themselves simply do nothing until one is passed.
  onGoTo?: (tab: TabId, anchor?: string) => void;
  // Opens the New Task dialog on the follow-up this run recommended (task
  // #140). Optional for the same reason as onGoTo, and the recommendation is
  // only shown when both it and a handler exist - an offer nothing can take up
  // would only be a dead button.
  onFollowUp?: (proposal: ProposedFollowUp) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [fixBusy, setFixBusy] = useState(false);
  const { task } = detail;
  const running = ['running', 'waiting'].includes(task.status);
  // The re-verify a follow-up triggers runs detached, with no run of its own
  // (services/reverify.ts), so this card - built for the run that just
  // finalized - would otherwise still say "Ready for your review" while that
  // recording is in progress.
  const reverifying = !!detail.reverify?.running;
  const hasEvidence = item.sets.length > 0 || item.evidence.length > 0;
  // Held in a const so the handler below closes over a non-null value rather
  // than re-narrowing item.proposed inside the callback.
  const proposed = item.proposed;

  // finish() already swallows its own errors (it toasts and stops there), so
  // this always settles - which is the point: whatever it decided, the reader
  // is done with this card and belongs back at the tail.
  const act = (action: 'approve' | 'reopen') => {
    void finish(action).then(() => onActed?.());
  };

  // The one instruction people retype on a conflicted PR over and over, as a
  // button: the same followup a typed quick change in the box would send.
  const fixConflicts = async () => {
    setFixBusy(true);
    try {
      const r = await api.post<{ queued: boolean }>(`/api/tasks/${task.id}/followup`, {
        instruction: FIX_CONFLICTS_INSTRUCTION,
      });
      toast(
        r.queued
          ? 'Queued; it applies as soon as the current run finishes'
          : 'On it - a quick revise session is starting',
      );
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    } finally {
      setFixBusy(false);
    }
  };

  return (
    <CardShell>
      <div className="text-[15px] font-semibold text-ink-strong leading-snug mb-2">
        {item.approved ? 'Approved' : reverifying ? 'Re-verifying the change' : 'Ready for your review'}
      </div>

      {item.summaries.length > 0 && (
        <div className="space-y-2 mb-3.5">
          {item.summaries.map(s => (
            <div key={s.id} className="flex items-start gap-2 text-[13.5px] leading-relaxed">
              <Check size={14} className="text-ok shrink-0 mt-0.5" />
              <div className="min-w-0">
                <b className="text-ink font-medium">{s.title}:</b>
                <div className="text-muted">
                  <MarkdownView text={stripMarkers(s.summary).trim()} mode="preview" />
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {hasEvidence && (
        <button
          onClick={() => onGoTo?.('evidence')}
          className="mb-3.5 mr-4 inline-flex items-center gap-1 text-[13px] text-accent hover:underline"
        >
          See the evidence <ExternalLink size={11} className="shrink-0" />
        </button>
      )}

      {item.prUrl && (
        <div className="flex items-center gap-2 flex-wrap">
          <a
            href={item.prUrl}
            target="_blank"
            rel="noreferrer"
            className="text-[13px] text-accent hover:underline inline-flex items-center gap-1"
          >
            The change, ready to merge <ExternalLink size={11} className="shrink-0" />
          </a>
          {!running && (
            <>
              <FixConflictsButton disabled={fixBusy} onClick={() => void fixConflicts()} />
              <span className="text-[11.5px] text-faint">
                Merges the base branch back in and resolves the conflicts on this PR.
              </span>
            </>
          )}
        </div>
      )}

      {proposed && onFollowUp && (
        <div className="mt-3.5 bg-panel border border-bord rounded-lg px-3.5 py-3">
          <CardLabel>What this recommends doing next</CardLabel>
          <div className="text-[13.5px] text-ink leading-snug mb-2.5">{proposed.title}</div>
          <Button size="sm" onClick={() => onFollowUp(proposed)}>
            <Plus size={13} /> Create the follow-up task
          </Button>
        </div>
      )}

      {task.status === 'review' && !reverifying && (
        <div className="flex items-center gap-2 mt-3.5">
          <Button variant="primary" onClick={() => act('approve')}>
            <Check size={13} /> Approve
          </Button>
          <Button onClick={() => act('reopen')}>
            <RotateCcw size={13} /> Send back
          </Button>
        </div>
      )}

      {detail.target !== 'video' && (
        <button
          onClick={() => onGoTo?.('runs', anchors.run(item.run.id))}
          className="mt-3.5 inline-flex items-center gap-1 text-[12px] text-muted hover:text-accent transition-colors"
        >
          See the code <ExternalLink size={11} />
        </button>
      )}
    </CardShell>
  );
}
