import type { ProjectDetail, ProposedFollowUp, TaskDetail } from '../../../api';
import type { TabId } from '../tabs/types';
import { AskCard } from './AskCard';
import { FollowupCard } from './FollowupCard';
import { MessageCard } from './MessageCard';
import { NoteCard, ReplyCard, SystemCard } from './NoteCards';
import { PlanCard } from './PlanCard';
import { ReviewCard } from './ReviewCard';
import { RunCard } from './RunCard';
import { StageCard } from './StageCard';
import type { ThreadItem } from './types';

// The thread: one card per ThreadItem, in the order buildThread handed them
// over (docs/task-page-plan.md, "The thread"). The shell (TaskModal) owns the
// data, the live event stream and the scroll container; this only renders.
//
// Every card's outermost element carries id={`thread-${item.key}`} so the
// progress strip, the header's Answer button and a ?at= deep link can scroll
// to it by key: a stage is `thread-stage-<runId>-<stageId>`, the review card
// `thread-review-<runId>`. The wrapper below is that element, so no card can
// forget it.
export interface ThreadViewProps {
  items: ThreadItem[];
  detail: TaskDetail;
  project: ProjectDetail;
  onOpenTask: (id: number) => void;
  // The task edit the ask card's spec editor saves through.
  patch: (body: Record<string, unknown>) => Promise<void>;
  // The review card's Approve and Send back.
  finish: (action: 'approve' | 'reopen') => Promise<void>;
  // A failed or finished run's Try again / Run again.
  start: () => Promise<void>;
  starting: boolean;
  // Called once a click has settled a card - the plan gate, a question's
  // options, the review card's Approve/Send back - so the shell can take the
  // reader back to the tail. Not called for a card that only sends the reader
  // to the box instead (Change something, "in your own words"): the send
  // itself will do it.
  onActed?: () => void;
  // Sends a card's "Open in Runs" / "See the evidence" links to the tab that
  // now holds the record those cards used to carry in full (docs/task-tabs-plan.md,
  // "Chat tab"). The shell passes its real switcher once the tab bar exists;
  // until then a no-op keeps every existing caller of ThreadView compiling.
  onGoTo?: (tab: TabId, anchor?: string) => void;
  // The review card's "Create the follow-up task" (task #140), passed on to
  // the shell that owns the New Task dialog.
  onFollowUp?: (proposal: ProposedFollowUp) => void;
}

// A run line only earns its place on a task that has more than one run: with a
// single run there is nothing to tell apart, and "Run 1 of 1" is the runner's
// vocabulary on a page that speaks product (docs/task-page-plan.md, "Plain
// words"). buildThread emits one per run regardless, so the drop is here.
function isDrawn(item: ThreadItem): boolean {
  return item.kind !== 'run' || item.total > 1;
}

export function ThreadView({
  items,
  detail,
  project,
  patch,
  finish,
  onActed,
  onGoTo = () => {},
  onFollowUp,
}: ThreadViewProps) {
  const drawn = items.filter(isDrawn);
  const last = drawn.at(-1) ?? null;
  // Task #122: the questions the counter agent is deciding right now, so a
  // step's card can say "Friday is deciding this" rather than "Friday needs you".
  const deciding = new Set(
    (detail.decisions ?? []).filter(d => d.verdict === 'pending' && d.question_id != null).map(d => d.question_id),
  );
  const isDeciding = (q: { id: number } | null) => q != null && deciding.has(q.id);
  // A note addressed to Friday with nothing after it is still being read: the
  // discussion agent answers as another comment some seconds later.
  const awaitingKey = last?.kind === 'note' && last.toFriday ? last.key : null;
  // Everything but the ask. A task nobody has started has none of it, and says
  // so rather than leaving the page looking broken - and its ask, being the
  // whole page, is never clamped.
  const started = drawn.some(i => i.kind !== 'ask');

  const card = (item: ThreadItem) => {
    switch (item.kind) {
      case 'ask':
        return <AskCard item={item} project={project} patch={patch} started={started} />;
      case 'run':
        return <RunCard item={item} detail={detail} project={project} />;
      case 'stage': {
        // The plan step is its own card, but only once there is a gate to
        // decide: a plan still being written, or one approved automatically,
        // has nothing to approve and reads as any other step.
        const gates = item.questions.filter(q => q.kind === 'gate');
        if (item.isPlan && gates.length > 0)
          return <PlanCard item={item} gates={gates} onActed={onActed} deciding={isDeciding(item.openQuestion)} />;
        return <StageCard item={item} onActed={onActed} onGoTo={onGoTo} deciding={isDeciding(item.openQuestion)} />;
      }
      case 'message':
        return <MessageCard item={item} />;
      case 'followup':
        return <FollowupCard item={item} detail={detail} />;
      case 'review':
        return (
          <ReviewCard
            item={item}
            detail={detail}
            finish={finish}
            onActed={onActed}
            onGoTo={onGoTo}
            onFollowUp={onFollowUp}
          />
        );
      case 'system':
        return <SystemCard item={item} />;
      case 'note':
        return <NoteCard item={item} awaiting={item.key === awaitingKey} />;
      case 'reply':
        return <ReplyCard item={item} />;
    }
  };

  return (
    <div className="max-w-[min(100%,1400px)] mx-auto space-y-4">
      {drawn.map(item => (
        <div key={item.key} id={`thread-${item.key}`}>
          {card(item)}
        </div>
      ))}
      {!started && (
        <div className="text-[13px] text-faint pl-9">
          Nothing has happened yet. Start working when the task is ready.
        </div>
      )}
    </div>
  );
}
