import { useQueryClient } from '@tanstack/react-query';
import { RotateCcw } from 'lucide-react';
import { api, type RoundState, type StageState } from '../../../api';
import { Badge, StatusDot, toastError, useToast } from '../../../ui';
import { Transcript } from '../Transcript';
import { CardLabel } from './parts';
import type { StageItem } from './types';

// The technical record of one step: which model did it, how many attempts it
// took, every round of checking it went through with the findings that sent it
// back, the monospace transcript, and the one destructive thing you can do to a
// finished run - rewind it to here.
//
// Step 6 of docs/task-tabs-plan.md moved this off the Chat card for a step that
// has finished (it lives on the Runs tab now, in full) and deleted this file's
// own disclosure wrapper along with it - StageRecord below is all that is left,
// and PlanCard is its only caller, folding it into the one disclosure the plan
// card already has rather than opening a second.

// The runner's own `attempts` field counts failed attempts only (see
// services/runner/stage.ts's comment on the column): a stage still on its
// first try, or one that succeeded without ever failing, has never
// incremented it. Reading that raw number as "how many attempts" is the "0
// attempts" bug seen on the live instance - a step that is still working
// shows the attempt it is on (one more than the failures so far), and a
// finished step shows how many it actually took: every failure plus, only for
// a stage that got there, the try that succeeded.
function attemptsLabel(stage: StageState): string {
  if (stage.status === 'done') {
    const count = stage.attempts + 1;
    return `${count} attempt${count === 1 ? '' : 's'}`;
  }
  if (stage.status === 'failed') {
    return `${stage.attempts} attempt${stage.attempts === 1 ? '' : 's'}`;
  }
  return `attempt ${stage.attempts + 1}`;
}

function Rounds({ rounds }: { rounds: RoundState[] }) {
  return (
    <div className="space-y-1.5">
      {rounds.map((r, j) => (
        <div key={j} className="ml-[7px] pl-3.5 border-l border-bord">
          <div className="flex items-center gap-2.5">
            <StatusDot status={r.verdict === 'pass' ? 'done' : r.verdict === 'fail' ? 'failed' : 'pending'} />
            <span className="text-[12.5px] text-muted w-[104px] shrink-0">
              round {r.round} · {r.kind}
            </span>
            <Badge
              color={r.verdict === 'pass' ? 'var(--green)' : r.verdict === 'fail' ? 'var(--red)' : 'var(--faint)'}
              soft
            >
              {r.verdict}
            </Badge>
            <span className="text-[12px] text-faint truncate" title={r.summary}>
              {r.summary.split('\n')[0]}
            </span>
          </div>
          {r.findings?.length ? (
            <ul className="mt-1 ml-[26px] space-y-0.5 text-[12px] text-muted list-disc pl-4">
              {r.findings.map((f, k) => (
                <li key={k}>
                  <span className="font-mono text-[11px] text-faint">
                    {f.file}
                    {f.line != null ? `:${f.line}` : ''}
                  </span>
                  {f.file ? ' - ' : ''}
                  {f.issue}
                  {f.expected ? <span className="text-faint"> Expected: {f.expected}</span> : null}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ))}
    </div>
  );
}

// The record itself, without a disclosure of its own: the step card wraps it in
// one below, and the Plan card folds it into the single disclosure it already
// has rather than making a reader open two.
export function StageRecord({ item }: { item: StageItem }) {
  const qc = useQueryClient();
  const toast = useToast();
  const { run, stage, stageIndex } = item;
  // Only on a run that has stopped: rewinding a live run would pull the worktree
  // out from under the agent holding it.
  const canRerun = !['running', 'waiting'].includes(run.status);
  const rounds = stage.rounds ?? [];

  // Downstream steps always come along, so the confirm names them: a Test that
  // passed against an implementation you are about to replace is a green tick
  // for code that will not exist.
  const rerunFrom = async () => {
    const willRerun = run.stages.slice(stageIndex).map(s => s.title);
    const [first, ...rest] = willRerun;
    const detail = rest.length
      ? `${first} will run again, and so will ${rest.join(', ')}, because their results were built on it.`
      : `${first} will run again.`;
    if (!confirm(`${detail}\n\nWork from earlier stages is kept, on the same branch.`)) return;
    try {
      await api.post(`/api/runs/${run.id}/rerun-from`, { stage_index: stageIndex });
      toast(`Rerunning from ${first}`);
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    }
  };

  return (
    <>
      <div className="flex items-center gap-2.5 flex-wrap text-[12px] text-faint">
        {stage.model && (
          <Badge color="var(--yellow)" soft>
            {stage.model}
          </Badge>
        )}
        <span>{attemptsLabel(stage)}</span>
        <span className="flex-1" />
        {canRerun && (
          <button
            onClick={() => void rerunFrom()}
            className="shrink-0 inline-flex items-center gap-1 h-6 text-[11px] font-semibold px-1.5 rounded-md text-faint hover:text-accent hover:bg-panel3 transition-colors"
          >
            <RotateCcw size={11} /> Rerun from here
          </button>
        )}
      </div>
      {rounds.length > 0 && (
        <div>
          <CardLabel>Checks</CardLabel>
          <Rounds rounds={rounds} />
        </div>
      )}
      <div>
        <CardLabel>Transcript</CardLabel>
        <Transcript runId={run.id} />
      </div>
    </>
  );
}
