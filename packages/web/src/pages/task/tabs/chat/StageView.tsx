import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown } from 'lucide-react';
import type { Run, StageState } from '../../../../api';
import { scrollToKey, useFollowTail, useRunEvents, type TaskAt } from '../../hooks';
import { buildThread } from '../../thread/buildThread';
import { EvidenceBlock } from '../../thread/evidence';
import { PlanCard } from '../../thread/PlanCard';
import { OpenQuestion } from '../../thread/QuestionBlock';
import { ReviewCard } from '../../thread/ReviewCard';
import type { ReviewItem, StageItem } from '../../thread/types';
import type { TabProps } from '../types';
import { TaskComposer } from '../../composer/TaskComposer';
import { blockedReason, boxHidden, boxIsFollowUp } from './boxBlocked';
import { StageBox } from './StageBox';
import { StageChat } from './StageChat';
import { StageControls } from './StageControls';
import { StageStrip } from './StageStrip';

// The Chat tab once a task has a run: one chat per stage of the workflow
// (docs/task-chat-plan.md). The strip picks the stage, the controls act on it,
// the chat shows that stage's slice of the run's stream, and the box sends to
// it. The plan gate sits at the bottom of the Plan tab and the review card at
// the bottom of the last stage, the same cards the thread drew before.

// Which stage the tab opens on: the one running or waiting, a stopped one
// (it waits on the reader just the same), else a finished run's last stage
// and a run that has not started its first.
function defaultStage(stages: StageState[], gateStageId: string | null = null): string {
  const live = stages.find(s => s.status === 'running' || s.status === 'waiting' || s.status === 'stopped');
  if (live) return live.id;
  // A finished stage whose gate still waits on the reader (a human-gated plan or
  // storyboard): its review card lives on that stage, not on the next pending one.
  if (gateStageId && stages.some(s => s.id === gateStageId)) return gateStageId;
  const last = stages[stages.length - 1];
  if (last && stages.every(s => s.status !== 'pending')) return last.id;
  const next = stages.find(s => s.status === 'pending');
  return next?.id ?? stages[0]?.id ?? '';
}

