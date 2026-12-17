import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { RotateCcw, Clapperboard } from 'lucide-react';
import { api, type Task, type WorkflowTarget } from '../../../../api';
import { Button, timeAgo, toastError, useToast } from '../../../../ui';
import { useGenerateEvidence } from '../../hooks';
import { LiveFrame } from '../../LiveFrame';

// The one place a person asks for a recording. Both endpoints are task-scoped
// (there is one branch to record, not one per run), so this renders once at the
// top of the tab, above every run's group. Asking for a change is not done here:
// the box on the Chat tab is the one place a person types to Friday
// (docs/task-tabs-plan.md, "Decisions"), and a quick change asked there
// re-records the flows on its own.
//
// Which action is offered depends on where the task stands. While the work is
// still moving, "Re-verify" is the honest name for it: the branch has flows, and
// the question is whether they still pass. Once the task is done, the person is
// no longer verifying a change - they want proof of it - and a done task is
// exactly the one that might never have had a flow recorded at all, which
// Re-verify refuses. So "Generate evidence" takes its place there and covers
// both cases behind one press (services/generateEvidence.ts).
export function EvidenceBar({
  task,
  reverify,
  liveRunId,
  target = 'code',
}: {
  task: Task;
  reverify: { running: boolean; started_at: string | null } | null;
  // The run whose live frame to show while a recording is in progress.
  liveRunId: number | null;
  target?: WorkflowTarget;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const generate = useGenerateEvidence(task.id);
  const running = ['running', 'waiting'].includes(task.status);
  const recording = !!reverify?.running;
  const done = task.status === 'done';

  const reverifyNow = async () => {
    setBusy(true);
    try {
      await api.post(`/api/tasks/${task.id}/reverify`);
      toast('Re-verifying: the flows are being recorded against the current build');
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  // Both actions drive the same worktree, so both are held back by anything
  // already driving it: a live run, or a re-verify already recording.
  const blocked = busy || generate.busy || recording || running;

  // Re-verify and Generate evidence are flow concepts: a video task has no
  // flows to record, and a follow-up is the way to a new cut.
  if (target === 'video') return null;

  return (
    <div className="rounded-xl border border-bord bg-panel2 p-3 space-y-2.5">
      {recording && liveRunId != null && <LiveFrame runId={liveRunId} />}
      <div className="flex items-center gap-2 flex-wrap">
        {done ? (
          <Button size="sm" onClick={() => void generate.run()} disabled={blocked}>
            <Clapperboard size={12} /> Generate evidence
          </Button>
        ) : (
          <Button size="sm" onClick={() => void reverifyNow()} disabled={blocked}>
            <RotateCcw size={12} className={recording ? 'animate-spin' : ''} />{' '}
            {recording ? 'Re-verifying...' : 'Re-verify'}
          </Button>
        )}
        <span className="text-[12px] text-faint">
          {recording
            ? `Recording the flows against the current build since ${timeAgo(reverify?.started_at ?? '')}.`
            : running
              ? 'Available once the current run finishes.'
              : done
                ? "Records a flow for this task and attaches it here. The branch's own flows are re-recorded when it has them; otherwise an agent writes the first one."
                : "Records the branch's flows again against the current build. No agent, a minute or two."}
        </span>
      </div>
    </div>
  );
}
