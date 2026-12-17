import type { Run } from '../../../../api';
import { StageRow } from './StageRow';

// Every stage of the chosen run, in the order the workflow ran them - including
// the ones that never started, because "what did this run not get to" is part of
// the record a person opens this tab for.

export function StageList({ run, openStageIndex }: { run: Run; openStageIndex: number | null }) {
  return (
    <div className="space-y-1.5">
      {run.stages.map((stage, i) => (
        <StageRow key={stage.id} run={run} stage={stage} index={i} openTranscript={openStageIndex === i} />
      ))}
    </div>
  );
}
