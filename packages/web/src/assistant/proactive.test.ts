import { describe, it, expect } from 'vitest';
import {
  announcementFor,
  ProactiveAnnouncer,
  ANNOUNCE_GAP_MS,
  type DraftEventDetail,
  type KnownConversation,
  type ProactiveEffects,
  type RunEventDetail,
} from './proactive';

// What Friday says without being asked, and - much more often - what it stays
// quiet about. The payloads below are the ones the server actually emits: see
// emitDraftEvent in improve.ts (the "ready" event carries the drafting agent's
// own title) and emitRunEvent in runner.ts (question, run_done, run_failed and
// run_canceled, each with task_title and the id of whoever started the run).

const known = (over: Partial<KnownConversation> = {}): KnownConversation => ({
  userId: 7,
  drafts: new Set(),
  tasks: new Set(),
  ...over,
});

// Both helpers build the payload the way the server writes it and hand it over
// as loosely as the socket does, extra fields and all.
const TS = '2026-09-05T10:00:00.000Z';
const draftEvent = (draftId: number, event: Record<string, unknown>): DraftEventDetail =>
  ({ type: 'draft_event', draft_id: draftId, project_id: 3, event: { ts: TS, ...event } }) as DraftEventDetail;
const draftReady = (draftId: number, title: string) => draftEvent(draftId, { type: 'ready', title });
const runEvent = (event: Record<string, unknown>): RunEventDetail =>
  ({ type: 'run_event', run_id: 12, task_id: 4, project_id: 3, event: { ts: TS, ...event } }) as RunEventDetail;

describe('what is worth saying out loud', () => {
  it('announces a ticket this conversation asked for, by the name the drafting agent gave it', () => {
    const a = announcementFor(draftReady(9, 'Fix the login redirect'), known({ drafts: new Set([9]) }));
    expect(a?.text).toBe("The ticket 'Fix the login redirect' is ready in Plan. Want me to confirm it?");
    expect(a?.id).toBe('draft:9:ready');
  });

  it('says nothing about a ticket somebody else started', () => {
    expect(announcementFor(draftReady(9, 'Fix the login redirect'), known({ drafts: new Set([8]) }))).toBeNull();
  });

  it('says nothing while that ticket is still being written', () => {
    const drafting = draftEvent(9, { type: 'tool', text: 'Read repo' });
    expect(announcementFor(drafting, known({ drafts: new Set([9]) }))).toBeNull();
  });

  // A stuck run is announced whoever started it: the stream this client is
  // reading has already been scoped to the projects this person belongs to, and
  // work waiting on an answer is worth interrupting for whoever is in the room.
  it('announces a run that is stuck on a question, and offers to read its options', () => {
    const a = announcementFor(
      runEvent({
        type: 'question',
        stage: 'build',
        kind: 'choice',
        question_id: 5,
        question: 'Which environment should this deploy to?',
        options: ['staging', 'production'],
        task_title: 'Fix the login redirect',
      }),
      known(),
    );
    expect(a?.text).toBe(
      "Run on 'Fix the login redirect' needs an answer: Which environment should this deploy to? Want me to read the options?",
    );
    expect(a?.id).toBe('run:12:question:5');
  });

  // Task #122: a question the counter agent is deciding on Autopilot is
  // Friday's own, not the person's - the event says so - and the loudest
  // channel of all must not interrupt them for it. A park reaches them as a
  // notification from the server instead.
  it('stays quiet about a question the counter agent is deciding on Autopilot', () => {
    const a = announcementFor(
      runEvent({
        type: 'question',
        question_id: 5,
        question: 'Which environment should this deploy to?',
        options: ['staging', 'production'],
        task_title: 'Fix the login redirect',
        deciding: true,
      }),
      known(),
    );
    expect(a).toBeNull();
  });

  it('does not offer to read options a free-text question does not have', () => {
    const a = announcementFor(
      runEvent({ type: 'question', question_id: 5, question: 'What should the button say', options: [] }),
      known(),
    );
    // No task title on the event, so the run is named by its number instead.
    expect(a?.text).toBe('Run #12 needs an answer: What should the button say.');
  });

  it('announces a run this person started in this conversation ending, however it ended', () => {
    const k = known({ tasks: new Set([4]) });
    const done = runEvent({ type: 'run_done', pr_url: 'x', task_title: 'Fix login', started_by: 7 });
    const failed = runEvent({ type: 'run_failed', error: 'boom', task_title: 'Fix login', started_by: 7 });
    const stopped = runEvent({ type: 'run_canceled', reason: 'canceled', task_title: 'Fix login', started_by: 7 });
    expect(announcementFor(done, k)?.text).toBe("The run on 'Fix login' is done.");
    expect(announcementFor(failed, k)?.text).toBe("The run on 'Fix login' failed.");
    expect(announcementFor(stopped, k)?.text).toBe("The run on 'Fix login' was stopped.");
  });

  it('says nothing about a run somebody else started', () => {
    const ev = runEvent({ type: 'run_done', task_title: 'Fix login', started_by: 21 });
    expect(announcementFor(ev, known({ tasks: new Set([4]) }))).toBeNull();
  });

  // The runs Friday sets off while working on something (a follow-up, a
  // re-verification) are started_by the same person and would otherwise be read
  // out as news; only the tasks this conversation actually started count.
  it('says nothing about a run this conversation did not start', () => {
    const ev = runEvent({ type: 'run_done', task_title: 'Something else', started_by: 7 });
    expect(announcementFor(ev, known({ tasks: new Set([99]) }))).toBeNull();
  });

  it('says nothing about the ordinary noise of a run in progress', () => {
    const k = known({ tasks: new Set([4]) });
    expect(announcementFor(runEvent({ type: 'tool', name: 'Bash' }), k)).toBeNull();
    expect(announcementFor(runEvent({ type: 'stage_done', stage: 'build' }), k)).toBeNull();
    expect(announcementFor({ type: 'chat_event', event: { type: 'done' } }, k)).toBeNull();
  });
});

