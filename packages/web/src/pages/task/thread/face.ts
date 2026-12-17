// Live helpers: turning the active run's raw event stream into the two things a
// working stage's card shows on its face, and the reply a person's message gets
// once the agent picks it up. Kept apart from buildThread.ts because both read
// the event stream by scanning it, not by filtering it, which is a different
// enough shape of code to deserve its own file.

import type { Run, RunMessage, RunEvent } from '../../../api';
import type { StageFace } from './types';

// The events array buildThread receives spans the whole of the active run, which
// can cover more than one stage once an earlier stage has finished automatically
// and a later one is now running. `stage_start` is the marker between them, so
// the current stage's own slice is everything from the last one onward - the
// same divider Transcript.tsx draws a line above.
function liveStageEvents(events: RunEvent[]): RunEvent[] {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].type === 'stage_start') return events.slice(i);
  }
  return events;
}

// A judge's session shares the same transcript as the worker's, tagged by role
// (see Transcript.tsx's RoleTag). The face only ever speaks as the implementer,
// or as whichever wrote before roles existed at all (role absent).
function isImplementerVoice(role: string | undefined): boolean {
  return !role || role === 'implementer';
}

// What a live stage's card shows: its latest sentence, and a one-line label for
// what it is doing right now. Reads backwards through the stage's own events,
// the way Chat.tsx's activityLabel does for a live chat turn - but activity here
// only ever names a tool or a tool error; a text event updates `text` instead of
// stopping the activity scan, since the two answer different questions ("what
// did it just say" vs "what is it doing right now").
export function faceFor(events: RunEvent[]): StageFace {
  const stage = liveStageEvents(events);

  let text: string | null = null;
  for (let i = stage.length - 1; i >= 0; i--) {
    const e = stage[i];
    if (e.type === 'text' && isImplementerVoice(e.role)) {
      text = e.text ?? null;
      break;
    }
  }

  let activity: string | null = null;
  for (let i = stage.length - 1; i >= 0; i--) {
    const e = stage[i];
    if (e.type === 'tool') {
      activity = [e.name, e.detail].filter(Boolean).join(' ');
      break;
    }
    if (e.type === 'tool_error') {
      activity = 'recovering from a tool error';
      break;
    }
  }

  return { text, activity: activity ?? 'thinking' };
}

// The agent's next words after a message was delivered - simply the first
// implementer text event with a timestamp after `delivered_at`. Only meaningful
// for the active run: a finished run has no live handle to reply through, so its
// messages never get one. Timestamps are ISO strings from the same clock, so a
// plain string comparison orders them correctly.
export function replyFor(message: RunMessage, run: Run, activeRun: Run | null, events: RunEvent[]): string | null {
  if (!activeRun || run.id !== activeRun.id || !message.delivered_at) return null;
  for (const e of events) {
    if (e.type !== 'text' || !isImplementerVoice(e.role) || !e.ts) continue;
    if (e.ts > message.delivered_at) return e.text ?? null;
  }
  return null;
}