export function StageView({
  data,
  finish,
  goTo,
  onFollowUp,
  initialAt,
}: Pick<TabProps, 'data' | 'finish' | 'goTo' | 'onFollowUp'> & { initialAt?: TaskAt }) {
  // Newest first, the order the strip's run picker lists them in; the active
  // run is the one to show, else the latest.
  const runs = useMemo(() => [...data.runs].sort((a, b) => b.id - a.id), [data.runs]);
  const followRunId = data.activeRun?.id ?? runs[0]?.id ?? 0;
  const [runId, setRunId] = useState(followRunId);
  // A run that starts while the tab is open takes over the view, the same as
  // it would if the tab were opened fresh.
  useEffect(() => setRunId(followRunId), [followRunId]);
  const run: Run = runs.find(r => r.id === runId) ?? runs[0];
  const stages = run.stages;

  // The selected stage follows the run's progress until the reader picks one
  // by hand, and picks up following again when the run changes.
  const [pinned, setPinned] = useState<string | null>(null);
  useEffect(() => setPinned(null), [run.id]);
  const events = useRunEvents(run.id);
  const items = useMemo(() => buildThread(data, events), [data, events]);
  const stageItems = useMemo(
    () => items.filter((i): i is StageItem => i.kind === 'stage' && i.run.id === run.id),
    [items, run.id],
  );
  const planStage = stageItems.find(i => i.isPlan)?.stage.id ?? null;
  const waitingGateStage =
    stageItems.find(i => i.questions.some(q => q.kind === 'gate' && q.answer == null))?.stage.id ?? null;
  const stageId = useMemo(() => {
    if (pinned && stages.some(s => s.id === pinned)) return pinned;
    if (initialAt === 'plan' && planStage) return planStage;
    if (initialAt === 'review') return stages[stages.length - 1]?.id ?? '';
    return defaultStage(stages, waitingGateStage);
  }, [pinned, stages, initialAt, planStage, waitingGateStage]);
  const stageIndex = Math.max(
    0,
    stages.findIndex(s => s.id === stageId),
  );
  const stage = stages[stageIndex];

  // The cards a stage tab ends with: the plan gate on the plan stage, the
  // review card on the last stage.
  const stageItem = stageItems.find(i => i.stage.id === stageId) ?? null;
  const reviewItem =
    stageIndex === stages.length - 1
      ? (items.find((i): i is ReviewItem => i.kind === 'review' && i.run.id === run.id) ?? null)
      : null;
  const openQuestion = stageItem?.openQuestion ?? null;
  const gates = stageItem ? stageItem.questions.filter(q => q.kind === 'gate') : [];
  const deciding = new Set(
    (data.decisions ?? []).filter(d => d.verdict === 'pending' && d.question_id != null).map(d => d.question_id),
  );

  const tail = useFollowTail(`${run.id}:${stageId}:${events.length}`, initialAt !== 'plan' && initialAt !== 'review');

  // A ?at= deep link lands on its card once, after the thread has rendered.
  const jumped = useRef<string | null>(null);
  useEffect(() => {
    if (!initialAt || initialAt === 'composer') return;
    const token = `${data.task.id}:${initialAt}`;
    if (jumped.current === token) return;
    if (initialAt === 'plan' && stageItem?.isPlan && gates.length > 0) {
      jumped.current = token;
      scrollToKey(stageItem.key);
    }
    if (initialAt === 'review' && reviewItem) {
      jumped.current = token;
      scrollToKey(reviewItem.key);
    }
  }, [data.task.id, initialAt, stageItem, reviewItem, gates.length]);

  // A video's stage chat ends with the cut itself - the player and the scene
  // strip - above the card that asks about it, so the person reads what they are
  // about to approve without leaving the chat (docs/video-plan.md, "The task
  // page"). Read off the task rather than the stage's thread item, since a
  // follow-up's revise stage has no item of its own. Only sets that carry a
  // recording; a storyboard's own notes stay on the Cuts tab.
  const stageCuts =
    data.target === 'video' && stage
      ? (data.evidence_sets ?? []).filter(
          set => set.run_id === run.id && set.stage_id === stage.id && set.video_attachment_id != null,
        )
      : [];
  const latestCut = stageCuts.length ? stageCuts.reduce((a, b) => (b.id > a.id ? b : a)) : null;

  const footer = (
    <>
      {latestCut && (
        <div id={`thread-stage-${run.id}-${stage.id}-cuts`} className="mt-4">
          <EvidenceBlock
            detail={data}
            sets={[latestCut]}
            evidence={(data.attachments ?? []).filter(a => a.kind === 'evidence' && a.run_id === run.id)}
          />
        </div>
      )}
      {stageItem?.isPlan && gates.length > 0 && (
        <div id={`thread-${stageItem.key}`} className="mt-4">
          <PlanCard
            item={stageItem}
            gates={gates}
            onActed={tail.toBottom}
            deciding={stageItem.openQuestion != null && deciding.has(stageItem.openQuestion.id)}
          />
        </div>
      )}
      {/* Every other open question on the step - the agent's own, a failure, a
          check, a proposal, a gate that is not the plan's - is
          answered here; the plan gate above is the only one with a card of
          its own. The header's Answer button scrolls to this id. */}
      {openQuestion && !(stageItem?.isPlan && openQuestion.kind === 'gate' && gates.length > 0) && (
        <div id={`thread-${stageItem?.key}`} className="mt-4">
          <OpenQuestion q={openQuestion} onActed={tail.toBottom} deciding={deciding.has(openQuestion.id)} />
        </div>
      )}
      {reviewItem && (
        <div id={`thread-${reviewItem.key}`} className="mt-4">
          <ReviewCard
            item={reviewItem}
            detail={data}
            finish={finish}
            onActed={tail.toBottom}
            onGoTo={goTo}
            onFollowUp={onFollowUp}
          />
        </div>
      )}
    </>
  );

  // When the box cannot take a message, and why - every rule in one pure place
  // (boxBlocked.ts), since each of them mirrors one the server enforces.
  const blocked = blockedReason({
    taskStatus: data.task.status,
    runStatus: run.status,
    stageStatus: stage?.status,
    openQuestionKind: openQuestion?.kind ?? null,
  });

  if (!stage) return null;
  return (
    <>
      <StageStrip
        runs={runs}
        selectedRunId={run.id}
        onSelectRun={id => {
          setRunId(id);
          setPinned(null);
        }}
        stages={stages}
        selectedStageId={stageId}
        onSelectStage={setPinned}
        trailing={<StageControls run={run} stage={stage} />}
      />
      <div className="relative flex-1 min-h-0">
        <div
          ref={tail.ref}
          onScroll={tail.onScroll}
          data-assistant-scroll="Task"
          className={`h-full overflow-y-auto scroll-pt-5 px-6 pt-5 pb-6 ${
            // With no box under it the thread ends at the page edge, where the
            // assistant's button sits on a phone.
            boxHidden(data.task.status, data.target) ? 'max-sm:pb-24' : ''
          }`}
        >
          <StageChat runId={run.id} stageId={stageId} events={events} footer={footer} />
        </div>
        {!tail.following && tail.hasNew && (
          <button
            onClick={tail.toBottom}
            className="absolute bottom-3 left-1/2 -translate-x-1/2 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-bord bg-panel shadow text-[12.5px] text-ink hover:border-bord2 transition-colors"
          >
            <ArrowDown size={13} /> Jump to the latest
          </button>
        )}
      </div>
      {!boxHidden(data.task.status, data.target) && (
        <div data-task-box className="shrink-0 border-t border-bord bg-panel px-6 pt-3 pb-2.5">
          <div className="max-w-[min(100%,1400px)] mx-auto">
            {boxIsFollowUp(data.task.status) ? (
              <TaskComposer detail={data} autoFocus={initialAt === 'composer'} onSent={tail.toBottom} />
            ) : (
              <StageBox
                key={`${run.id}:${stageId}`}
                run={run}
                stage={stage}
                laterStageTitles={stages.slice(stageIndex + 1).map(s => s.title)}
                blocked={blocked}
                autoFocus={initialAt === 'composer'}
                onSent={tail.toBottom}
              />
            )}
          </div>
        </div>
      )}
    </>
  );
}
