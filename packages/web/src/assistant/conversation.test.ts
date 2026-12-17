import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AssistantTurnResult } from '../api';
import {
  Conversation,
  initialSnapshot,
  PAUSE_MS,
  PAUSE_QUICK_MS,
  PAUSE_OFFLINE_MS,
  PAUSE_OFFLINE_QUICK_MS,
  RELEASE_TAIL_MS,
  RETRY_MS,
  SILENCE_MS,
  TURN_WATCHDOG_MS,
  type AskStream,
  type ConversationEffects,
  type ConversationSnapshot,
} from './conversation';

// The turn-taking machine on its own: no React, no microphone, no synthesiser,
// and no real clock. Every wait the conversation makes is driven forward by
// hand here, so a 45 second silence or a 100 second watchdog costs nothing.

class FakeClock {
  time = 0;
  private next = 1;
  private timers = new Map<number, { at: number; fn: () => void }>();

  setTimeout(fn: () => void, ms: number): number {
    const id = this.next++;
    this.timers.set(id, { at: this.time + ms, fn });
    return id;
  }

  clearTimeout(id: number): void {
    this.timers.delete(id);
  }

  // Runs every timer due within the window, in the order they come due, letting
  // each one arm more timers as it goes.
  advance(ms: number): void {
    const end = this.time + ms;
    for (;;) {
      let due: [number, { at: number; fn: () => void }] | null = null;
      for (const entry of this.timers) {
        if (entry[1].at > end) continue;
        if (!due || entry[1].at < due[1].at) due = entry;
      }
      if (!due) break;
      this.timers.delete(due[0]);
      this.time = due[1].at;
      due[1].fn();
    }
    this.time = end;
  }
}

const reply = (over: Partial<AssistantTurnResult> = {}): AssistantTurnResult => ({
  session_id: 1,
  turn_id: 1,
  say: 'Two are in review.',
  actions: [],
  ui: [],
  done: false,
  cost_usd: 0,
  ...over,
});

// Let the awaited server turn inside send() run to its end.
const settle = () => new Promise(r => setTimeout(r, 0));

function harness() {
  const clock = new FakeClock();
  const asked: string[] = [];
  const spoken: string[] = [];
  const speakingCalls: boolean[] = [];
  const calls = {
    stopSpeaking: 0,
    startMic: 0,
    stopMic: 0,
    showPanel: 0,
    tick: 0,
    ack: 0,
    standbyTone: 0,
    endSession: 0,
    applyUi: 0,
    confirmWake: 0,
  };
  let pending: { resolve: (r: AssistantTurnResult) => void; reject: (e: unknown) => void } | null = null;
  let stream: AskStream | null = null;
  let finishCurrentSpeech: (() => void) | null = null;
  // The utterance the mouth is on, as speech.ts models it: a streamed one takes
  // more sentences and is not over until endSpeech() closes it and the audio
  // then runs out (finishSpeaking here).
  let mouth: { closed: boolean } | null = null;
  let snap: ConversationSnapshot = initialSnapshot();
  // The microphone effect reports straight back into the machine, which does not
  // exist yet at the point the effects are written down.
  const machine: { conv: Conversation | null } = { conv: null };

  const fx: ConversationEffects = {
    ask: (text, s) => {
      asked.push(text);
      stream = s ?? null;
      return new Promise<AssistantTurnResult>((resolve, reject) => {
        pending = { resolve, reject };
      });
    },
    // Mirrors speech.ts: the returned soft stop reports the utterance as done
    // exactly once, whether the browser finished it or the caller cut it off.
    speak: (text, opts) => {
      spoken.push(text);
      let ended = false;
      const m = { closed: !opts.streaming };
      mouth = m;
      const finish = () => {
        if (ended) return;
        ended = true;
        if (finishCurrentSpeech === finish) finishCurrentSpeech = null;
        if (mouth === m) mouth = null;
        opts.onEnd?.();
      };
      finishCurrentSpeech = finish;
      opts.onStart?.();
      return finish;
    },
    speakMore: text => {
      spoken.push(text);
    },
    endSpeech: () => {
      if (mouth) mouth.closed = true;
    },
    stopSpeaking: () => {
      calls.stopSpeaking++;
    },
    setSpeaking: on => {
      speakingCalls.push(on);
    },
    startMic: () => {
      calls.startMic++;
      machine.conv!.micStarted();
    },
    stopMic: () => {
      calls.stopMic++;
    },
    showPanel: () => {
      calls.showPanel++;
    },
    tick: () => {
      calls.tick++;
    },
    ack: () => {
      calls.ack++;
    },
    standbyTone: () => {
      calls.standbyTone++;
    },
    endSession: () => {
      calls.endSession++;
    },
    applyUi: () => {
      calls.applyUi++;
    },
    confirmWake: () => {
      calls.confirmWake++;
    },
    now: () => clock.time,
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: id => clock.clearTimeout(id),
  };

  const conv = new Conversation(fx, s => {
    snap = s;
  });
  machine.conv = conv;
  conv.synthesisAvailable = true;

  return {
    conv,
    clock,
    asked,
    spoken,
    speakingCalls,
    calls,
    get snap() {
      return snap;
    },
    // One whole utterance the way the ears deliver it: a glimpse, then the phrase.
    say(text: string) {
      conv.onInterim(text.split(' ').slice(0, 2).join(' '));
      conv.onFinal(text);
    },
    // The end of the turn: long enough that both pause lengths have expired.
    pause() {
      clock.advance(PAUSE_MS + 10);
    },
    async reply(over: Partial<AssistantTurnResult> = {}) {
      pending!.resolve(reply(over));
      await settle();
    },
    async fail(err: unknown) {
      pending!.reject(err);
      await settle();
    },
    // The reply as the server writes it, before it is finished.
    delta(text: string) {
      stream!.onDelta(text);
    },
    // What the server sends when the prose it just wrote turns out to have been
    // a lookup rather than the answer.
    resetStream() {
      stream!.onReset();
    },
    get streaming() {
      return !!stream;
    },
    // The mouth has an utterance open and is still taking sentences.
    get mouthOpen() {
      return !!mouth && !mouth.closed;
    },
    finishSpeaking() {
      finishCurrentSpeech?.();
    },
    listen() {
      conv.open({ voice: true });
    },
  };
}

