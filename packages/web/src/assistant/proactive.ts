// The three things Friday says without being asked (step 6.2).
//
// Friday used to promise "I'll let you know once it's done" and then never say
// another word, because nothing in the client was watching. This is what
// watches: the live events the app already receives over SSE come in here, and
// what comes out is at most one short line to speak - or nothing at all, which
// is the usual answer.
//
// The rule about which events earn a line is deliberately narrow, and it is the
// same rule the brain is told about in the server prompt: a draft this
// conversation asked for is written, a run is stuck on a question, or a run this
// person started in this conversation has ended. Anything else is somebody
// else's business, or noise from an agent talking to itself, and stays silent.
//
// There is no React and no browser in here. Events go in, a line comes out
// through the `say` effect, and time arrives through an injected clock, so the
// whole thing can be driven by a test at whatever speed it likes.

// No line may be repeated, two lines may not be less than this far apart, and
// nothing at all is said across a turn Friday is in the middle of.
export const ANNOUNCE_GAP_MS = 3000;

// The shape of the payloads as the server writes them (see emitDraftEvent in
// improve.ts and emitRunEvent in runner.ts) once App.tsx's LiveUpdates has
// re-dispatched them on the window. Everything is optional because this is
// data off a socket: a field that is missing means the event is not one of
// ours, not that something should be printed as "undefined".
export interface DraftEventDetail {
  type?: string;
  draft_id?: number;
  project_id?: number;
  event?: {
    type?: string;
    title?: string | null;
  } | null;
}

export interface RunEventDetail {
  type?: string;
  run_id?: number;
  task_id?: number;
  project_id?: number;
  event?: {
    type?: string;
    question?: string;
    question_id?: number;
    options?: string[];
    task_title?: string | null;
    started_by?: number | null;
    // Mirrors RunEvent.deciding in @friday/shared: the question is the
    // counter agent's to answer, not a person's, so it is not announced.
    deciding?: boolean;
  } | null;
}

// An operator job's live event (JobEventMessage). Only its closing summary is
// worth a line: the steps are on screen, and the summary is what the person
// would otherwise have to look at the panel to learn.
export interface JobEventDetail {
  type?: string;
  job_id?: number;
  user_id?: number;
  event?: { type?: string; summary?: string } | null;
}

export type ProactiveEventDetail = DraftEventDetail | RunEventDetail | JobEventDetail;

// What this conversation has done, which is what decides whether an event is
// about the person sitting here or about somebody else's work.
export interface KnownConversation {
  // Who is listening, so a run somebody else started is never announced to
  // them - and neither is the run an agent started on its own.
  userId: number | null;
  // Drafts started by a create_task action in this conversation.
  drafts: Set<number>;
  // Tasks a start_task action in this conversation started a run on.
  tasks: Set<number>;
}

// One thing worth saying, with the identity of the event it came from so the
// same event arriving twice (two tabs, a reconnected stream) is only said once.
export interface Announcement {
  id: string;
  text: string;
}

