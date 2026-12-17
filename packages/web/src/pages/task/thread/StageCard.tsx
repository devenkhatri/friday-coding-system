import { ExternalLink } from 'lucide-react';
import { stripMarkers } from '../../../api';
import { MarkdownView } from '../../../ui';
import { LiveFrame } from '../LiveFrame';
import { durationText } from '../tabs/runs/duration';
import { anchors, type TabId } from '../tabs/types';
import { ActivityLine, CardShell, StepHeader } from './parts';
import { AnsweredQuestions, OpenQuestion } from './QuestionBlock';
import type { StageItem } from './types';

// One step of the work, as the person who asked for it reads it
// (docs/task-page-plan.md, "The thread"): what it is, where it got to, and - in
// one sentence - what it did or is doing.
//
// A step that has finished is the record's job now, not the chat's
// (docs/task-tabs-plan.md, "Chat tab"): the transcript, the model, the check
// rounds and Rerun from here all moved to the Runs tab, so this card shrinks to
// what a person skimming the chat still wants - what it was, how it went, how
// long it took, and a link to the rest. A step still working keeps the full
// face it always had: that is the one place a person watches Friday work.
//
// The plan step is not this card; it is PlanCard, which asks in the plan's own
// terms and keeps its record in full. ThreadView routes between them.

// What a step that stopped badly has to say, in the words it actually recorded:
// its own summary first, the run's error only when the step kept nothing.
function failureText(item: StageItem): string {
  const summary = stripMarkers(item.stage.summary).trim();
  if (summary) return summary;
  return item.run.error ?? 'The step stopped without saying why.';
}

export function StageCard({
  item,
  onActed,
  onGoTo,
  deciding = false,
}: {
  item: StageItem;
  onActed?: () => void;
  // Opens the Runs tab at this step's record. Optional so a caller that has
  // not wired up the tab shell yet (every current test) still compiles; the
  // link itself simply does nothing until one is passed.
  onGoTo?: (tab: TabId, anchor?: string) => void;
  // Task #122: the open question on this step is the counter agent's to
  // answer right now (a pending decision names it). ThreadView works it out
  // from the task's decisions; the card only says so.
  deciding?: boolean;
}) {
  const { stage } = item;
  const summary = stripMarkers(stage.summary).trim();
  const failed = stage.status === 'failed';
  const finished = stage.status === 'done' || failed;
  const duration = durationText(stage.started_at, stage.finished_at);
  // The gate belongs to the Plan card; everything else a step can ask - a
  // failure to retry, a check to settle, a question of the agent's own - is
  // answered right here.
  const open = item.openQuestion && item.openQuestion.kind !== 'gate' ? item.openQuestion : null;

  return (
    <CardShell>
      <StepHeader
        title={stage.title}
        status={stage.status}
        right={duration ? <span className="text-[11.5px] text-faint shrink-0">{duration}</span> : undefined}
      />

      {item.live && (
        <>
          {item.face.text && (
            <div className="text-[13.5px] text-ink leading-relaxed whitespace-pre-wrap">{item.face.text}</div>
          )}
          {item.face.activity && <ActivityLine text={item.face.activity} />}
          <div className="mt-3">
            <LiveFrame runId={item.run.id} />
          </div>
        </>
      )}

      {failed && (
        <div className="text-[13.5px] text-danger leading-relaxed whitespace-pre-wrap">{failureText(item)}</div>
      )}

      {!item.live && !failed && summary && <MarkdownView text={summary} mode="preview" />}

      {open && <OpenQuestion q={open} onActed={onActed} deciding={deciding} />}
      <AnsweredQuestions questions={item.questions} />

      {finished && (
        <button
          onClick={() => onGoTo?.('runs', anchors.stage(item.run.id, item.stageIndex))}
          className="mt-2.5 inline-flex items-center gap-1 text-[12px] text-muted hover:text-accent transition-colors"
        >
          Open in Runs <ExternalLink size={11} />
        </button>
      )}
    </CardShell>
  );
}