// The machine logs one timing line per turn, and the half-duplex drop below,
// on console.info; kept quiet by default and inspected only by the test that
// is actually about it.
let info: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  info = vi.spyOn(console, 'info').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe('the conversation', () => {
  it('sends everything said before the pause as one turn', () => {
    const h = harness();
    h.listen();
    h.conv.onInterim('move the');
    h.conv.onFinal('move the login task');
    h.clock.advance(100);
    h.conv.onFinal('to ready');
    h.pause();

    expect(h.asked).toEqual(['move the login task to ready']);
    expect(h.snap.state).toBe('thinking');
    expect(h.snap.interim).toBe('');
  });

  it('sends a phrase that already reads as finished almost at once', () => {
    const h = harness();
    h.listen();
    h.conv.onFinal('open the whiteboard');
    h.clock.advance(PAUSE_QUICK_MS + 10);

    expect(h.asked).toEqual(['open the whiteboard']);
  });

  it('waits the full pause for a phrase that is clearly mid-sentence', () => {
    const h = harness();
    h.listen();
    h.conv.onFinal('the login task and');
    h.clock.advance(PAUSE_QUICK_MS + 10);
    expect(h.asked).toEqual([]);

    h.clock.advance(PAUSE_MS);
    expect(h.asked).toEqual(['the login task and']);
  });

  it('drops the wake word said again mid-conversation', () => {
    const h = harness();
    h.listen();
    h.conv.onFinal('hey friday');
    h.pause();

    expect(h.asked).toEqual([]);
    expect(h.snap.interim).toBe('');
    expect(h.snap.turns).toEqual([]);
  });

  it('drops a filler', () => {
    const h = harness();
    h.listen();
    h.conv.onFinal('okay');
    h.pause();

    expect(h.asked).toEqual([]);
    expect(h.snap.turns).toEqual([]);
  });

  it('holds the floor on "wait" and stops the sentence being read out', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();
    await h.reply({ say: 'Two are in review.' });
    expect(h.snap.state).toBe('speaking');

    const before = h.calls.stopSpeaking;
    h.conv.onFinal('wait');
    h.pause();

    expect(h.calls.stopSpeaking).toBeGreaterThan(before);
    expect(h.asked).toEqual(["what's in review"]);
    expect(h.snap.state).toBe('listening');
  });

  it('throws away what was waiting to go out on "never mind"', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();
    h.conv.onFinal('move it to backlog');
    h.pause();
    expect(h.snap.queuedText).toBe('move it to backlog');

    h.conv.onFinal('never mind');
    h.pause();

    expect(h.snap.queuedText).toBe('');
    expect(h.snap.turns.map(t => t.text)).toEqual(["what's in review", 'never mind', 'Okay, dropped.']);
    expect(h.snap.state).toBe('thinking');

    // The reply to the first thing still lands; nothing else goes out after it.
    await h.reply({ say: 'Two are in review.' });
    expect(h.asked).toEqual(["what's in review"]);
  });

  it('answers everything said while it was thinking as one follow-up, and does not read the overtaken reply out', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();

    h.conv.onFinal('and move the login task');
    h.pause();
    h.conv.onFinal('to ready');
    h.pause();
    expect(h.snap.queuedText).toBe('and move the login task to ready');

    await h.reply({ say: 'Two are in review.' });

    expect(h.spoken).toEqual([]);
    expect(h.asked).toEqual(["what's in review", 'and move the login task to ready']);
    expect(h.snap.queuedText).toBe('');
  });

  it('stops speaking when the person talks over it', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();
    await h.reply({ say: 'Two are in review and one is blocked.' });

    const before = h.calls.stopSpeaking;
    h.conv.onInterim('open the login');

    expect(h.calls.stopSpeaking).toBeGreaterThan(before);
    expect(h.snap.state).toBe('listening');
  });

  it('keeps reading when a stray word or two comes through', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();
    await h.reply({ say: 'Two are in review and one is blocked.' });

    const before = h.calls.stopSpeaking;
    h.conv.onInterim('hmm');
    h.conv.onInterim('open the');

    expect(h.calls.stopSpeaking).toBe(before);
    expect(h.snap.state).toBe('speaking');
  });

  it('ends the session on a goodbye and says one last thing', () => {
    const h = harness();
    h.listen();
    h.conv.onFinal("that's all");
    h.pause();

    expect(h.asked).toEqual([]);
    expect(h.calls.endSession).toBe(1);
    expect(h.calls.stopMic).toBe(1);
    expect(h.spoken).toEqual(['Bye for now.']);

    h.finishSpeaking();
    expect(h.snap.state).toBe('closed');
    expect(h.snap.open).toBe(false);
  });

  it('closes when the reply says the conversation is done', async () => {
    const h = harness();
    h.listen();
    h.say("what's waiting on me");
    h.pause();
    await h.reply({ say: 'Nothing is waiting. Bye for now!', done: true });

    h.finishSpeaking();
    expect(h.snap.state).toBe('closed');
    expect(h.snap.open).toBe(false);
    expect(h.snap.voice).toBe(false);
  });

  it('tries again shortly when the server is busy with another turn', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();

    await h.fail({ status: 409, message: 'busy' });
    expect(h.snap.queuedText).toBe("what's in review");
    expect(h.asked).toHaveLength(1);

    h.clock.advance(RETRY_MS + 10);
    expect(h.asked).toEqual(["what's in review", "what's in review"]);
    expect(h.snap.queuedText).toBe('');
  });

  it('releases a turn that never came back', () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();
    expect(h.snap.state).toBe('thinking');

    h.clock.advance(TURN_WATCHDOG_MS + 10);

    expect(h.snap.error).toBe('That took too long; say it again.');
    // The silence timer (120s) has not caught up with the watchdog (100s) yet,
    // so the mic is still open and the released turn lands back in listening.
    expect(h.snap.state).toBe('listening');
    // And the conversation is free again: the next thing said goes straight out.
    void h.conv.send('try again');
    expect(h.asked).toEqual(["what's in review", 'try again']);
  });

  it('keeps the microphone open while a job runs, and the ordinary timer resumes when it ends', () => {
    const h = harness();
    h.listen();
    h.conv.setJobActive(true);

    h.clock.advance(SILENCE_MS * 3);
    expect(h.calls.stopMic).toBe(0);
    expect(h.snap.state).toBe('listening');

    h.conv.setJobActive(false);
    h.clock.advance(SILENCE_MS + 10);
    expect(h.calls.stopMic).toBe(1);
    expect(h.snap.state).toBe('idle');
  });

  it('closes the microphone after a long silence, keeping the panel open', () => {
    const h = harness();
    h.listen();
    expect(h.snap.state).toBe('listening');

    h.clock.advance(SILENCE_MS + 10);

    expect(h.calls.stopMic).toBe(1);
    expect(h.snap.state).toBe('idle');
    expect(h.snap.voice).toBe(false);
    expect(h.snap.open).toBe(true);
  });

  it('does not answer its own voice coming back through the microphone', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();
    await h.reply({ say: 'Two are in review.' });

    // The same sentence heard again while it is still being read out.
    h.conv.onFinal('Two are in review.');
    h.pause();

    expect(h.asked).toEqual(["what's in review"]);
    expect(h.snap.state).toBe('speaking');
  });

  // The echo guard of step 2.1 (docs/voice-fix-plan.md, Finding A): Friday keeps
  // a record of everything it said recently, so its own voice is recognised
  // however late the transcript of it arrives.
  it('does not answer an echo that arrives after the sentence finished', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();
    await h.reply({ say: 'Two are in review.' });
    h.finishSpeaking();

    // The offline engine delivers its transcript seconds later, by which time
    // nothing is being said any more.
    h.clock.advance(2000);
    h.conv.onFinal('Two are in review.');
    h.pause();

    expect(h.asked).toEqual(["what's in review"]);
  });

  it('drops an echo three seconds after the sentence ended', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();
    await h.reply({ say: 'Two are in review.' });
    h.finishSpeaking();

    h.clock.advance(3000);
    h.conv.onFinal('Two are in review.');
    h.pause();

    expect(h.asked).toEqual(["what's in review"]);
  });

  // The guard forgets quickly on purpose: repeating what Friday said back to it
  // ("two are in review?") is a normal thing to do, and after a few seconds the
  // words can only be the person's.
  it('answers the same words said again long after Friday said them', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();
    await h.reply({ say: 'Two are in review.' });
    h.finishSpeaking();

    h.clock.advance(6000);
    h.conv.onFinal('Two are in review.');
    h.pause();

    expect(h.asked).toEqual(["what's in review", 'Two are in review.']);
  });

  it('sends only the person out of an echo with the person mixed into it', async () => {
    const h = harness();
    h.listen();
    h.say('is the draft ready');
    h.pause();
    await h.reply({ say: "I'll let you know once it's done." });
    h.finishSpeaking();

    // One segment holding the tail of Friday's sentence and then the person.
    h.conv.onFinal("I'll let you know once it's done. move it to backlog");
    h.pause();

    expect(h.asked).toEqual(['is the draft ready', 'move it to backlog']);
    expect(h.snap.turns.map(t => t.text)).toEqual([
      'is the draft ready',
      "I'll let you know once it's done.",
      'move it to backlog',
    ]);
  });

  // The utterance as the microphone actually delivered it on 2026-08-29, with
  // the person's words running straight on from Friday's.
  it('strips the echoed opening off a real mixed utterance', async () => {
    const h = harness();
    h.listen();
    h.say('is the draft ready');
    h.pause();
    await h.reply({ say: "I'll let you know once it's done." });
    h.finishSpeaking();

    h.conv.onFinal(
      "I'll let you know once it's done. the draft out of two is ready one of the draft is ready can you move it to back lock or up next",
    );
    h.pause();

    expect(h.asked).toEqual([
      'is the draft ready',
      'the draft out of two is ready one of the draft is ready can you move it to back lock or up next',
    ]);
  });

  it('does not cut its own sentence off when it hears the start of it back', async () => {
    const h = harness();
    h.listen();
    h.say('why did that fail');
    h.pause();
    await h.reply({ say: "I can't see the underlying error." });

    const before = h.calls.stopSpeaking;
    h.conv.onInterim("I can't see the");

    expect(h.calls.stopSpeaking).toBe(before);
    expect(h.snap.state).toBe('speaking');
    expect(h.snap.interim).toBe('');
  });

  // The failure this is really about: the person's transcript is already
  // buffered when Friday's own voice reaches the microphone, and every glimpse
  // of that echo used to restart the pause timer, so the two ended up in the
  // brain as one sentence once the room finally went quiet.
  it('does not let its own voice hold back what the person already said', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();
    await h.reply({ say: 'Two are in review.' });

    h.conv.onFinal('move the login task to ready');
    h.clock.advance(100);
    // The detector reports speech starting again - Friday's own, coming back -
    // before it has any words to show for it.
    h.conv.onInterim('…');
    h.pause();

    expect(h.asked).toEqual(["what's in review", 'move the login task to ready']);
  });

  // The half-duplex safety net (docs/voice-fix-plan.md, step 2.2): the offline
  // engine's detector is told to raise its guard for as long as Friday's voice
  // could plausibly still be in the room, which is the same window EchoGuard
  // already tracks as "audible".
  it('tells the engine when Friday starts and stops speaking', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();
    await h.reply({ say: 'Two are in review.' });

    expect(h.speakingCalls).toEqual([true]);

    h.finishSpeaking();
    expect(h.speakingCalls).toEqual([true, false]);
  });

  it('drops a short clean scrap heard while Friday is still audible', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();
    await h.reply({ say: 'Two are in review and one is blocked.' });

    // A single stray word, not an echo of anything Friday said, but not enough
    // of a request to trust either - Friday keeps reading, undisturbed.
    h.conv.onFinal('yeah');
    h.pause();

    expect(h.asked).toEqual(["what's in review"]);
    expect(h.snap.state).toBe('speaking');
    expect(info.mock.calls.some((c: unknown[]) => String(c[0]).includes('dropped in half-duplex window'))).toBe(true);
  });

  it('still takes a two-word clean final heard while Friday is speaking', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();
    await h.reply({ say: 'Two are in review and one is blocked.' });

    h.conv.onFinal('open that');
    h.pause();

    expect(h.asked).toEqual(["what's in review", 'open that']);
  });

  it('strips the wake word when it is followed by a request', () => {
    const h = harness();
    h.listen();
    h.conv.onFinal('hey friday what is waiting on me');
    h.pause();

    expect(h.asked).toEqual(['what is waiting on me']);
  });

  it('sends on the offline engine with no pause when the phrase reads complete', () => {
    const h = harness();
    h.conv.engine = 'local';
    h.listen();
    h.conv.onFinal('open the whiteboard');
    h.clock.advance(PAUSE_OFFLINE_QUICK_MS + 10);

    expect(h.asked).toEqual(['open the whiteboard']);
  });

  it('sends on the offline engine after 250ms when the phrase may continue', () => {
    const h = harness();
    h.conv.engine = 'local';
    h.listen();
    h.conv.onFinal('the login task and');
    h.clock.advance(PAUSE_OFFLINE_QUICK_MS + 10);
    expect(h.asked).toEqual([]);

    h.clock.advance(PAUSE_OFFLINE_MS);
    expect(h.asked).toEqual(['the login task and']);
  });

  it('sends on the web speech engine with standard pause when the phrase reads complete', () => {
    const h = harness();
    h.conv.engine = 'webspeech';
    h.listen();
    h.conv.onFinal('open the whiteboard');
    h.clock.advance(PAUSE_QUICK_MS + 10);

    expect(h.asked).toEqual(['open the whiteboard']);
  });

  it('sends on the web speech engine after 650ms when the phrase may continue', () => {
    const h = harness();
    h.conv.engine = 'webspeech';
    h.listen();
    h.conv.onFinal('the login task and');
    h.clock.advance(PAUSE_QUICK_MS + 10);
    expect(h.asked).toEqual([]);

    h.clock.advance(PAUSE_MS);
    expect(h.asked).toEqual(['the login task and']);
  });
});

