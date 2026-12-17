// Typed API client.
//
// Every payload type lives in @friday/shared, which the server builds its route
// responses against - so the two can no longer drift. They are re-exported here so
// `import { type Task } from './api'` keeps working everywhere in the web app.
export type * from '@friday/shared';
// The frozen option lists a shared type is derived from, as values.
export {
  BRAND_PARTS,
  CHECK_EXHAUSTED,
  DOC_KINDS,
  MESSAGE_MODES,
  REPO_ROLES,
  RUNGS,
  RUNG_MEANING,
  STAGE_SCOPES,
  WORKFLOW_HINTS,
  LESSON_CATEGORIES,
  LESSON_CATEGORY_MEANING,
} from '@friday/shared';

import { RUNG_MEANING } from '@friday/shared';
import type { AssistantTurnResult, ModelEntry, RungName } from '@friday/shared';

// The warm Claude process behind the assistant is expensive to start (10 to
// 15 s cold), so the server tracks it separately from any one turn: 'talk' is
// the process that answers what you say, 'query' the one it uses to look
// things up, and `ready` is shorthand for `talk === 'ready'` since that is the
// one a first request actually waits on. GET /api/assistant/status returns
// this; add ?prewarm=1 to also start the brain warming if it is cold.
// TODO(shared-types): move this to @friday/shared once the server route that
// defines it lands there, so both sides build against the one declaration.
export interface AssistantBrainStatus {
  talk: 'cold' | 'warming' | 'ready';
  query: 'cold' | 'warming' | 'ready';
  ready: boolean;
}

