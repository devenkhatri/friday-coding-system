import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, RotateCcw } from 'lucide-react';
import { api, type Decision, type DecisionKind, type DecisionVerdict } from '../../../api';
import { Badge, Button, formatTaskId, timeAgo, toastError } from '../../../ui';

// docs/autopilot-plan.md, Chunk G3: one call the counter agent made in a person's
// place, shown where the person would have made it - which agent, what it
// decided, and why (folded under a toggle, since the verdict is what most
// readers want), with Reopen to take a settled gate, question or check back.

const KIND_LABEL: Record<DecisionKind, string> = {
  gate: 'Gate',
  question: 'Question',
  check: 'Check',
  merge: 'Merge',
  proposal: 'Proposal',
};

// The agent behind each kind, named the way Settings names it.
const AGENT_LABEL: Record<DecisionKind, string> = {
  gate: 'Gate agent',
  question: 'Gate agent',
  check: 'Gate agent',
  merge: 'Merge agent',
  proposal: 'Proposals agent',
};

const VERDICT: Record<DecisionVerdict, { label: string; color: string }> = {
  pending: { label: 'Deciding', color: 'var(--muted)' },
  approve: { label: 'Approved', color: 'var(--green)' },
  merge: { label: 'Merged', color: 'var(--green)' },
  answer: { label: 'Answered', color: 'var(--accent)' },
  guide: { label: 'Gave guidance', color: 'var(--accent)' },
  reject: { label: 'Sent back', color: 'var(--yellow)' },
  park: { label: 'Left for you', color: 'var(--yellow)' },
};

export function DecisionRow({
  d,
  taskId,
  task,
  prefix,
}: {
  d: Decision;
  // The task the URL of a reopen names: the task whose page this is.
  taskId: number;
  // Set on the feature page, where a row belongs to one of several tasks.
  task?: { number?: number; title: string };
  prefix: string | null;
}) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const verdict = VERDICT[d.verdict] ?? { label: d.verdict, color: 'var(--muted)' };

  const reopen = async () => {
    setBusy(true);
    try {
      await api.post(`/api/tasks/${taskId}/decisions/${d.id}/reopen`, {});
      setConfirming(false);
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="px-3.5 py-2.5 rounded-lg border border-bord bg-panel2">
      <div className="flex items-center gap-2 flex-wrap">
        <Badge color={verdict.color} soft>
          {verdict.label}
        </Badge>
        <span className="text-[12.5px] text-ink font-medium">
          {KIND_LABEL[d.kind] ?? d.kind}
          {d.stage_id && d.kind !== 'merge' && d.kind !== 'proposal' ? ` · ${d.stage_id}` : ''}
        </span>
        {task && (
          <span className="text-[12px] text-muted min-w-0 truncate">
            {formatTaskId(prefix, task.number, d.task_id)} {task.title}
          </span>
        )}
        {d.reopened_at && (
          <Badge color="var(--yellow)" soft title="A person took this back, so the question is theirs">
            Reopened
          </Badge>
        )}
        <span className="flex-1" />
        <span className="text-[11.5px] text-faint shrink-0">
          {AGENT_LABEL[d.kind] ?? 'Friday'}
          {d.cost_usd > 0 ? ` · $${d.cost_usd.toFixed(2)}` : ''} · {timeAgo(d.decided_at ?? d.created_at)}
        </span>
      </div>
      {(d.reasoning || d.answer) && (
        <button
          type="button"
          onClick={() => setOpen(o => !o)}
          aria-expanded={open}
          className="mt-1.5 inline-flex items-center gap-1 text-[12px] text-faint hover:text-ink transition-colors"
        >
          {open ? <ChevronDown size={12} /> : <ChevronRight size={12} />} Why
        </button>
      )}
      {open && (
        <div className="mt-1.5 space-y-1.5 text-[12.5px] leading-relaxed text-muted">
          {d.reasoning && <p className="whitespace-pre-line">{d.reasoning}</p>}
          {d.answer && (
            <p className="whitespace-pre-line">
              <span className="text-faint">Sent to the agent: </span>
              {d.answer}
            </p>
          )}
        </div>
      )}
      {d.reopenable && (
        <div className="flex items-center justify-end gap-2 mt-2">
          {confirming ? (
            <>
              <span className="text-[12px] text-muted mr-auto">
                The stage runs again and the question comes to you. Reopen it?
              </span>
              <Button size="sm" onClick={() => setConfirming(false)} disabled={busy}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" onClick={() => void reopen()} disabled={busy}>
                Reopen
              </Button>
            </>
          ) : (
            <>
              {d.run_active && (
                <span className="text-[12px] text-muted mr-auto">
                  Stop this run before reopening: the decision was made on a run that is still going.
                </span>
              )}
              <Button size="sm" variant="ghost" onClick={() => setConfirming(true)} disabled={!!d.run_active}>
                <RotateCcw size={11} /> Reopen
              </Button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