// The actions the server reports it ran, as much of them as this file needs.
export interface NotedAction {
  type: string;
  ok: boolean;
  task_id?: number;
  draft_id?: number;
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

// A sentence ending in its own punctuation does not want another full stop
// after it: "which environment?." is not something a voice should say.
function sentence(text: string): string {
  const t = text.trim();
  if (!t) return '';
  return /[.!?…]$/.test(t) ? t : `${t}.`;
}

// How to refer to a run out loud: by the task's name when the event carries it,
// and by the run's number when it does not.
function runSubject(runId: number | null, title: string | null | undefined): string {
  const t = (title ?? '').trim();
  if (t) return `Run on '${t}'`;
  return runId === null ? 'A run' : `Run #${runId}`;
}

// How a run that has stopped is put: the same three words the server prompt
// tells the brain Friday announces on its own.
const ENDINGS: Record<string, string> = {
  run_done: 'is done',
  run_failed: 'failed',
  run_canceled: 'was stopped',
};

function draftLine(detail: DraftEventDetail, known: KnownConversation): Announcement | null {
  const draftId = num(detail.draft_id);
  // Only the drafts this conversation asked for. A draft somebody else
  // started, or one the person began by hand on the board, is theirs to watch;
  // Friday only keeps the promises it made out loud.
  if (detail.event?.type !== 'ready' || draftId === null || !known.drafts.has(draftId)) return null;
  const title = (detail.event.title ?? '').trim();
  const what = title ? `The ticket '${title}'` : 'The ticket you asked for';
  return { id: `draft:${draftId}:ready`, text: `${what} is ready in Plan. Want me to confirm it?` };
}

function runLine(detail: RunEventDetail, known: KnownConversation): Announcement | null {
  const e = detail.event;
  if (!e) return null;
  const runId = num(detail.run_id);
  const taskId = num(detail.task_id);

  if (e.type === 'question') {
    // A question blocks the work until a human answers it, so it is announced
    // for any run in any project this person can see - the stream they are
    // reading has already been scoped to their projects, and a stuck run is
    // worth interrupting for whoever is in the room. Unless nobody is being
    // asked: a question the counter agent is deciding on Autopilot (task #122)
    // is Friday's own, and a park reaches the person as a notification instead.
    if (e.deciding) return null;
    const question = sentence(String(e.question ?? ''));
    if (!question) return null;
    const options = Array.isArray(e.options) ? e.options.filter(o => typeof o === 'string' && o.trim()) : [];
    // "Want me to read the options?" promises there are options to read; a
    // free-text question is asked without it.
    const offer = options.length ? ' Want me to read the options?' : '';
    const qid = num(e.question_id);
    return {
      id: `run:${runId ?? '?'}:question:${qid ?? question.slice(0, 40)}`,
      text: `${runSubject(runId, e.task_title)} needs an answer: ${question}${offer}`,
    };
  }

  const ending = ENDINGS[String(e.type)];
  if (!ending) return null;
  // Two things have to line up before a finished run is announced. It has to be
  // a run this person started rather than one an agent started for itself
  // (started_by), and it has to be one of the tasks this conversation started
  // (the task id), so the runs Friday sets off on its own while working stay
  // out of the conversation.
  if (known.userId === null || num(e.started_by) !== known.userId) return null;
  if (taskId === null || !known.tasks.has(taskId)) return null;
  const title = (e.task_title ?? '').trim();
  const what = title ? `The run on '${title}'` : 'The run you started';
  return { id: `run:${runId ?? taskId}:${e.type}`, text: `${what} ${ending}.` };
}

function jobLine(detail: JobEventDetail, known: KnownConversation): Announcement | null {
  const jobId = num(detail.job_id);
  // A job is its owner's alone; another person's is not read out here.
  if (jobId === null || known.userId === null || num(detail.user_id) !== known.userId) return null;
  if (detail.event?.type !== 'summary') return null;
  const text = sentence(String(detail.event.summary ?? ''));
  return text ? { id: `job:${jobId}:summary`, text } : null;
}

// The whole decision, in one place and with no state of its own: this event,
// against what this conversation knows, is worth exactly this line or nothing.
export function announcementFor(detail: ProactiveEventDetail, known: KnownConversation): Announcement | null {
  if (detail.type === 'draft_event') return draftLine(detail, known);
  if (detail.type === 'run_event') return runLine(detail, known);
  if (detail.type === 'job_event') return jobLine(detail, known);
  return null;
}

// Everything the announcer cannot do itself.
export interface ProactiveEffects {
  // Friday is in the middle of a turn: thinking about a reply or saying one.
  // An announcement waits rather than talking across it.
  busy(): boolean;
  // Say the line. Whether there is anyone to say it to is the conversation's
  // decision, not this one's - see Conversation.announce().
  say(text: string): void;
  now(): number;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

export class ProactiveAnnouncer {
  private readonly fx: ProactiveEffects;
  private readonly known: KnownConversation = { userId: null, drafts: new Set(), tasks: new Set() };
  // Every announcement already made, so an event redelivered by a reconnecting
  // stream does not say the same thing twice.
  private readonly said = new Set<string>();
  private queue: Announcement[] = [];
  private lastAt = Number.NEGATIVE_INFINITY;
  private timer: number | null = null;

  constructor(fx: ProactiveEffects) {
    this.fx = fx;
  }

  setUser(id: number | null): void {
    this.known.userId = id;
  }

  // What the server reports it just did on this conversation's behalf. A draft
  // it started and a run it started are the two things worth remembering; the
  // rest of the actions are done and over with by the time they are reported.
  noteActions(actions: readonly NotedAction[] | undefined): void {
    for (const a of actions ?? []) {
      if (!a?.ok) continue;
      if (a.type === 'create_task' && typeof a.draft_id === 'number') this.known.drafts.add(a.draft_id);
      if (a.type === 'start_task' && typeof a.task_id === 'number') this.known.tasks.add(a.task_id);
    }
  }

  onEvent(detail: unknown): void {
    if (!detail || typeof detail !== 'object') return;
    const a = announcementFor(detail, this.known);
    if (!a || this.said.has(a.id)) return;
    this.said.add(a.id);
    this.queue.push(a);
    this.pump();
  }

  // Say the next line if this is a moment to say one. Called on every new event
  // and again by the provider whenever the conversation stops being busy, so a
  // line that arrived mid-turn is said as soon as the turn is over.
  pump(): void {
    if (this.timer !== null || !this.queue.length || this.fx.busy()) return;
    const wait = ANNOUNCE_GAP_MS - (this.fx.now() - this.lastAt);
    if (wait > 0) {
      this.timer = this.fx.setTimeout(() => {
        this.timer = null;
        this.pump();
      }, wait);
      return;
    }
    const next = this.queue.shift()!;
    this.lastAt = this.fx.now();
    this.fx.say(next.text);
    if (this.queue.length) {
      this.timer = this.fx.setTimeout(() => {
        this.timer = null;
        this.pump();
      }, ANNOUNCE_GAP_MS);
    }
  }

  // A new conversation knows nothing about the last one's drafts and runs, and
  // owes it no announcements either.
  reset(): void {
    this.known.drafts.clear();
    this.known.tasks.clear();
    this.queue = [];
    this.clearTimer();
  }

  dispose(): void {
    this.queue = [];
    this.clearTimer();
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    this.fx.clearTimeout(this.timer);
    this.timer = null;
  }
}
