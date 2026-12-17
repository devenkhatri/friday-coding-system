import { useEffect, useMemo, useRef } from 'react';
import { ArrowDown } from 'lucide-react';
import { ProgressStrip } from '../../ProgressStrip';
import { TaskComposer } from '../../composer/TaskComposer';
import { scrollToKey, useFollowTail, useRunEvents, type TaskAt } from '../../hooks';
import { buildProgress, buildThread } from '../../thread/buildThread';
import { ThreadView } from '../../thread/ThreadView';
import type { TabProps } from '../types';

// The Chat tab before a task has a run: the ask, the spec box and the Start
// button, as one thread (docs/task-page-plan.md). Once a run exists the tab
// becomes one chat per stage instead - see StageView.tsx - so this is the
// shape a task keeps only until somebody presses Start.
//
// Its own scroll container rather than the shell's: the box has to stay pinned
// to the bottom while the thread above it scrolls, and the tail-following the
// thread depends on measures that container and nothing else.

export function ThreadChat({
  data,
  project,
  patch,
  start,
  starting,
  finish,
  onOpenTask,
  goTo,
  onFollowUp,
  initialAt,
}: TabProps & { initialAt?: TaskAt }) {
  const events = useRunEvents(data.activeRun?.id ?? null);
  const items = useMemo(() => buildThread(data, events), [data, events]);
  const progress = useMemo(() => buildProgress(data), [data]);

  const tail = useFollowTail(items, initialAt !== 'plan' && initialAt !== 'review');

  // ?at= lands the reader on the card a board action, a notification or the
  // assistant meant them to see. Once, after the thread has rendered: scrolling
  // again on every refetch would fight whoever is reading.
  const jumped = useRef<string | null>(null);
  useEffect(() => {
    if (!initialAt) return;
    const token = `${data.task.id}:${initialAt}`;
    if (jumped.current === token) return;
    jumped.current = token;
    if (initialAt === 'plan') {
      const plan = [...items].reverse().find(i => i.kind === 'stage' && i.isPlan);
      if (plan) scrollToKey(plan.key);
    }
    if (initialAt === 'review') {
      const review = [...items].reverse().find(i => i.kind === 'review');
      if (review) scrollToKey(review.key);
    }
  }, [data.task.id, initialAt, items]);

  return (
    <>
      <ProgressStrip rows={progress} project={project} />
      <div className="relative flex-1 min-h-0">
        <div
          ref={tail.ref}
          onScroll={tail.onScroll}
          data-assistant-scroll="Task"
          className="h-full overflow-y-auto px-6 py-5"
        >
          <ThreadView
            items={items}
            detail={data}
            project={project}
            onOpenTask={onOpenTask}
            patch={patch}
            finish={finish}
            start={start}
            starting={starting}
            onGoTo={goTo}
            onActed={tail.toBottom}
            onFollowUp={onFollowUp}
          />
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
      <div data-task-box className="shrink-0 border-t border-bord bg-panel px-6 py-3">
        <TaskComposer detail={data} autoFocus={initialAt === 'composer'} onSent={tail.toBottom} />
      </div>
    </>
  );
}
