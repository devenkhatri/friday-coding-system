import type { RoundState, Run } from '../../../../api';
import type { MapNodeData } from '../../../../components/nodeMap/NodeMap';
import { stateWord } from '../../stageWords';
import { durationText } from '../runs/duration';
import { shownStatus } from '../runs/stageStatus';

// A run as the Map tab draws it: the run at the root, its stages in the order
// the workflow ran them, and each checked stage's rounds hanging off it. These
// are the only pieces a Friday run really breaks into - a stage's attempts are
// retries of the same node, so they stay a count in the stage's detail rather
// than inventing children the runner never had. Tokens are not shown: the
// runner records a run's dollar cost, not per-stage token use.

const RUN_KEY = 'run';
const stageKey = (i: number) => `stage:${i}`;
const roundKey = (i: number, j: number) => `round:${i}:${j}`;

// A round's verdict said in the dot's own vocabulary.
function roundStatus(r: RoundState): string {
  if (r.verdict === 'pass') return 'done';
  if (r.verdict === 'fail') return 'failed';
  return 'pending';
}

const joined = (parts: (string | null | undefined)[]) => parts.filter(Boolean).join(' · ');

export function runMap(run: Run): MapNodeData {
  return {
    key: RUN_KEY,
    title: `Run ${run.run_number} · ${run.workflow_name}`,
    status: run.status,
    meta: joined([
      stateWord(run.status),
      durationText(run.started_at, run.finished_at),
      `$${(run.cost_usd ?? 0).toFixed(2)}`,
    ]),
    selectable: false,
    children: run.stages.map((stage, i) => {
      const status = shownStatus(stage, run.status);
      return {
        key: stageKey(i),
        index: i + 1,
        title: stage.title,
        status,
        meta: joined([stateWord(status), durationText(stage.started_at, stage.finished_at), stage.model]),
        children: (stage.rounds ?? []).map((r, j) => ({
          key: roundKey(i, j),
          title: `Round ${r.round} · ${r.kind}`,
          status: roundStatus(r),
          meta: joined([r.verdict, durationText(r.started_at, r.finished_at), r.summary.split('\n')[0]]),
        })),
      };
    }),
  };
}

// Which stage a node belongs to: the stage itself, or the stage a round was
// checking. Null for the run.
export function stageIndexOf(key: string | null): number | null {
  const m = /^(?:stage|round):(\d+)/.exec(key ?? '');
  return m ? Number(m[1]) : null;
}

// The node a run opens on: the stage it is at, which for a finished run is its
// last one.
export function defaultKey(run: Run): string | null {
  if (run.stages.length === 0) return null;
  return stageKey(Math.min(Math.max(0, run.stage_index), run.stages.length - 1));
}
