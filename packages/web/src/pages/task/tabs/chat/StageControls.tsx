import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Play, RotateCcw, SkipForward, Square } from 'lucide-react';
import { api, type Run, type StageState } from '../../../../api';
import { toastError } from '../../../../ui';

// One line of small buttons for the selected stage's box (docs/task-chat-plan.md,
// "The stage controls"): stop it, skip it, resume it, or rewind the run to
// rerun it - each shown only when the stage is actually in the state that
// makes it apply. Styled after StageRow.tsx's "Rerun from here", the Runs
// tab's one destructive action on a finished run, so a button here reads the
// same as it does there.

type Action = 'stop' | 'skip' | 'resume' | 'rerun';

// Sized to sit on the stage strip's row, beside the tabs they act on, and left
// borderless so an action never reads as one more tab.
const BUTTON_CLASS =
  'shrink-0 inline-flex items-center gap-1.5 h-8 text-[12px] font-medium px-2.5 rounded-lg text-muted hover:text-ink hover:bg-panel2 transition-colors disabled:opacity-50 disabled:pointer-events-none';

export function StageControls({
  run,
  stage,
  onActed,
}: {
  run: Run;
  stage: StageState;
  // Called after any action succeeds, so the page can react - e.g. move the
  // selection off a stage that no longer exists in the shape it did.
  onActed?: () => void;
}) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState<Action | null>(null);

  // A lead run's stages are not its own to stop, skip or resume: lead.ts marks
  // every stage of a repository block 'running' on the lead while the child
  // runs beside it do the actual work, so all three would kill nothing, park a
  // lead whose children carry on regardless, and leave the task waiting. Each
  // repository run has its own Chat tab, which is where those controls bite.
  // Rerun is a whole-run operation either way, so the lead keeps it.
  const isLead = run.scope === 'project';
  const canStop = !isLead && stage.status === 'running';
  const canSkip = !isLead && ['pending', 'running', 'stopped'].includes(stage.status);
  const canResume = !isLead && stage.status === 'stopped';
  // Rerunning rewinds the run to this stage, and the server takes that whenever
  // nothing is actually driving the run - a stopped stage and a gate both park
  // a run as 'waiting' rather than ending it, and both are exactly when a
  // person reaches for Rerun (runner/lifecycle.ts's rerunFromStage). So what
  // rules it out is a stage of this run still in flight, not the run's status.
  const canRerun =
    ['done', 'failed', 'stopped', 'skipped'].includes(stage.status) && !run.stages.some(s => s.status === 'running');

  if (!canStop && !canSkip && !canResume && !canRerun) return null;

  const act = async (action: Action, request: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(action);
    try {
      await request();
      void qc.invalidateQueries();
      onActed?.();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(null);
    }
  };

  const stop = () => void act('stop', () => api.post(`/api/runs/${run.id}/stages/${stage.id}/stop`));

  const skip = () => {
    // Only a stage that is actually in flight loses anything by being skipped -
    // a pending or already-stopped one has nothing running to interrupt.
    if (stage.status === 'running' && !confirm(`Skip "${stage.title}" while it is still running?`)) return;
    void act('skip', () => api.post(`/api/runs/${run.id}/stages/${stage.id}/skip`));
  };

  const resume = () => void act('resume', () => api.post(`/api/runs/${run.id}/stages/${stage.id}/resume`));

  const rerun = () => {
    // The exact request StageRow.tsx's "Rerun from here" sends today, so a
    // rerun started from the Chat tab behaves identically to one started from
    // the Runs tab - including the confirm: downstream stages always come
    // along, so a Test that passed against an implementation about to be
    // replaced is a green tick for code that will not exist. Same wording
    // pattern as StageRow.tsx's rerunFrom, so the two read as one feature.
    const stage_index = run.stages.findIndex(s => s.id === stage.id);
    const willRerun = run.stages.slice(stage_index).map(s => s.title);
    const [first, ...rest] = willRerun;
    const detail = rest.length
      ? `${first} will run again, and so will ${rest.join(', ')}, because their results were built on it.`
      : `${first} will run again.`;
    if (!confirm(`${detail}\n\nWork from earlier stages is kept, on the same branch.`)) return;
    void act('rerun', () => api.post(`/api/runs/${run.id}/rerun-from`, { stage_index }));
  };

  return (
    <div className="flex items-center gap-2">
      {/* "Stop stage", not "Stop": the header's own Stop a few pixels away
          cancels the whole run, and the two must not read alike. */}
      {canStop && (
        <button type="button" onClick={stop} disabled={busy !== null} aria-label="Stop stage" className={BUTTON_CLASS}>
          <Square size={12} /> {busy === 'stop' ? 'Stopping...' : 'Stop stage'}
        </button>
      )}
      {canSkip && (
        <button type="button" onClick={skip} disabled={busy !== null} className={BUTTON_CLASS}>
          <SkipForward size={12} /> {busy === 'skip' ? 'Skipping...' : 'Skip'}
        </button>
      )}
      {canResume && (
        <button type="button" onClick={resume} disabled={busy !== null} className={BUTTON_CLASS}>
          <Play size={12} /> {busy === 'resume' ? 'Resuming...' : 'Resume'}
        </button>
      )}
      {canRerun && (
        <button type="button" onClick={rerun} disabled={busy !== null} className={BUTTON_CLASS}>
          <RotateCcw size={12} /> {busy === 'rerun' ? 'Rerunning...' : 'Rerun'}
        </button>
      )}
    </div>
  );
}