// Step 5.3: standby is its own resting state, distinct from idle (mic off, no
// wake word) and closed (panel shut). The provider tells the machine whether
// the offline engine is listening for "Hey Friday" right now; the machine
// only lets that touch a resting conversation, never one under way.
describe('standby', () => {
  it('drops to standby, with a tone, when a quiet conversation times out with the wake word on', () => {
    const h = harness();
    h.conv.setWakeActive(true);
    h.listen();
    expect(h.snap.state).toBe('listening');

    h.clock.advance(SILENCE_MS + 10);

    expect(h.calls.stopMic).toBe(1);
    expect(h.snap.state).toBe('standby');
    expect(h.snap.voice).toBe(false);
    expect(h.snap.open).toBe(true);
    expect(h.calls.standbyTone).toBe(1);
  });

  it('drops to idle, with no tone, when the same timeout happens without the wake word', () => {
    const h = harness();
    h.listen();

    h.clock.advance(SILENCE_MS + 10);

    expect(h.snap.state).toBe('idle');
    expect(h.calls.standbyTone).toBe(0);
  });

  it('shows standby rather than closed when the panel is closed with the wake word on', () => {
    const h = harness();
    h.conv.open();
    h.conv.setWakeActive(true);
    h.conv.close();

    expect(h.snap.state).toBe('standby');
    expect(h.snap.open).toBe(false);
    // Closing the panel is a choice, not a timeout: no tone for it.
    expect(h.calls.standbyTone).toBe(0);
  });

  it('moves between standby and idle as the wake word comes and goes while resting', () => {
    const h = harness();
    h.conv.open();
    expect(h.snap.state).toBe('idle');

    h.conv.setWakeActive(true);
    expect(h.snap.state).toBe('standby');

    h.conv.setWakeActive(false);
    expect(h.snap.state).toBe('idle');
  });

  it('never lets the wake word touch a conversation under way', () => {
    const h = harness();
    h.listen();
    expect(h.snap.state).toBe('listening');

    h.conv.setWakeActive(true);
    expect(h.snap.state).toBe('listening');
  });
});

