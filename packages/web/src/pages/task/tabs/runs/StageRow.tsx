import { useQueryClient } from '@tanstack/react-query';
import { RotateCcw } from 'lucide-react';
import { api, stripMarkers, type Run, type StageState } from '../../../../api';
import { Badge, MarkdownView, StatusDot, toastError, useToast } from '../../../../ui';
import { Transcript } from '../../Transcript';
import { anchors } from '../types';
import { CheckRounds } from './CheckRounds';
import { durationText } from './duration';
import { STATE_COLOR, stateWord } from '../../stageWords';
import { shownStatus } from './stageStatus';
import { Disclosure, TabLabel } from './parts';

// One stage of the chosen run, as the record rather than as the face: what it
// was, where it got to, which model did it, how many attempts it took, how long
// it ran, every round of checking, the transcript, and the one destructive
// thing a finished run allows - rewinding it to here.

// A stage in flight has not taken its attempts yet, it is on one of them, so it
// says which - "0 attempts" on a stage that is visibly working was the bug
// docs/task-tabs-plan.md records under the Chat tab, and the record must not
// repeat it. A stage that never started says nothing at all.
function attemptsText(stage: StageState, status: string): string | null {
  if (status === 'running' || status === 'waiting') return `attempt ${Math.max(1, stage.attempts)}`;
  if (stage.attempts > 0) return `${stage.attempts} attempt${stage.attempts === 1 ? '' : 's'}`;
  return null;
}

export function StageRow({
  run,
  stage,
  index,
  openTranscript,
}: {
  run: Run;
  stage: StageState;
  index: number;
  openTranscript: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const summary = stripMarkers(stage.summary).trim();
  const rounds = stage.rounds ?? [];
  const duration = durationText(stage.started_at, stage.finished_at);
  const status = shownStatus(stage, run.status);
  const attempts = attemptsText(stage, status);
  // Only on a run that has stopped: rewinding a live run would pull the worktree
  // out from under the agent holding it.
  const canRerun = !['running', 'waiting'].includes(run.status);

  // Downstream stages always come along, so the confirm names them: a Test that
  // passed against an implementation you are about to replace is a green tick
  // for code that will not exist.
  const rerunFrom = async () => {
    const willRerun = run.stages.slice(index).map(s => s.title);
    const [first, ...rest] = willRerun;
    const detail = rest.length
      ? `${first} will run again, and so will ${rest.join(', ')}, because their results were built on it.`
      : `${first} will run again.`;
    if (!confirm(`${detail}\n\nWork from earlier stages is kept, on the same branch.`)) return;
    try {
      await api.post(`/api/runs/${run.id}/rerun-from`, { stage_index: index });
      toast(`Rerunning from ${first}`);
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    }
  };

  return (
    <div data-anchor={anchors.stage(run.id, index)} className="bg-panel2 border border-bord rounded-xl px-4 py-3">
      <div className="flex items-center gap-2.5 flex-wrap">
        <StatusDot status={status} />
        <span className="text-[13.5px] font-semibold text-ink-strong">{stage.title}</span>
        <Badge color={STATE_COLOR[status]} soft={!!STATE_COLOR[status]}>
          {stateWord(status)}
        </Badge>
        {stage.model && (
          <Badge color="var(--yellow)" soft>
            {stage.model}
          </Badge>
        )}
        {attempts && <span className="text-[12px] text-faint">{attempts}</span>}
        {duration && <span className="text-[12px] text-faint">{duration}</span>}
        <span className="flex-1" />
        {canRerun && (
          <button
            type="button"
            onClick={() => void rerunFrom()}
            className="shrink-0 inline-flex items-center gap-1 h-6 text-[11px] font-semibold px-1.5 rounded-md text-faint hover:text-accent hover:bg-panel3 transition-colors"
          >
            <RotateCcw size={11} /> Rerun from here
          </button>
        )}
      </div>

      {summary && (
        <div className="text-[13px] text-muted mt-2">
          <MarkdownView text={summary} mode="preview" />
        </div>
      )}

      {rounds.length > 0 && (
        <div className="mt-3">
          <TabLabel>Checks</TabLabel>
          <CheckRounds rounds={rounds} />
        </div>
      )}

      <Disclosure label="Transcript" openWhen={openTranscript}>
        <Transcript runId={run.id} />
      </Disclosure>
    </div>
  );
}
