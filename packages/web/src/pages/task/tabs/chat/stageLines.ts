import type { RunEvent } from '../../../../api';

// The one-line markers the stage chat draws between the agent's own words:
// what the runner did to the stage, and what the check loop found
// (docs/task-chat-plan.md, "The stage chat"). Kept apart from
// buildStageThread.ts because it is all wording and no structure - the builder
// decides which events become items, this decides what those items say.

export type StageLineTone = 'info' | 'ok' | 'warn' | 'danger';

export interface StageLine {
  text: string;
  tone: StageLineTone;
}

// A stage id as a person reads it. The run's stages are ids ('verify', 'sync'),
// and only the workflow knows their titles, which this file deliberately does
// not: capitalising the id gives "Verify and Sync" for every stage Friday ships
// without threading the workflow through a pure function.
function stageName(id: string): string {
  return id.charAt(0).toUpperCase() + id.slice(1);
}

// "Verify", "Verify and Sync", "Verify, Sync and Deploy".
function nameList(ids: string[]): string {
  const names = ids.map(stageName);
  if (names.length < 2) return names.join('');
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

function text(e: RunEvent): string {
  return typeof e.text === 'string' ? e.text : '';
}

// The line one event deserves, or null for an event this chat does not draw -
// the run-level markers, `memory`, `result` and anything the server grows
// later. Silence is the right default: an unknown event rendered as its own
// type name would read as breakage rather than as news.
export function stageLine(e: RunEvent): StageLine | null {
  switch (e.type) {
    case 'stage_start':
      if (e.resumed) return { text: 'Resumed', tone: 'info' };
      return { text: (e.attempt ?? 1) > 1 ? `Started (attempt ${e.attempt})` : 'Started', tone: 'info' };
    case 'stage_done':
      return { text: 'Done', tone: 'ok' };
    case 'stage_failed': {
      const why = e.error ?? e.summary;
      return { text: why ? `Failed: ${why}` : 'Failed', tone: 'danger' };
    }
    case 'stage_stopped':
      return { text: 'Stopped by you', tone: 'warn' };
    case 'stage_skipped':
      return { text: 'Skipped', tone: 'warn' };
    case 'stage_revised': {
      const behind = e.restarted ?? [];
      const restarting = behind.length > 0 ? `, restarting ${nameList(behind)}` : '';
      const files = (e.attachments ?? []).map(f => f.filename);
      const attached = files.length > 0 ? ` (attached ${files.join(', ')})` : '';
      return { text: `Revised: ${text(e)}${attached}${restarting}`, tone: 'info' };
    }
    case 'note':
      return text(e) ? { text: text(e), tone: 'info' } : null;
    case 'check_start': {
      // A command check names the command it is about to run; a judge check has
      // only its kind, which is the honest thing to say about it.
      const what = e.command ?? e.kind;
      return { text: what ? `Check round ${e.round}: ${what}` : `Check round ${e.round}`, tone: 'info' };
    }
    case 'check_result': {
      if (e.verdict === 'pass') return { text: `Round ${e.round} passed`, tone: 'ok' };
      const verdict = e.verdict === 'fail' ? 'failed' : (e.verdict ?? 'ended');
      const head = `Round ${e.round} ${verdict}`;
      return { text: e.summary ? `${head}: ${e.summary}` : head, tone: 'danger' };
    }
    case 'check_escalated':
      return { text: `Round ${e.round}: escalated to ${e.model}`, tone: 'warn' };
    // The gate itself is a card step 7 places under the chat; in the stream all
    // a reader needs is where the conversation paused and that it moved on.
    case 'question':
      return { text: 'Waiting on you', tone: 'warn' };
    case 'answer':
      return { text: 'Answered', tone: 'info' };
    default:
      return null;
  }
}