// Step 4.2: the brain writes the sentences to be spoken before the marker line
// that carries its actions, and the server sends them on as they are written.
// The whole point is that Friday's first word comes at the first full stop
// rather than at the end of the reply, so these tests are about that boundary,
// about the reply and the prose not disagreeing, and about the prose that
// turned out not to be the answer being taken back.
describe('a reply spoken while it is still being written', () => {
  it('starts speaking at the first sentence, before the reply itself has arrived', () => {
    const h = harness();
    h.listen();
    h.say('what is in review');
    h.pause();
    expect(h.asked).toEqual(['what is in review']);
    expect(h.streaming).toBe(true);

    h.delta('Two are ');
    expect(h.spoken).toEqual([]);
    expect(h.snap.state).toBe('thinking');

    h.delta('in review. Want ');
    expect(h.spoken).toEqual(['Two are in review.']);
    expect(h.snap.state).toBe('speaking');
    expect(h.mouthOpen).toBe(true);
  });

  it('shows the reply on screen as it is written, then replaces it with the real turn', async () => {
    const h = harness();
    h.listen();
    h.say('what is in review');
    h.pause();

    h.delta('Two are ');
    expect(h.snap.turns.at(-1)).toMatchObject({ role: 'assistant', text: 'Two are' });
    h.delta('in review.');
    expect(h.snap.turns.at(-1)).toMatchObject({ role: 'assistant', text: 'Two are in review.' });

    await h.reply({ say: 'Two are in review.', turn_id: 42 });
    const assistantTurns = h.snap.turns.filter(t => t.role === 'assistant');
    expect(assistantTurns).toHaveLength(1);
    expect(assistantTurns[0].id).toBe(42);
  });

  it('speaks only what is left of the reply when it lands, in the same breath', async () => {
    const h = harness();
    h.listen();
    h.say('what is in review');
    h.pause();
    h.delta('Two are in review. ');
    expect(h.spoken).toEqual(['Two are in review.']);

    await h.reply({ say: 'Two are in review. Want me to open one?' });
    expect(h.spoken).toEqual(['Two are in review.', 'Want me to open one?']);
    // Still Friday's turn: the mouth is closed but the audio has not run out.
    expect(h.snap.state).toBe('speaking');
    expect(h.mouthOpen).toBe(false);

    h.finishSpeaking();
    expect(h.snap.state).toBe('listening');
  });

  it('says nothing more when the reply is not what was streamed, rather than repeating itself', async () => {
    const h = harness();
    h.listen();
    h.say('what is in review');
    h.pause();
    h.delta('Working on it. ');
    expect(h.spoken).toEqual(['Working on it.']);

    await h.reply({ say: 'Two are in review.' });
    expect(h.spoken).toEqual(['Working on it.']);
    h.finishSpeaking();
    expect(h.snap.state).toBe('listening');
  });

  it('takes back prose that turned out to be a lookup rather than the answer', async () => {
    const h = harness();
    h.listen();
    h.say('what is in review');
    h.pause();
    h.delta('Let me check. ');
    expect(h.spoken).toEqual(['Let me check.']);

    h.resetStream();
    expect(h.snap.turns.filter(t => t.role === 'assistant')).toEqual([]);
    expect(h.snap.state).toBe('thinking');

    await h.reply({ say: 'Two are in review.' });
    expect(h.spoken).toEqual(['Let me check.', 'Two are in review.']);
  });

  it('does not speak the rest of a reply the person cut off mid-sentence', async () => {
    const h = harness();
    h.listen();
    h.say('what is in review');
    h.pause();
    h.delta('Two are in review. ');
    h.conv.onInterim('actually open the login task');
    expect(h.snap.state).toBe('listening');

    await h.reply({ say: 'Two are in review. Want me to open one?' });
    expect(h.spoken).toEqual(['Two are in review.']);
    expect(h.snap.state).toBe('listening');
  });

  it('speaks the whole reply the old way when nothing was streamed', async () => {
    const h = harness();
    h.listen();
    h.say('what is in review');
    h.pause();

    await h.reply({ say: 'Two are in review.' });
    expect(h.spoken).toEqual(['Two are in review.']);
    expect(h.snap.state).toBe('speaking');
  });

  it('does not speak a streamed reply while the panel is only being typed in', async () => {
    const h = harness();
    h.conv.open();
    void h.conv.send('what is in review');
    h.delta('Two are in review. ');
    expect(h.spoken).toEqual([]);
    expect(h.snap.turns.at(-1)).toMatchObject({ role: 'assistant', text: 'Two are in review.' });

    await h.reply({ say: 'Two are in review.' });
    expect(h.spoken).toEqual([]);
    expect(h.snap.state).toBe('idle');
  });
});

