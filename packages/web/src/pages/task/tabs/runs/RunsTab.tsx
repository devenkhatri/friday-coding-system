import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ExternalLink, RotateCcw } from 'lucide-react';
import type { Run } from '../../../../api';
import { Button } from '../../../../ui';
import { useNow } from '../../hooks';
import { DiffView } from '../../Transcript';
import type { TabProps } from '../types';
import { LaunchBox } from './LaunchBox';
import { RunSelector } from './RunSelector';
import { pickRun } from './runOrder';
import { StageList } from './StageList';
import { runIsLive } from './duration';
import { TabLabel } from './parts';

// The record of the work itself (docs/task-tabs-plan.md, "Runs tab"): every run
// the task has had, and for the one a person picks, every stage with its state,
// its model, its attempts, how long it took, the rounds it was checked over and
// the transcript underneath. The Chat tab is where the work is driven; this is
// where it is read back.

// Where a deep link from a Chat card points: a run, or one stage of one.
interface ParsedAnchor {
  runId: number;
  stageIndex: number | null;
}

function parseAnchor(anchor: string | null): ParsedAnchor | null {
  if (!anchor) return null;
  const [kind, a, b] = anchor.split(':');
  const runId = Number(a);
  if (!Number.isFinite(runId)) return null;
  if (kind === 'run') return { runId, stageIndex: null };
  if (kind === 'stage') {
    const stageIndex = Number(b);
    return { runId, stageIndex: Number.isFinite(stageIndex) ? stageIndex : null };
  }
  return null;
}

export function RunsTab({ data, project, start, starting, finish, anchor }: TabProps) {
  const { task, runs, activeRun } = data;
  const parsed = useMemo(() => parseAnchor(anchor), [anchor]);
  // The run in flight, or failing that the newest one, unless a deep link asked
  // for a particular one before the tab ever rendered.
  const [pickedId, setPickedId] = useState<number | null>(parsed?.runId ?? null);
  const [openStageIndex, setOpenStageIndex] = useState<number | null>(parsed?.stageIndex ?? null);

  const run = useMemo<Run | null>(() => pickRun(runs, pickedId, activeRun?.id ?? null), [runs, pickedId, activeRun]);

  // A run or a stage that has not finished is measured against the clock, so the
  // tab ticks while one is open and sits still the rest of the time.
  useNow(run && runIsLive(run) ? 1000 : null);

  // The scroll a deep link asks for, done once per anchor. The element may not
  // exist on the render that first sees the anchor - selecting another run has
  // to land first - so the effect re-runs on the selection and only marks the
  // anchor handled once it actually found something to scroll to.
  const scrolled = useRef<string | null>(null);
  useEffect(() => {
    if (!anchor || !parsed || scrolled.current === anchor) return;
    setPickedId(parsed.runId);
    setOpenStageIndex(parsed.stageIndex);
    const el = document.querySelector(`[data-anchor="${anchor}"]`);
    if (!el) return;
    scrolled.current = anchor;
    el.scrollIntoView({ block: 'start', behavior: 'smooth' });
  }, [anchor, parsed, run]);

  // A finished task launches from here too: the workflow runs again on the
  // branch it already built, which is what "run it again" means for work that is
  // done. Never while something of this task's is already running.
  const canStart = !activeRun && ['backlog', 'ready', 'done'].includes(task.status);
  const inReview = task.status === 'review';

  return (
    <div className="space-y-5">
      {canStart && <LaunchBox data={data} project={project} start={start} starting={starting} />}

      {runs.length === 0 ? (
        <div className="text-[13px] text-faint">
          No runs yet. Start one and every stage, check and transcript will be recorded here.
        </div>
      ) : (
        <>
          <section>
            <TabLabel>{runs.length === 1 ? 'Run' : `${runs.length} runs`}</TabLabel>
            <RunSelector data={data} project={project} selectedId={run?.id ?? null} onSelect={setPickedId} />
          </section>

          {run && (
            <>
              <section>
                <TabLabel
                  right={
                    run.pr_url && (
                      <a
                        href={run.pr_url}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-[12px] text-accent hover:underline"
                      >
                        Open PR <ExternalLink size={11} />
                      </a>
                    )
                  }
                >
                  Stages
                </TabLabel>
                <StageList run={run} openStageIndex={openStageIndex} />
              </section>

              <section>
                <TabLabel>Changes</TabLabel>
                <DiffView runId={run.id} />
              </section>

              {inReview && (
                <div className="flex gap-2 justify-end">
                  <Button variant="primary" onClick={() => void finish('approve')}>
                    <Check size={13} /> Approve, mark done
                  </Button>
                  <Button onClick={() => void finish('reopen')}>
                    <RotateCcw size={13} /> Send back
                  </Button>
                </div>
              )}
            </>
          )}
        </>
      )}
    </div>
  );
}
