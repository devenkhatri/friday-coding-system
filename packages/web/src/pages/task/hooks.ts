import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type GenerateEvidenceResult, type RunEvent, type RunMessage } from '../../api';
import { useLiveEvent } from '../../live';
import { toastError, useToast } from '../../ui';

// Where a deep link lands on the task page (docs/task-page-plan.md, "Deep links
// and entry points"). `?at=` replaced the old `?tab=`/`?focus=` pair: plan
// scrolls to the plan step's card, review to the review card, composer focuses
// the box at the bottom.
export type TaskAt = 'plan' | 'review' | 'composer';

// Scrolls the thread to one card. Every card carries id={`thread-${item.key}`}
// (see thread/ThreadView.tsx), so a key is the only thing the header's Answer,
// the progress strip and a ?at= deep link need in common to point at the same
// card - the shell never holds a ref per item.
export function scrollToKey(key: string): void {
  document.getElementById(`thread-${key}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' });
}

// How close to the bottom still counts as following the tail. Small: it only
// has to absorb sub-pixel scroll positions, not a whole card.
const TAIL_SLACK_PX = 24;

// The thread reads bottom-up: a person coming back to a task wants the card
// Friday is on now, not the spec they wrote an hour ago. So the container opens
// at the tail and stays there while cards arrive and grow, until the reader
// scrolls up - and picks up again the moment they scroll back down. The same
// rule Transcript.tsx's log follows, and for the same reason: measuring after
// the new content has rendered would read one tall card as "they scrolled away"
// and stop following for good.
//
// `atBottomOnMount` is false when a ?at= deep link has a card of its own to land
// on; that scroll wins, and following resumes only if the reader takes the
// thread back down to the bottom themselves. `revision` is whatever changes when
// the thread does - the item list itself will do.
//
// Returns the container's ref and its scroll handler, `following` and `hasNew`
// as render-friendly state (a pill needs to know these, not just the scroll
// writes), and toBottom(): pin it back to the tail, wherever the reader had
// left it.
export function useFollowTail(revision: unknown, atBottomOnMount: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  // The ref is the fast path every scroll write below reads, so a burst of SSE
  // events never waits on a render; `following` mirrors it in state purely so
  // the shell can decide whether to draw the pill.
  const followingRef = useRef(atBottomOnMount);
  const [following, setFollowingState] = useState(atBottomOnMount);
  const [hasNew, setHasNew] = useState(false);
  // Skips the false alarm the mount itself would otherwise raise: a deep link
  // that opens away from the tail is not "new content arriving while reading".
  const mounted = useRef(false);

  const setFollowing = useCallback((next: boolean) => {
    followingRef.current = next;
    setFollowingState(next);
  }, []);

  const toBottom = useCallback(() => {
    const box = ref.current;
    if (!box) return;
    setFollowing(true);
    setHasNew(false);
    box.scrollTop = box.scrollHeight;
  }, [setFollowing]);

  useLayoutEffect(() => {
    const box = ref.current;
    if (box && followingRef.current) {
      box.scrollTop = box.scrollHeight;
      setHasNew(false);
    } else if (mounted.current) {
      // The thread changed while the reader was elsewhere - the header's
      // "Review the plan" scroll, or simply having read back up - so nothing
      // above pins the bottom for them; the pill has to.
      setHasNew(true);
    }
    mounted.current = true;
  }, [revision]);

  // A card that grows after it has rendered - a live step's transcript, an
  // image that finally loaded - moves the bottom without changing the item
  // list, so the container watches the height of its own contents too. Keyed on
  // the same revision as the write above, since the container itself only
  // appears once the task has loaded. jsdom has no ResizeObserver, hence the
  // guard.
  useEffect(() => {
    const box = ref.current;
    const content = box?.firstElementChild;
    if (!box || !content || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (followingRef.current) box.scrollTop = box.scrollHeight;
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [revision]);

  // The container's own size changes too - the box growing by the
  // acknowledgement line shrinks it, and so does the window resizing - without
  // the item list changing either, so a second observer watches the container
  // itself rather than only what is inside it.
  useEffect(() => {
    const box = ref.current;
    if (!box || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (followingRef.current) box.scrollTop = box.scrollHeight;
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [revision]);

  // Fires for the reader's own scrolling and for the writes above alike; either
  // way it leaves `following` describing where the viewport actually sits, so
  // scrolling back down to the bottom resumes following and dismisses the pill.
  const onScroll = useCallback(() => {
    const box = ref.current;
    if (!box) return;
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < TAIL_SLACK_PX;
    setFollowing(atBottom);
    if (atBottom) setHasNew(false);
  }, [setFollowing]);

  return { ref, onScroll, toBottom, following, hasNew };
}

// What one live event does to a run's event list (docs/task-chat-plan.md, "The stream").
// Everything but the agent's typing is simply appended, as it always was.
//
// `text_delta` is different: it is transient, the run file never holds it, and a
// stage writing a paragraph puts one on the bus every hundred milliseconds for
// the same turn. Appending each would grow this array for the lifetime of the
// run with events whose only content is a piece of text the turn's bubble has
// already absorbed - so consecutive deltas of a turn merge into the one event,
// and the complete `text` that settles the turn replaces the first of them and
// takes the rest out with it. A delta that is no longer the newest event (a
// tool call landed after it) keeps its place and starts a new one, so what the
// thread reads stays in the order things happened.
function withLiveEvent(events: RunEvent[], e: RunEvent): RunEvent[] {
  if (e.type === 'text_delta' && e.turn != null) {
    const last = events.at(-1);
    if (last?.type === 'text_delta' && last.turn === e.turn) {
      return [...events.slice(0, -1), { ...last, text: `${last.text ?? ''}${e.text ?? ''}` }];
    }
  } else if (e.type === 'text' && e.turn != null) {
    // The settled text takes the place of the turn's first delta rather than
    // the tail of the list: a message someone sent while the agent was writing
    // sits between the two, and appending would drop the finished bubble below
    // it - the paragraph a reader was watching jumping under their own words.
    const at = events.findIndex(x => x.type === 'text_delta' && x.turn === e.turn);
    if (at === -1) return [...events, e];
    const after = events.slice(at + 1).filter(x => !(x.type === 'text_delta' && x.turn === e.turn));
    return [...events.slice(0, at), e, ...after];
  }
  return [...events, e];
}

// The run's own transcript events (SSE, plus the initial fetch), independent of
// whichever run a sibling Transcript happens to be displaying - a composer always
// targets the task's active run, even while someone browses an older run's log.
// `null` is a task with nothing running: no fetch and no subscription match, so
// the thread simply builds from what the task payload already carries.
export function useRunEvents(runId: number | null): RunEvent[] {
  const [events, setEvents] = useState<RunEvent[]>([]);

  useEffect(() => {
    let alive = true;
    setEvents([]);
    if (runId == null) return;
    api
      .get<RunEvent[]>(`/api/runs/${runId}/events`)
      .then(e => {
        if (alive) setEvents(e);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [runId]);

  useLiveEvent(
    'run_event',
    m => setEvents(prev => withLiveEvent(prev, m.event)),
    m => runId != null && m.run_id === runId,
  );

  return events;
}

// Messages sent to a run's agent, shared through the query cache so the
// composer's own pending list and any Transcript showing the same run agree on
// the instant a send resolves, with no prop-drilling between them.
export function useRunMessages(runId: number) {
  return useQuery<RunMessage[]>({
    queryKey: ['run-messages', runId],
    queryFn: () => api.get(`/api/runs/${runId}/messages`),
    retry: false,
  });
}

// "Generate evidence": one press that comes back with a new evidence set on the
// task. Which mechanism runs is the branch's business, not the person's
// (services/generateEvidence.ts) - the flows it already carries are re-recorded
// with no agent, and a branch with none gets an agent that writes the first one
// - so the only difference here is what the toast says is happening. Shared by
// the Evidence tab's bar and the header menu, so both report it the same way.
export function useGenerateEvidence(taskId: number) {
  const qc = useQueryClient();
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setBusy(true);
    try {
      const res = await api.post<GenerateEvidenceResult>(`/api/tasks/${taskId}/evidence/generate`);
      toast(
        res.mode === 'reverify'
          ? "Recording this branch's flows against the current build"
          : 'No flow on this branch yet: an agent is recording one. It lands here as evidence.',
      );
      void qc.invalidateQueries();
    } catch (err) {
      toastError(err);
    } finally {
      setBusy(false);
    }
  };

  return { run, busy };
}

// A tick on an interval, purely to force a re-render: nothing it returns
// matters, only that calling it makes whatever reads the clock recompute (the
// header's elapsed label, e.g., which would otherwise sit still between
// refetches). `null` turns the interval off, so a component only pays for a
// timer while it needs one.
export function useNow(intervalMs: number | null): void {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (intervalMs == null) return;
    const id = setInterval(() => setTick(x => x + 1), intervalMs);
    return () => clearInterval(id);
  }, [intervalMs]);
}