// Step 5.2: a fuzzy wake hit is only worth remembering once the conversation
// it opened actually sent a request - see LocalListener.confirmPendingWakeSpelling
// in localSpeech.ts, which is what the provider calls through this effect. A
// fuzzy hit on ordinary room noise that never leads to a real turn must never
// teach itself into a permanent wake word.
describe('confirming the wake spelling', () => {
  it('confirms it once the wake hit that opened the conversation sends its first request', () => {
    const h = harness();
    h.conv.onWake('what is waiting on me');
    h.clock.advance(60);

    expect(h.asked).toEqual(['what is waiting on me']);
    expect(h.calls.confirmWake).toBe(1);
  });

  it('does not confirm a bare wake word until something is actually said and sent', () => {
    const h = harness();
    h.conv.onWake('');
    expect(h.calls.confirmWake).toBe(0);

    h.say('what is waiting on me');
    h.pause();

    expect(h.asked).toEqual(['what is waiting on me']);
    expect(h.calls.confirmWake).toBe(1);
  });

  it('confirms only the first request after a wake, never the turns that follow it', async () => {
    const h = harness();
    h.conv.onWake('what is waiting on me');
    h.clock.advance(60);
    expect(h.calls.confirmWake).toBe(1);

    await h.reply({ say: 'Two are waiting.' });
    h.conv.onFinal('move it to backlog');
    h.pause();

    expect(h.asked).toEqual(['what is waiting on me', 'move it to backlog']);
    expect(h.calls.confirmWake).toBe(1);
  });

  it('never confirms a conversation that was opened without a wake word', () => {
    const h = harness();
    h.listen();
    h.say('what is waiting on me');
    h.pause();

    expect(h.asked).toEqual(['what is waiting on me']);
    expect(h.calls.confirmWake).toBe(0);
  });
});

