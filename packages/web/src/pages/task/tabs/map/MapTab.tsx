import { useState } from 'react';
import { NodeMap } from '../../../../components/nodeMap/NodeMap';
import { useNow } from '../../hooks';
import type { TabProps } from '../types';
import { runIsLive } from '../runs/duration';
import { TabLabel } from '../runs/parts';
import { RunSelector } from '../runs/RunSelector';
import { pickRun } from '../runs/runOrder';
import { StageRow } from '../runs/StageRow';
import { defaultKey, runMap, stageIndexOf } from './runMap';

// The Runs tab's record drawn as a map (task #142): the run, its stages in the
// order they ran and each stage's check rounds, one card each, joined by lines
// that show what belongs to what. Clicking a card opens that stage's record
// underneath - the same StageRow the Runs tab lists - so the map is a way in,
// never a second copy of the detail.

export function MapTab({ data, project }: TabProps) {
  const { runs, activeRun } = data;
  const [pickedId, setPickedId] = useState<number | null>(null);
  // Remembered with the run it was made on, so picking another run opens that
  // run on its own current stage rather than on an index it may not have.
  const [picked, setPicked] = useState<{ runId: number; key: string } | null>(null);

  const run = pickRun(runs, pickedId, activeRun?.id ?? null);
  useNow(run && runIsLive(run) ? 1000 : null);

  if (!run)
    return (
      <div className="text-[13px] text-faint">
        No runs yet. Start one and its stages and check rounds will be drawn here.
      </div>
    );

  const selectedKey = picked?.runId === run.id ? picked.key : defaultKey(run);
  const stageIndex = stageIndexOf(selectedKey);
  const stage = stageIndex != null ? run.stages[stageIndex] : undefined;

  return (
    <div className="space-y-5">
      {runs.length > 1 && (
        <section>
          <TabLabel>{`${runs.length} runs`}</TabLabel>
          <RunSelector data={data} project={project} selectedId={run.id} onSelect={setPickedId} />
        </section>
      )}

      <section>
        <TabLabel right={<span className="text-[12px] text-faint">click a stage for its details</span>}>Map</TabLabel>
        <NodeMap
          root={runMap(run)}
          selectedKey={selectedKey}
          onSelect={key => setPicked({ runId: run.id, key })}
          label={`Map of run ${run.run_number}`}
        />
      </section>

      {stage && stageIndex != null && (
        <section>
          <TabLabel>Stage</TabLabel>
          <StageRow key={stage.id} run={run} stage={stage} index={stageIndex} openTranscript={false} />
        </section>
      )}
    </div>
  );
}