// The clock and the queue: the announcer holds a line back rather than talking
// across a turn, and never fires two of them into the same breath.
function harness(over: Partial<ProactiveEffects> = {}) {
  let now = 100_000;
  let busy = false;
  const said: string[] = [];
  const timers = new Map<number, { at: number; fn: () => void }>();
  let next = 1;
  const fx: ProactiveEffects = {
    busy: () => busy,
    say: t => said.push(t),
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = next++;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout: id => {
      timers.delete(id);
    },
    ...over,
  };
  const announcer = new ProactiveAnnouncer(fx);
  return {
    announcer,
    said,
    advance(ms: number) {
      const end = now + ms;
      for (;;) {
        let due: [number, { at: number; fn: () => void }] | null = null;
        for (const e of timers) if (e[1].at <= end && (!due || e[1].at < due[1].at)) due = e;
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = end;
    },
    setBusy(on: boolean) {
      busy = on;
      if (!on) announcer.pump();
    },
  };
}

const questionEvent = (questionId: number) =>
  runEvent({ type: 'question', question_id: questionId, question: 'Which one?', options: ['a', 'b'] });

describe('the rate limit', () => {
  it('says the same event only once, however many times the stream delivers it', () => {
    const h = harness();
    h.announcer.noteActions([{ type: 'create_task', ok: true, draft_id: 9 }]);
    h.announcer.onEvent(draftReady(9, 'Fix login'));
    h.announcer.onEvent(draftReady(9, 'Fix login'));
    expect(h.said).toHaveLength(1);
  });

  it('leaves three seconds between two announcements', () => {
    const h = harness();
    h.announcer.onEvent(questionEvent(1));
    h.announcer.onEvent(questionEvent(2));
    expect(h.said).toHaveLength(1);
    h.advance(ANNOUNCE_GAP_MS - 1);
    expect(h.said).toHaveLength(1);
    h.advance(2);
    expect(h.said).toHaveLength(2);
  });

  it('waits for the turn Friday is in the middle of, and speaks the moment it is over', () => {
    const h = harness();
    h.setBusy(true);
    h.announcer.onEvent(questionEvent(1));
    expect(h.said).toEqual([]);
    // Still nothing while the reply is being spoken, however long that takes.
    h.advance(30_000);
    expect(h.said).toEqual([]);
    h.setBusy(false);
    expect(h.said).toHaveLength(1);
  });

  it("forgets the last conversation's drafts and runs when it is ended", () => {
    const h = harness();
    h.announcer.setUser(7);
    h.announcer.noteActions([
      { type: 'create_task', ok: true, draft_id: 9 },
      { type: 'start_task', ok: true, task_id: 4 },
    ]);
    h.announcer.reset();
    h.announcer.onEvent(draftReady(9, 'Fix login'));
    h.announcer.onEvent(runEvent({ type: 'run_done', task_title: 'Fix login', started_by: 7 }));
    expect(h.said).toEqual([]);
  });

  it('only remembers what the server actually did', () => {
    const h = harness();
    h.announcer.setUser(7);
    // The action was refused (no repository, say), so there is no run to report.
    h.announcer.noteActions([{ type: 'start_task', ok: false, task_id: 4 }]);
    h.announcer.onEvent(runEvent({ type: 'run_done', task_title: 'Fix login', started_by: 7 }));
    expect(h.said).toEqual([]);
  });

  it('stops its pending timer when the panel goes away', () => {
    const h = harness();
    h.announcer.onEvent(questionEvent(1));
    h.announcer.onEvent(questionEvent(2));
    h.announcer.dispose();
    h.advance(ANNOUNCE_GAP_MS * 2);
    expect(h.said).toHaveLength(1);
  });
});

describe('who is listening', () => {
  it('takes the current user from the provider, since a run reports who started it', () => {
    const h = harness();
    h.announcer.setUser(21);
    h.announcer.noteActions([{ type: 'start_task', ok: true, task_id: 4 }]);
    h.announcer.onEvent(runEvent({ type: 'run_done', task_title: 'Fix login', started_by: 21 }));
    expect(h.said).toEqual(["The run on 'Fix login' is done."]);
  });

  // Nobody signed in (the bootstrap has not landed yet): a finished run cannot
  // be checked against anyone, so it is not announced.
  it('says nothing about a finished run before it knows who is here', () => {
    const h = harness();
    h.announcer.noteActions([{ type: 'start_task', ok: true, task_id: 4 }]);
    h.announcer.onEvent(runEvent({ type: 'run_done', task_title: 'Fix login', started_by: 7 }));
    expect(h.said).toEqual([]);
  });
});

describe('an operator job summary', () => {
  const summary = (userId: number, text: string) => ({
    type: 'job_event',
    job_id: 5,
    user_id: userId,
    event: { type: 'summary', summary: text },
  });

  it('is read out for the job owner, as a sentence', () => {
    expect(announcementFor(summary(7, 'Moved four files'), known())).toEqual({
      id: 'job:5:summary',
      text: 'Moved four files.',
    });
  });

  it('is not read out for another person, or for any other job event', () => {
    expect(announcementFor(summary(21, 'Moved four files'), known())).toBeNull();
    expect(announcementFor(summary(7, 'Moved four files'), known({ userId: null }))).toBeNull();
    expect(
      announcementFor({ type: 'job_event', job_id: 5, user_id: 7, event: { type: 'tool_call' } }, known()),
    ).toBeNull();
  });
});