// Step 6.2: the line Friday says without being asked. Which events are worth
// one is decided in proactive.ts; what the machine does with it is here.
describe('saying something without being asked', () => {
  const LINE = "The ticket 'Fix the login redirect' is ready in Plan. Want me to confirm it?";

  it('speaks it, puts it in the conversation, and starts the quiet timer again', () => {
    const h = harness();
    h.listen();
    // Most of the way through the silence that would close the mic.
    h.clock.advance(SILENCE_MS - 1000);

    h.conv.announce(LINE);

    expect(h.spoken).toEqual([LINE]);
    expect(h.snap.state).toBe('speaking');
    const last = h.snap.turns.at(-1)!;
    expect(last).toMatchObject({ role: 'assistant', text: LINE, actions: [] });
    expect(last.id).toBeLessThan(0);

    // The mic would have closed a second later had the announcement not
    // counted as somebody being spoken to.
    h.clock.advance(2000);
    expect(h.calls.stopMic).toBe(0);
    expect(h.snap.voice).toBe(true);

    h.finishSpeaking();
    expect(h.snap.state).toBe('listening');
  });

  // The line ends in a question, so the "yes" that answers it has to read as an
  // answer rather than as the filler a bare yes would otherwise be.
  it('leaves a yes after it meaning yes', () => {
    const h = harness();
    h.listen();
    h.conv.announce(LINE);
    h.finishSpeaking();
    // Out of the window in which a one-word answer is still taken for the tail
    // of Friday's own voice coming back through the microphone.
    h.clock.advance(5000);

    h.say('yes');
    h.pause();

    expect(h.asked).toEqual(['yes']);
  });

  it('says nothing when there is nobody listening', () => {
    const h = harness();
    // The panel was never opened.
    h.conv.announce(LINE);
    expect(h.spoken).toEqual([]);
    expect(h.snap.turns).toEqual([]);

    // Open, but being typed into with the ear off: still not a conversation.
    h.conv.open();
    h.conv.announce(LINE);
    expect(h.spoken).toEqual([]);
    expect(h.snap.turns).toEqual([]);
  });

  // Standby is a conversation waiting to happen, so an announcement wakes it
  // the way the wake word does: the window comes forward and the mic opens,
  // and only then is the line spoken into it.
  it('brings the panel back when the conversation is standing by', () => {
    const h = harness();
    h.conv.setWakeActive(true);
    expect(h.snap.state).toBe('standby');

    h.conv.announce(LINE);

    expect(h.calls.showPanel).toBe(1);
    expect(h.calls.startMic).toBe(1);
    expect(h.snap.open).toBe(true);
    expect(h.snap.voice).toBe(true);
    expect(h.spoken).toEqual([LINE]);

    h.finishSpeaking();
    expect(h.snap.state).toBe('listening');
  });

  // Everything Friday says goes past the echo guard, or the microphone hears
  // the announcement, takes it for a request, and answers it.
  it('is not heard as something the person said', () => {
    const h = harness();
    h.listen();
    h.conv.announce(LINE);
    h.finishSpeaking();

    h.conv.onFinal('the ticket fix the login redirect is ready in plan');
    h.pause();

    expect(h.asked).toEqual([]);
  });

  it('stops the moment the person talks over it', () => {
    const h = harness();
    h.listen();
    h.conv.announce(LINE);

    h.conv.onInterim('no not that one');

    expect(h.calls.stopSpeaking).toBe(1);
    expect(h.snap.state).toBe('listening');
  });

  it('acknowledges a voice request with ackTick()', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();

    expect(h.calls.ack).toBe(1);
    expect(h.asked).toEqual(["what's in review"]);
  });

  it('does not acknowledge a typed message', async () => {
    const h = harness();
    h.conv.open({ voice: false });
    void h.conv.send("what's in review");

    // wait for send to process
    await settle();

    expect(h.calls.ack).toBe(0);
  });

  it('does not acknowledge a 409 retry', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.pause();

    expect(h.calls.ack).toBe(1);

    await h.fail({ status: 409, message: 'busy' });
    expect(h.calls.ack).toBe(1);

    h.clock.advance(RETRY_MS + 10);
    expect(h.calls.ack).toBe(1); // Should not increase on retry
    expect(h.asked).toEqual(["what's in review", "what's in review"]);
  });
});