// The runner writes to itself in HTML comments - a plan's folded answers ride
// under one so re-folding stays idempotent - and Markdown renders a comment it
// does not know as visible text. A reader never needs to see any of them.
const MARKER_COMMENT_RE = /<!--\s*FRIDAY_[\s\S]*?-->\s*/g;
// The other half of the same protocol: the marker line an agent ends a turn
// with, which the runner parses off the text and a person is never meant to
// read ("FRIDAY_STAGE_RESULT {...}", sometimes inside a code fence). The same
// line test stripMarkers in packages/server/src/services/runner/events.ts uses
// before it stores a stage summary - the stage chat renders the agent's raw
// text rather than that summary, so it has to make the same cut itself.
const MARKER_LINE_RE = /^[ \t]*`{0,3}[ \t]*FRIDAY_(QUESTION|STAGE_RESULT|CHECK_RESULT|REFLECTION|PLAN_QUESTIONS).*$/gm;
export const stripMarkers = (text: string) =>
  text
    .replace(MARKER_COMMENT_RE, '')
    .replace(MARKER_LINE_RE, '')
    // The marker's own line leaves a hole where it was; anything more than one
    // blank line between two paragraphs came from removing it.
    .replace(/\n{3,}/g, '\n\n');

// A memory file "Refresh repo memory" writes; regenerated on every refresh, never edited by hand.
export const isSyncedMemory = (name: string) => name.replace(/\.md$/i, '').endsWith(' - synced');

export const DOC_REF_RE = /@doc:([a-z0-9][a-z0-9-]{0,59})/g;

export const FALLBACK_MODELS: ModelEntry[] = [
  { value: 'sonnet', label: 'Sonnet (latest)' },
  { value: 'opus', label: 'Opus (latest)' },
  { value: 'haiku', label: 'Haiku (latest)' },
  { value: 'fable', label: 'Fable (latest)' },
];

// The Claude CLI's permission modes as a chat offers them: what the agent may do
// on its own, from reading only through to no gate at all. The value is what the
// CLI takes; the label is what the header shows, because "acceptEdits" is a flag
// name and "Edit" is what the person is actually choosing.
export const PERMISSION_MODES = [
  { value: 'default', label: 'Ask', hint: 'Read-only: it explores and answers, and asks before touching anything' },
  { value: 'acceptEdits', label: 'Edit', hint: 'Edits and writes files without stopping to ask each time' },
  { value: 'plan', label: 'Plan', hint: 'Works the problem out and hands back a plan instead of changing code' },
  {
    value: 'bypassPermissions',
    label: 'Auto',
    hint: 'No gate at all: every tool runs unprompted. Use on repos you can throw away',
  },
] as const;

// A task's own effort level (light, standard, deep) - deliberately not exported
// under its shared name, since EFFORT_LEVELS already means the CLI efforts below
// in this file, and telling the two apart is the whole reason the levels are not
// called low/medium/high.
export { EFFORT_LEVELS as TASK_EFFORT_LEVELS } from '@friday/shared';

// Mirrors EFFORT_LEVELS in the server's planMode service: how deep the agent thinks
// on a whiteboard turn. Effort buys rigor, not more questions for you. The model is
// a separate, independent choice - see useModels().
export const EFFORT_LEVELS = [
  { value: 'low', label: 'Low', hint: 'Quick: sensible defaults, at most one question' },
  { value: 'medium', label: 'Medium', hint: 'Reads what the idea touches; at most two questions' },
  { value: 'high', label: 'High', hint: 'Traces the code paths; for hard-to-reverse changes' },
  { value: 'xhigh', label: 'Extra high', hint: 'Deeper than High; plans an agent can execute without guessing' },
  { value: 'max', label: 'Max', hint: 'Exhaustive; every decision justified against the code' },
] as const;

// The three rungs of a project's model ladder (docs/workflow-simplification-plan.md,
// Phase 3), named by @friday/shared's RUNG_MEANING so the label a chip shows and
// the one the server puts in an error are the same word. Used wherever the web
// shows a stage's rung instead of a placeholder model: the workflow list's chips,
// the editor's model select and rail, and the marketplace preview.
export const RUNG_LABELS: Record<RungName, string> = {
  think: RUNG_MEANING.think.label,
  build: RUNG_MEANING.build.label,
  mechanical: RUNG_MEANING.mechanical.label,
};

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// A JSON error body shaped like `{ error: string }`; anything else falls back
// to the response's status text.
function hasErrorMessage(value: unknown): value is { error: string } {
  return typeof value === 'object' && value !== null && typeof (value as { error?: unknown }).error === 'string';
}

async function req<T>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  const res = await fetch(path, {
    method: opts.method ?? 'GET',
    headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  const data: unknown = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, hasErrorMessage(data) ? data.error : res.statusText);
  return data as T;
}

// One turn of the assistant, answered as it is written (step 4.2). The reply's
// spoken prose arrives as `delta` events so the first sentence can be spoken
// long before the actions are known, `reset` takes back prose that turned out
// not to be the answer, and `result` is the turn itself.
//
// Anything at all wrong with the stream - the route missing on an older server,
// a proxy that will not pass an event stream, a connection cut mid-reply - falls
// back to the plain route once, so a turn is never lost to the way it was
// asked for. `onReset` is called first in that case, because whatever was
// already spoken is about to be written again from the beginning.
export async function sayStream(
  body: unknown,
  stream: { onDelta: (text: string) => void; onReset: () => void },
): Promise<AssistantTurnResult> {
  const plain = () => req<AssistantTurnResult>('/api/assistant/say', { method: 'POST', body });
  let started = false;
  // A refusal the server reported for itself is the turn's answer, not a reason
  // to ask again: asking again would run the same turn twice.
  let reported: ApiError | null = null;
  try {
    const res = await fetch('/api/assistant/say/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'same-origin',
    });
    if (!res.ok || !res.body) throw new ApiError(res.status, res.statusText);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let result: AssistantTurnResult | null = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // Server-sent events are separated by a blank line; each carries one
      // "event:" name and one "data:" line of JSON.
      let at: number;
      while ((at = buffer.indexOf('\n\n')) >= 0) {
        const frame = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        let name = 'message';
        let data = '';
        for (const line of frame.split('\n')) {
          if (line.startsWith('event:')) name = line.slice(6).trim();
          else if (line.startsWith('data:')) data += line.slice(5).trim();
        }
        if (!data) continue;
        let payload: unknown;
        try {
          payload = JSON.parse(data);
        } catch {
          continue;
        }
        const fields = (payload ?? {}) as { text?: unknown; status?: unknown; message?: unknown };
        if (name === 'delta' && typeof fields.text === 'string') {
          started = true;
          stream.onDelta(fields.text);
        } else if (name === 'reset') stream.onReset();
        else if (name === 'result') result = payload as AssistantTurnResult;
        else if (name === 'error')
          reported = new ApiError(
            Number(fields.status) || 500,
            typeof fields.message === 'string' ? fields.message : 'Friday could not answer that.',
          );
      }
    }
    if (reported) throw reported;
    if (result) return result;
    throw new ApiError(0, 'the reply stream ended without a result');
  } catch (err) {
    if (reported) throw reported;
    if (started) stream.onReset();
    return plain();
  }
}

export const api = {
  get: <T>(path: string) => req<T>(path),
  post: <T>(path: string, body?: unknown) => req<T>(path, { method: 'POST', body: body ?? {} }),
  put: <T>(path: string, body?: unknown) => req<T>(path, { method: 'PUT', body: body ?? {} }),
  patch: <T>(path: string, body?: unknown) => req<T>(path, { method: 'PATCH', body: body ?? {} }),
  del: <T>(path: string) => req<T>(path, { method: 'DELETE' }),
};

export const STATUSES = [
  { id: 'backlog', label: 'Backlog' },
  { id: 'ready', label: 'Ready' },
  { id: 'running', label: 'Running' },
  { id: 'waiting', label: 'Waiting on You' },
  { id: 'review', label: 'In Review' },
  { id: 'done', label: 'Done' },
] as const;

// A Quick change the human was typing by hand on every PR that drifted behind its
// base, turned into one button. The wording is the instruction the revise session
// receives, so it reads as an instruction to an agent, not as a label.
export const FIX_CONFLICTS_INSTRUCTION =
  'This branch has merge conflicts with its base branch. Merge the latest base branch into this branch and resolve every conflict, keeping the intent of both sides. Then run the cheapest relevant check (typecheck, build, or the tests around the conflicted files) to confirm the resolution holds. Change nothing else.';

export const MANUAL_STATUSES = ['backlog', 'ready', 'review', 'done'];
export const PRIORITIES = ['P0', 'P1', 'P2', 'P3'];
export const LABEL_COLORS = ['#6e8bff', '#3fce7c', '#f2b13d', '#f0616d', '#38bdf8', '#c084fc', '#fb923c', '#2dd4bf'];

// A comment is meant for the agents only when it opens with "@friday". Mirrors
// ADDRESSED_TO_FRIDAY in the server's runner, which is what actually gates whether
// a comment reaches a run; the UI uses it to label and to pick the Send button's word.
export const ADDRESSED_TO_FRIDAY = /^\s*@friday\b[:,]?\s*/i;