// Task #145: every surface loads the server's history when it opens, and the
// full-screen page opens one the moment it is navigated to - with the box
// focused, so the person can be typing before that fetch has landed. A history
// that arrives late must not take their turn away.
describe('loading the server history', () => {
  const past = [
    { id: 1, role: 'user' as const, text: 'what is in review', actions: [], created_at: '' },
    { id: 2, role: 'assistant' as const, text: 'Two are.', actions: [], created_at: '' },
  ];

  it('shows the conversation the server remembers when nothing has happened yet', () => {
    const h = harness();
    h.conv.loadHistory(past);

    expect(h.snap.turns.map(t => t.text)).toEqual(['what is in review', 'Two are.']);
  });

  it('drops a history that lands after the person has already sent something', async () => {
    const h = harness();
    h.conv.open();
    void h.conv.send('a message typed on the full-screen page');

    // The fetch that the surface started on open finally comes back, knowing
    // nothing of the turn sent since.
    h.conv.loadHistory([]);
    expect(h.snap.turns.map(t => t.text)).toEqual(['a message typed on the full-screen page']);

    await h.reply({ say: 'I am listening.' });
    expect(h.snap.turns.map(t => t.text)).toEqual(['a message typed on the full-screen page', 'I am listening.']);
  });

  it('drops a history shorter than what is on screen once the turn is over', async () => {
    const h = harness();
    h.conv.open();
    void h.conv.send('hello');
    await h.reply({ say: 'Hello yourself.' });

    h.conv.loadHistory([]);
    expect(h.snap.turns.map(t => t.text)).toEqual(['hello', 'Hello yourself.']);
  });

  it('still takes a history that has caught up with the turn', async () => {
    const h = harness();
    h.conv.open();
    void h.conv.send('hello');
    await h.reply({ say: 'Hello yourself.' });

    const server = [
      { id: 7, role: 'user' as const, text: 'hello', actions: [], created_at: '' },
      { id: 8, role: 'assistant' as const, text: 'Hello yourself.', actions: [], created_at: '' },
    ];
    h.conv.loadHistory(server);
    expect(h.snap.turns.map(t => t.id)).toEqual([7, 8]);
  });
});

// Push to talk: the desktop hotkey held down and then let go. "Release to stop"
// has to mean the sentence ends there, however much of the usual pause was left,
// and the microphone has to close behind it - but not before the transcriber has
// handed over what it was already working on.
describe('a released push-to-talk hotkey', () => {
  it('sends what was already heard at once rather than waiting out the pause', async () => {
    const h = harness();
    h.listen();
    h.say('move the login task to ready');
    h.clock.advance(50); // nowhere near PAUSE_MS

    h.conv.endUtterance();

    expect(h.asked).toEqual(['move the login task to ready']);
    expect(h.calls.stopMic).toBe(1);
    expect(h.snap.voice).toBe(false);
    await h.reply();
  });

  it('waits for a final that is still being transcribed, then sends that', async () => {
    const h = harness();
    h.listen();

    h.conv.endUtterance();
    expect(h.asked).toEqual([]);
    expect(h.snap.voice).toBe(true); // still listening for the tail
    expect(h.calls.stopMic).toBe(0);

    h.conv.onFinal("what's waiting on me");
    expect(h.asked).toEqual(["what's waiting on me"]);
    expect(h.calls.stopMic).toBe(1);
    expect(h.snap.voice).toBe(false);
    await h.reply();
  });

  it('gives up on the tail after RELEASE_TAIL_MS and closes the mic', () => {
    const h = harness();
    h.listen();

    h.conv.endUtterance();
    h.clock.advance(RELEASE_TAIL_MS - 10);
    expect(h.snap.voice).toBe(true);

    h.clock.advance(20);
    expect(h.snap.voice).toBe(false);
    expect(h.calls.stopMic).toBe(1);
    expect(h.asked).toEqual([]);
  });

  it('does nothing when the microphone was not listening in the first place', () => {
    const h = harness();
    h.conv.open();

    h.conv.endUtterance();

    expect(h.calls.stopMic).toBe(0);
    expect(h.snap.state).toBe('idle');
  });

  it('leaves the panel and the answer alone while Friday works on it', async () => {
    const h = harness();
    h.listen();
    h.say("what's in review");
    h.conv.endUtterance();

    expect(h.snap.open).toBe(true);
    expect(h.snap.state).toBe('thinking');

    await h.reply({ say: 'Two are in review.' });
    expect(h.spoken).toEqual(['Two are in review.']);
  });

  // The hold that follows a release inside the tail window is the dangerous one:
  // the old release is still owed a final, and if it is allowed to collect it the
  // microphone the person is holding down right now is the one that gets closed.
  it('cancels a pending tail when the hotkey is pressed again inside it', () => {
    const h = harness();
    h.listen();
    h.conv.endUtterance();
    h.clock.advance(RELEASE_TAIL_MS - 200);

    h.listen(); // held down again, well inside the old tail
    h.clock.advance(400); // the old tail timer would have fired in here

    expect(h.snap.voice).toBe(true);
    expect(h.calls.stopMic).toBe(0);
    // And the new hold is back on the ordinary rhythm, not still on a hair trigger.
    h.say('move the login task');
    expect(h.asked).toEqual([]);
    h.pause();
    expect(h.asked).toEqual(['move the login task']);
  });

  it('keeps the new hold listening when the last release’s final lands late', async () => {
    const h = harness();
    h.listen();
    h.conv.endUtterance();
    h.listen(); // pressed again before anything was transcribed

    h.conv.onFinal("what's waiting on me");

    // The late final still goes, on the pause the new hold is entitled to - and it
    // does not take the microphone with it.
    expect(h.snap.voice).toBe(true);
    expect(h.calls.stopMic).toBe(0);
    expect(h.asked).toEqual([]);
    h.pause();
    expect(h.asked).toEqual(["what's waiting on me"]);
    expect(h.snap.voice).toBe(true);
    await h.reply();
  });

  it('forgets the release when the next conversation starts', () => {
    const h = harness();
    h.listen();
    h.conv.endUtterance();
    h.clock.advance(RELEASE_TAIL_MS + 10);

    h.listen();
    h.say('move the login task');
    // Back to the ordinary rhythm: nothing goes before the pause is out.
    expect(h.asked).toEqual([]);
    h.pause();
    expect(h.asked).toEqual(['move the login task']);
  });
});
