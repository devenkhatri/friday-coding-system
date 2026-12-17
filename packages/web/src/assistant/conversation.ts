// The turn-taking machine: every decision the assistant makes about a spoken
// conversation, with no React and no browser in it.
//
// What lives here is the rhythm of talking - when a buffered phrase has waited
// long enough to be sent, what is a request and what is a filler, what happens
// to something said while Friday is still thinking, when Friday's own voice has
// come back through the microphone, and when the person has taken the floor.
// What does not live here is anything only a browser can do: the microphone,
// the synthesiser, the network, the screen. Those arrive as ConversationEffects,
// and time arrives as an injected clock, so the whole machine can be driven by a
// test at whatever speed the test likes.

import type { AssistantTurn, AssistantTurnResult } from '../api';
import { isGoodbye } from './speech';
import { matchWake } from './wakePhrase';
import { classify, looksComplete } from './turns';
import { turnTiming } from './timing';
import { EchoGuard, spokenWords } from './echo';

// 'standby' is the resting state while the wake word is listening: the mic is
// not open for a conversation, but the ear is not off either. It replaces
// 'idle' or 'closed' wherever the person is not actively talking - see
// setWakeActive() and restState().
export type ConversationState = 'closed' | 'idle' | 'listening' | 'thinking' | 'speaking' | 'standby';

// How long the mic waits after the last final phrase before sending it.
// For Web Speech: the recognizer reports words in pieces, so the pause gives it
// time to collect a complete sentence. 200 ms for a phrase that reads finished,
// 650 ms for one that may continue.
export const PAUSE_MS = 650;
export const PAUSE_QUICK_MS = 200;
// For the offline engine: the detector already waited for silence and delivered
// a whole utterance, so the pause is just enough for the final pass to land.
// 0 ms when the phrase reads finished (instant send), 250 ms otherwise.
export const PAUSE_OFFLINE_MS = 250;
export const PAUSE_OFFLINE_QUICK_MS = 0;
// Push-to-talk: how long a released hotkey waits for the transcriber to finish
// the audio it was given. The offline detector only calls an utterance over 800 ms
// after the voice stops, and the worker then needs a moment of its own, so a
// shorter wait than this would throw away the last thing said.
export const RELEASE_TAIL_MS = 2500;
// A quiet conversation closes its mic after this; the session itself stays
// resumable, so the next open picks up where it left off. Long enough that
// "keep an eye on it, I'll look at the board" does not lose the conversation
// before the person speaks again.
export const SILENCE_MS = 120_000;
// A turn that never comes back (server hang, lost speech end) must not lock the
// conversation: after this long it is released and the person is told.
export const TURN_WATCHDOG_MS = 100_000;
// The server is still on the previous request (another tab, a slow tool): wait
// this long and try again rather than losing what was said.
export const RETRY_MS = 2500;
// How many words of the person's own have to be heard before Friday stops
// mid-sentence. Fewer than this is a stray word or the start of an echo, and
// cutting the reply off for one of those is worse than finishing it.
export const BARGE_IN_WORDS = 3;

export interface SpeakOptions {
  onStart?: () => void;
  onEnd?: () => void;
  // More sentences of this same utterance are still to come, so it is not over
  // when the text given here runs out - it is over when endSpeech() says so.
  streaming?: boolean;
}

// The reply as the server writes it (step 4.2) rather than all at once when it
// is finished.
export interface AskStream {
  onDelta(text: string): void;
  // What was written so far was not the answer after all - that reply turned
  // out to be a lookup - so it is taken back and the real one is still coming.
  onReset(): void;
}

// Everything the machine cannot do itself. The provider implements these with
// the real browser and the real server behind them.
export interface ConversationEffects {
  // One server turn, screenshot second pass included. When a stream is passed,
  // the reply is reported as it is written.
  ask(text: string, stream?: AskStream): Promise<AssistantTurnResult>;
  speak(text: string, opts: SpeakOptions): () => void; // returns a soft stop
  speakMore(text: string): void; // another sentence of the utterance in progress
  endSpeech(): void; // no more sentences are coming for it
  stopSpeaking(): void;
  // The half-duplex safety net (step 2.2): told true the instant Friday's voice
  // starts and false the instant it stops, so the offline engine's detector can
  // be made stricter for exactly that long. The Web Speech path has nothing to
  // do with this and ignores it.
  setSpeaking(on: boolean): void;
  startMic(): void;
  stopMic(): void;
  // Bring the window and the panel forward in voice mode, the way the wake word
  // does. announce() needs it when something worth saying happens while the
  // conversation is standing by (step 6.2).
  showPanel(): void;
  tick(): void; // the hand-back sound
  ack(): void; // the acknowledgment sound when Friday hears a voice request
  standbyTone(): void; // the tone when a quiet conversation drops to standby
  endSession(): void; // POST /api/assistant/end
  applyUi(r: AssistantTurnResult): void;
  // Step 5.2: the spelling a wake hit matched on is only worth remembering
  // once the conversation it opened actually sent a request - see onWake()
  // and send() below, and LocalListener.confirmPendingWakeSpelling(), which is
  // what actually knows which spelling that was. A no-op on the Web Speech
  // path, which has no wake word of its own to confirm.
  confirmWake(): void;
  now(): number;
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

export interface ConversationSnapshot {
  state: ConversationState;
  voice: boolean; // mic on (conversation mode) vs typing only
  open: boolean;
  interim: string; // what the mic hears right now
  turns: AssistantTurn[];
  error: string | null;
  queuedText: string; // what was said while Friday was still busy; goes next
}

export const initialSnapshot = (): ConversationSnapshot => ({
  state: 'closed',
  voice: false,
  open: false,
  interim: '',
  turns: [],
  error: null,
  queuedText: '',
});

// One line per turn, in the Electron log alongside every other "friday voice"
// line (see main.ts), with however much of the timeline this turn actually
// reached: a typed turn or one Friday never got to speak reports less than a
// full spoken one, but every turn reports something.
function emitTurnTiming(): void {
  const t = turnTiming.flush();
  if (Object.keys(t).length) console.info('[friday voice] turn ' + JSON.stringify(t));
}

interface RequestError {
  status?: number;
  message?: string;
}

// Where the prose written so far can be cut for speaking: after the last . ! ?
// or line break that ends a sentence, so nothing is handed to the mouth
// half-written. Initials and the usual abbreviations are not sentence ends -
// "e.g." spoken on its own is a stutter in the middle of a reply.
const ABBREVIATION = /(?:^|\s)(?:[A-Za-z]|Mr|Mrs|Ms|Dr|Prof|St|vs|etc|e\.g|i\.e|no|approx)\.$/i;

export function lastSentenceEnd(text: string): number {
  let at = -1;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch !== '.' && ch !== '!' && ch !== '?' && ch !== '…' && ch !== '\n') continue;
    let end = i;
    while (end + 1 < text.length && '.!?…\n'.includes(text[end + 1])) end++;
    const after = text[end + 1];
    if (ch !== '\n' && after !== undefined && !/\s/.test(after)) continue;
    if (ABBREVIATION.test(text.slice(0, end + 1))) continue;
    at = end + 1;
    i = end;
  }
  return at;
}

// What is left of the reply's final text after everything already spoken from
// the stream. The two are normally the same words, because the brain is told to
// repeat its spoken prose in `say`, so what is left is usually only what the
// server added afterwards (an action that failed, and why). When they do not
// line up at all the model wrote something different after speaking, and saying
// the whole of `say` would say the first half of it twice, so nothing more is
// spoken and the written reply stands on screen.
export function remainderOfSay(say: string, spoken: string): string {
  const target = say.replace(/\s+/g, ' ').trim();
  const already = spoken.replace(/\s+/g, ' ').trim();
  if (!already) return target;
  if (!target.toLowerCase().startsWith(already.toLowerCase())) return '';
  return target.slice(already.length).trim();
}

// The reply while it is still arriving: what has been written, what has been
// handed to the mouth, and the turn standing in for it on screen.
interface StreamedReply {
  turn: AssistantTurn;
  written: string;
  spoken: string;
  buffer: string;
  // The mouth has an utterance open and taking more sentences.
  open: boolean;
  // The person took the floor: nothing more of this reply is spoken.
  cut: boolean;
}

export class Conversation {
  // Whether there is a mouth to speak with; the provider knows and sets it.
  synthesisAvailable = false;

  // Which engine the provider is using: 'local' (offline, desktop) or 'webspeech'
  // (browser). This controls the pause timer before sending: the offline engine
  // has already waited for silence and delivered a whole utterance, so it sends
  // faster.
  engine: 'local' | 'webspeech' = 'webspeech';

  private readonly fx: ConversationEffects;
  private readonly onChange: (s: ConversationSnapshot) => void;

  private snap: ConversationSnapshot = initialSnapshot();

  // Phrases heard since the last send, waiting for the pause that ends the turn.
  private pending: string[] = [];
  // Things said while Friday was busy; they go out together as one follow-up.
  private queued: string[] = [];
  private pauseTimer: number | null = null;
  private silenceTimer: number | null = null;
  // Push-to-talk: the hotkey has been let go, so the sentence is over and the
  // only thing still owed is whatever the transcriber is mid-way through.
  private released = false;
  private releaseTimer: number | null = null;
  private jobActive = false;
  private stopSpeech: (() => void) | null = null;
  // What Friday has said out loud lately, so its own voice coming back through
  // the microphone is recognised however late it arrives.
  private readonly echo = new EchoGuard();
  private lastSaid = '';
  private busy = false;
  // Whether the offline engine is listening for the wake word right now (the
  // provider tells us via setWakeActive whenever LocalListener's mode changes).
  // It only matters while nothing else is going on - a live conversation is
  // never interrupted by it - which is what restState() decides.
  private wakeActive = false;
  // Set by onWake() and consumed by the next real send() (step 5.2): whether
  // the wake hit that opened this stretch of conversation still needs its
  // spelling confirmed. A false positive should not teach itself just because
  // the panel opened - only once the words that followed it are actually
  // trusted enough to become a request is the spelling worth remembering.
  private wakeConfirmPending = false;
  // The reply being streamed, from the first delta until the mouth is done with
  // it, and what to run once that mouth reports the utterance finished.
  private stream: StreamedReply | null = null;
  private afterSpeech: (() => void) | null = null;
  // How many things Friday has said on its own (step 6.2). Only used to keep
  // their turn ids apart, since two announcements made in the same millisecond
  // would otherwise be the same row on screen.
  private announced = 0;

  constructor(fx: ConversationEffects, onChange: (s: ConversationSnapshot) => void) {
    this.fx = fx;
    this.onChange = onChange;
  }

  get snapshot(): ConversationSnapshot {
    return this.snap;
  }

  // ---------- what the microphone reports ----------

  onInterim(text: string): void {
    const now = this.fx.now();
    if (text && !this.holdsTheFloor(text, now)) return;
    this.snap = { ...this.snap, interim: text };
    if (text) {
      // Still talking: whatever was about to be sent waits for the real pause.
      this.clearPause();
    } else if (this.pending.length && this.pauseTimer === null) {
      // The detector changed its mind (a misfire): the buffered text still has to go.
      const pendingText = this.pending.join(' ');
      const isComplete = looksComplete(pendingText);
      const pauseMs =
        this.engine === 'local'
          ? isComplete
            ? PAUSE_OFFLINE_QUICK_MS
            : PAUSE_OFFLINE_MS
          : isComplete
            ? PAUSE_QUICK_MS
            : PAUSE_MS;
      this.armPause(pauseMs);
    }
    // Speaking over Friday cuts it off for good: the person has the floor, and
    // the rest of that sentence is on screen if they want it.
    if (this.stopSpeech && spokenWords(text).length >= BARGE_IN_WORDS) {
      this.cutSpeechOff();
      this.snap = { ...this.snap, state: 'listening' };
    }
    this.armSilence();
    this.emit();
  }

  onFinal(text: string): void {
    if (!text) return;
    const now = this.fx.now();
    const heard = this.echo.judge(text, now);
    // Friday's own voice, however late it arrived: it was never a turn.
    if (heard.kind === 'echo') return;
    // Friday's sentence and the person's request caught in one segment: only the
    // person's half is heard, shown and sent.
    const said = heard.text.trim();
    if (!said) return;
    // The half-duplex safety net (step 2.2): a clean-looking scrap of a word,
    // heard while Friday is still audible in the room, is more likely the tail
    // of its own voice slipping past the word-overlap test than a real, separate
    // thing the person said. "Wait" and "never mind" are kept regardless of
    // length - stopping Friday the instant it is asked to matters more here
    // than the false positives this window is meant to catch.
    const fridayAsked = /\?\s*$/.test(this.lastSaid);
    const kind = classify(said, fridayAsked);
    if (
      heard.kind === 'clean' &&
      this.echo.audible(now) &&
      spokenWords(said).length < 2 &&
      kind !== 'wait' &&
      kind !== 'nevermind'
    ) {
      console.info(`[friday voice] dropped in half-duplex window: "${said}"`);
      return;
    }
    if (this.stopSpeech) this.cutSpeechOff();
    this.pending.push(said);
    this.snap = { ...this.snap, interim: '' };
    // The hotkey is already up and this is the tail of what was said into it:
    // there is no pause left to wait for, so it goes now.
    if (this.released) {
      this.flushPending();
      this.closeAfterRelease();
      this.emit();
      return;
    }
    const isComplete = looksComplete(this.pending.join(' '));
    const pauseMs =
      this.engine === 'local'
        ? isComplete
          ? PAUSE_OFFLINE_QUICK_MS
          : PAUSE_OFFLINE_MS
        : isComplete
          ? PAUSE_QUICK_MS
          : PAUSE_MS;
    this.armPause(pauseMs);
    this.armSilence();
    this.emit();
  }

  // Whether a glimpse of speech is the person's to act on. Only text judged
  // wholly clean counts: an echo, or the person with Friday's words still stuck
  // to the front, must not cut the reply off - and, more quietly but worse, must
  // not keep restarting the pause timer of something the person already said,
  // which is how a real request and the echo that followed it ended up in the
  // brain as one sentence.
  private holdsTheFloor(text: string, now: number): boolean {
    if (this.echo.judge(text, now).kind !== 'clean') return false;
    // The detector's speech-start marker carries no words to judge by, so while
    // Friday can still be heard in the room it is taken for Friday.
    return !this.echo.audible(now) || spokenWords(text).length > 0;
  }

  // "Hey Friday, move the login task to ready": open, listen, and if something
  // followed the wake word, treat it as the first thing said.
  onWake(rest: string): void {
    this.wakeConfirmPending = true;
    this.open({ voice: true });
    if (rest) {
      this.pending = [rest];
      this.fx.setTimeout(() => this.flushPending(), 50);
    }
  }

  onMicError(err: string): void {
    this.snap = {
      ...this.snap,
      error: err === 'not-allowed' ? 'Microphone access was blocked. Allow it and try again.' : `Microphone: ${err}`,
    };
    this.closeMic();
    this.snap = { ...this.snap, state: this.restState() };
    this.emit();
  }

  // The provider reports back what happened to the microphone it was asked for:
  // running, never started at all, or dropped after it looked like it started.
  micStarted(): void {
    this.snap = { ...this.snap, voice: true, state: 'listening' };
    this.armSilence();
    this.emit();
  }

  micUnavailable(message: string): void {
    this.snap = { ...this.snap, error: message };
    this.emit();
  }

  micStopped(): void {
    this.snap = { ...this.snap, voice: false, state: this.restState() };
    this.emit();
  }

  // The provider tells us whenever the offline engine's mode changes, so the
  // resting state between conversations can show standby rather than idle or
  // closed wherever the ear is not actually off (step 5.3). This never touches
  // an active conversation - only the states that mean "nothing is happening
  // right now" - so a person mid-sentence never sees their own turn flicker.
  setWakeActive(active: boolean): void {
    if (this.wakeActive === active) return;
    this.wakeActive = active;
    if (this.snap.voice) return;
    if (this.snap.state !== 'idle' && this.snap.state !== 'closed' && this.snap.state !== 'standby') return;
    this.snap = { ...this.snap, state: this.restState() };
    this.emit();
  }

  // What "nothing is happening" looks like right now: standby whenever the
  // wake word is listening (whether or not the panel happens to be open),
  // otherwise idle with the panel open or closed with it shut.
  private restState(open: boolean = this.snap.open): ConversationState {
    if (this.wakeActive) return 'standby';
    return open ? 'idle' : 'closed';
  }

  // ---------- what the person asks for ----------

  open(opts: { voice?: boolean } = {}): void {
    this.snap = { ...this.snap, open: true, state: this.restState(true) };
    if (opts.voice) this.startMic();
    this.emit();
  }

  close(): void {
    this.cutSpeechOff();
    this.closeMic();
    this.snap = { ...this.snap, open: false, state: this.restState(false) };
    this.emit();
  }

  toggleVoice(): void {
    this.setVoice(!this.snap.voice);
  }

  setVoice(on: boolean): void {
    if (on) {
      this.startMic();
      this.emit();
      return;
    }
    if (!this.snap.voice) return;
    this.closeMic();
    this.snap = { ...this.snap, state: this.restState() };
    this.emit();
  }

  // Push-to-talk's other half: the hotkey has been let go. "Release to stop"
  // means the sentence ends here rather than after the pause a free-running
  // conversation waits out - so whatever has already been transcribed goes at
  // once, and if the transcriber is still working on the audio just captured,
  // the final it is about to produce goes the moment it arrives. The microphone
  // closes behind either, which is what makes a released key feel released.
  endUtterance(): void {
    if (!this.snap.voice || this.released) return;
    this.released = true;
    this.clearPause();
    if (this.pending.length) {
      // Send first, close the ear after: the turn has to see that it was spoken
      // (see send()) so its answer is read out rather than only written down.
      this.flushPending();
      this.closeAfterRelease();
      return;
    }
    this.releaseTimer = this.fx.setTimeout(() => {
      this.releaseTimer = null;
      this.closeAfterRelease();
    }, RELEASE_TAIL_MS);
  }

  // The ear goes quiet after a released hotkey, leaving the panel and whatever
  // Friday is already doing about it alone.
  private closeAfterRelease(): void {
    this.clearRelease();
    if (!this.snap.voice) return;
    this.closeMic();
    // A turn already on its way owns the state; this only has to stop the ear.
    if (this.snap.state !== 'thinking' && this.snap.state !== 'speaking') {
      this.snap = { ...this.snap, state: this.restState() };
    }
    this.emit();
  }

  private clearRelease(): void {
    this.released = false;
    if (this.releaseTimer === null) return;
    this.fx.clearTimeout(this.releaseTimer);
    this.releaseTimer = null;
  }

  endConversation(): void {
    this.fx.endSession();
    this.snap = { ...this.snap, turns: [] };
    this.close();
  }

  // The conversation as the server remembers it, loaded whenever a surface
  // opens. It is the whole history, so there is nothing to merge - it replaces
  // what is on screen.
  //
  // Except when it has been overtaken. The fetch is a round trip, and the
  // person can be typing into the box before it lands - which is exactly what
  // the full-screen page invites, since it opens the conversation and focuses
  // the box the moment it is navigated to. A load that comes back after they
  // have started talking is stale by definition, and applying it would wipe the
  // turn they just sent. Dropping it costs nothing: the next surface to open
  // reads the server again, and by then it has the turn too.
  loadHistory(turns: AssistantTurn[]): void {
    if (this.busy || this.snap.turns.length > turns.length) return;
    this.setTurns(turns);
  }

  // The history applied unconditionally. Only loadHistory and the tests that
  // stage a conversation should reach for this.
  setTurns(turns: AssistantTurn[]): void {
    this.snap = { ...this.snap, turns };
    this.emit();
  }

  // Something went wrong outside the machine (a click Friday asked for that was
  // not on the screen after all); the person should still hear about it.
  reportError(message: string): void {
    this.snap = { ...this.snap, error: message };
    this.emit();
  }

  // One line Friday says on its own, with no brain round-trip behind it: a
  // ticket it was asked to draft is written, a run is stuck on a question, a run
  // it started has ended (step 6.2). Which events earn a line is decided in
  // proactive.ts; all this does is say it and put it in the conversation.
  //
  // It is silent unless there is somebody there to hear it: a panel being typed
  // into with no ear listening is not a conversation, and neither is a closed
  // one. Standby is - the wake word is listening, the person is a word away -
  // so the line brings the panel back the way "Hey Friday" would, and is spoken
  // into it.
  //
  // Nothing here holds the line back while Friday is mid-turn; that is the
  // announcer's job (proactive.ts), which is also where the queue lives, so a
  // line held back is never a line lost.
  announce(text: string): void {
    text = text.trim();
    if (!text) return;
    const live = this.snap.open && this.snap.voice;
    if (!live && !this.wakeActive) return;
    if (!live) {
      this.fx.showPanel();
      this.open({ voice: true });
    }
    const at = this.fx.now();
    this.snap = {
      ...this.snap,
      turns: [...this.snap.turns, this.turn('assistant', text, [], -at - 2 - this.announced++)],
    };
    // The announcement ends in a question ("Want me to confirm it?"), so a bare
    // "yes" straight after it has to read as an answer rather than a filler -
    // which is what lastSaid is for.
    this.lastSaid = text;
    // Somebody was spoken to, so the quiet that closes the mic starts again
    // here rather than running out mid-announcement.
    this.armSilence();
    if (!this.synthesisAvailable) {
      this.emit();
      return;
    }
    this.snap = { ...this.snap, state: 'speaking' };
    this.emit();
    this.stopSpeech = this.speakAloud(text, {
      onEnd: () => {
        this.stopSpeech = null;
        // A turn may have started while this was being read out (the person
        // answered it straight away); that turn owns the state now.
        if (this.busy) return;
        this.snap = { ...this.snap, state: this.snap.voice ? 'listening' : this.restState() };
        this.emit();
      },
    });
  }

  async send(text: string, isRetry = false): Promise<void> {
    text = text.trim();
    if (!text) return;
    // Said something while Friday was still working on the last thing: keep it,
    // it goes out the moment the reply lands. Nothing said is ever dropped.
    if (this.busy) {
      this.queued.push(text);
      this.snap = { ...this.snap, queuedText: this.queued.join(' ') };
      this.emit();
      return;
    }
    this.snap = { ...this.snap, error: null };
    this.busy = true;
    // Whether this turn was spoken, read now rather than when the reply lands: by
    // then the ear may be shut - push to talk closes it the moment the key comes
    // up - and a request made out loud deserves an answer out loud either way.
    const spokenTurn = this.snap.voice;
    const watchdog = this.fx.setTimeout(() => {
      if (!this.busy) return;
      this.busy = false;
      this.dropStream();
      this.stopSpeech?.();
      this.stopSpeech = null;
      this.snap = {
        ...this.snap,
        error: 'That took too long; say it again.',
        state: this.snap.voice ? 'listening' : this.restState(),
      };
      this.emit();
      this.sendQueued();
    }, TURN_WATCHDOG_MS);
    this.stopSpeech?.();
    this.fx.stopSpeaking();
    this.stream = null;
    this.afterSpeech = null;
    this.snap = {
      ...this.snap,
      interim: '',
      turns: [...this.snap.turns, this.turn('user', text)],
      state: 'thinking',
    };
    this.emit();
    // A wake hit opened this conversation and it just sent its first request:
    // whatever spelling matched it was heard right, and is worth remembering.
    if (this.wakeConfirmPending) {
      this.wakeConfirmPending = false;
      this.fx.confirmWake();
    }
    // Acknowledge that Friday heard the request, so the wait for the brain reads
    // as "heard, thinking" rather than "waiting". Only in voice mode, and never
    // for a retry of a text that failed with 409.
    if (this.snap.voice && !isRetry) {
      this.fx.ack();
    }
    try {
      const r = await this.fx.ask(text, {
        onDelta: chunk => this.onDelta(chunk),
        onReset: () => this.dropStream(),
      });
      turnTiming.mark('reply');
      // Whatever was streamed stood in for the reply on screen; the reply
      // itself, with its actions and its id, takes its place.
      const s = this.takeStream();
      this.snap = {
        ...this.snap,
        turns: [...this.snap.turns.filter(t => t !== s?.turn), this.turn('assistant', r.say, r.actions, r.turn_id)],
      };
      this.lastSaid = r.say;
      this.emit();
      this.fx.applyUi(r);
      const superseded = this.queued.length > 0;
      const finish = () => {
        this.fx.clearTimeout(watchdog);
        if (r.done) {
          this.busy = false;
          this.queued = [];
          this.snap = { ...this.snap, queuedText: '' };
          this.closeMic();
          this.snap = { ...this.snap, state: this.restState(false), open: false };
          this.emit();
          return;
        }
        this.snap = { ...this.snap, state: this.snap.voice ? 'listening' : this.restState() };
        if (this.snap.voice) {
          this.armSilence();
          if (!this.queued.length && !superseded) this.fx.tick();
        }
        this.busy = false;
        this.emit();
        // Everything said meanwhile is one follow-up, answered once - never a
        // backlog of replies read out in order.
        this.sendQueued();
      };
      // The newest thing wins: if the person spoke while this was being worked
      // out, this reply stays on screen but is not spoken; their new words are
      // the conversation now. The same goes for a reply Friday was already
      // reading out when they cut it off.
      const speakable = !superseded && (spokenTurn || this.snap.voice) && this.synthesisAvailable && !s?.cut;
      // The mouth is open on a reply that is not going to be finished out loud:
      // close it here rather than leaving the turn waiting on an utterance that
      // will never report itself done.
      if (s?.open && !speakable) {
        s.open = false;
        this.stopSpeech?.();
        this.stopSpeech = null;
        this.fx.stopSpeaking();
      }
      // Friday is already part-way through this reply: only what has not been
      // said yet is still to be said.
      const rest = speakable ? remainderOfSay(r.say, s?.spoken ?? '') : '';
      if (speakable && s?.open) {
        if (rest) {
          this.echo.started(rest, this.fx.now());
          this.fx.speakMore(rest);
        }
        // Set before the mouth is closed, because a mouth with nothing left to
        // play reports the utterance finished there and then.
        this.afterSpeech = finish;
        this.fx.endSpeech();
      } else if (speakable && rest) {
        this.snap = { ...this.snap, state: 'speaking' };
        this.emit();
        this.stopSpeech = this.speakAloud(rest, {
          onStart: () => turnTiming.mark('first_audio'),
          onEnd: () => {
            this.stopSpeech = null;
            turnTiming.mark('spoken');
            emitTurnTiming();
            finish();
          },
        });
      } else {
        // Typed mode, a reply superseded or cut off before it could be spoken,
        // or one already said in full while it was being written: the turn is
        // over as far as timing goes, right here.
        emitTurnTiming();
        finish();
      }
    } catch (err) {
      this.fx.clearTimeout(watchdog);
      // No reply came, so there is nothing to report and nothing worth
      // carrying into whatever turn happens next.
      turnTiming.flush();
      this.dropStream();
      const e = err as RequestError;
      if (e?.status === 409) {
        this.busy = false;
        this.snap = { ...this.snap, queuedText: text };
        this.emit();
        this.fx.setTimeout(() => {
          this.snap = { ...this.snap, queuedText: '' };
          this.emit();
          void this.send(text, true);
        }, RETRY_MS);
        return;
      }
      this.snap = {
        ...this.snap,
        error: e?.message ?? 'Something went wrong.',
        state: this.snap.voice ? 'listening' : this.restState(),
      };
      if (this.snap.voice) this.armSilence();
      this.busy = false;
      this.emit();
      this.sendQueued();
    }
  }

  // ---------- the reply as it is written ----------

  // The brain writes the sentences to be spoken before the marker line that
  // carries its actions (step 4.2), so the first of them can be on its way to
  // the mouth while the rest is still being thought out. Nothing acts on the
  // screen from here: actions wait for the reply itself.
  private onDelta(chunk: string): void {
    if (!this.busy || !chunk) return;
    let s = this.stream;
    if (!s) {
      turnTiming.mark('first_delta');
      s = this.stream = {
        // One off the user turn made in the same millisecond, so the two are
        // never the same row on screen.
        turn: this.turn('assistant', '', [], -this.fx.now() - 1),
        written: '',
        spoken: '',
        buffer: '',
        open: false,
        cut: false,
      };
      this.snap = { ...this.snap, turns: [...this.snap.turns, s.turn] };
    }
    s.written += chunk;
    s.buffer += chunk;
    // The reply builds up on screen as it is written, in the turn that the
    // finished one replaces.
    s.turn.text = s.written.trim();
    this.snap = { ...this.snap, turns: [...this.snap.turns] };
    const at = s.cut ? -1 : lastSentenceEnd(s.buffer);
    if (at > 0) {
      const sentence = s.buffer.slice(0, at).trim();
      s.buffer = s.buffer.slice(at);
      if (sentence) {
        s.spoken = s.spoken ? `${s.spoken} ${sentence}` : sentence;
        this.speakStreamed(s, sentence);
      }
    }
    this.emit();
  }

  // The first sentence opens an utterance the rest is appended to, so a reply
  // that arrives a sentence at a time is heard as one continuous piece of
  // speech. Each sentence is recorded with the echo guard as it is handed over,
  // exactly as a whole reply would be.
  private speakStreamed(s: StreamedReply, sentence: string): void {
    if (!this.snap.voice || !this.synthesisAvailable) return;
    if (s.open) {
      this.echo.started(sentence, this.fx.now());
      this.fx.speakMore(sentence);
      return;
    }
    s.open = true;
    this.snap = { ...this.snap, state: 'speaking' };
    this.stopSpeech = this.speakAloud(sentence, {
      streaming: true,
      onStart: () => turnTiming.mark('first_audio'),
      onEnd: () => {
        this.stopSpeech = null;
        s.open = false;
        turnTiming.mark('spoken');
        emitTurnTiming();
        const after = this.afterSpeech;
        this.afterSpeech = null;
        after?.();
      },
    });
  }

  // The reply being streamed, handed over and forgotten here in one step. It is
  // a method rather than two lines at the call site because the compiler last
  // saw the field set to null and would take it for null still, when in fact a
  // delta may have filled it in while the turn was awaited.
  private takeStream(): StreamedReply | null {
    const s = this.stream;
    this.stream = null;
    return s;
  }

  // What was streamed was never the answer (the reply it came from turned out
  // to be a lookup), or the turn ended before the reply did: whatever was said
  // out of it stops, and it leaves the screen.
  private dropStream(): void {
    const s = this.takeStream();
    this.afterSpeech = null;
    if (!s) return;
    if (s.open) {
      this.stopSpeech?.();
      this.stopSpeech = null;
      this.fx.stopSpeaking();
    }
    this.snap = {
      ...this.snap,
      turns: this.snap.turns.filter(t => t !== s.turn),
      state: this.busy ? 'thinking' : this.snap.state,
    };
    this.emit();
  }

  // ---------- the rhythm ----------

  // Everything heard since the last turn, judged once and then either dropped,
  // acted on here, or sent.
  private flushPending(): void {
    let text = this.pending.join(' ').replace(/\s+/g, ' ').trim();
    this.pending = [];
    if (!text) return;
    // Saying the wake word again mid-conversation is a nudge, not a request.
    // When the wake word is followed by something else, strip it and send only
    // what followed.
    const w = matchWake(text);
    if (w.hit) {
      if (!w.rest) {
        this.snap = { ...this.snap, interim: '' };
        this.emit();
        return;
      }
      // The wake word was hit and there's text after it: use only the rest.
      text = w.rest.trim();
    }
    // Not everything said is a request: fillers are dropped, "wait" holds the
    // floor, "never mind" throws away what was about to be sent.
    const fridayAsked = /\?\s*$/.test(this.lastSaid);
    const kind = classify(text, fridayAsked);
    if (kind === 'filler') {
      this.snap = { ...this.snap, interim: '' };
      this.emit();
      return;
    }
    if (kind === 'wait') {
      if (this.stopSpeech) this.cutSpeechOff();
      this.snap = { ...this.snap, interim: '', state: 'listening' };
      this.armSilence();
      this.emit();
      return;
    }
    if (kind === 'nevermind') {
      this.queued = [];
      if (this.stopSpeech) this.cutSpeechOff();
      const at = this.fx.now();
      this.snap = {
        ...this.snap,
        queuedText: '',
        turns: [
          ...this.snap.turns,
          this.turn('user', text, [], -at),
          this.turn('assistant', 'Okay, dropped.', [], -at - 1),
        ],
        interim: '',
        state: this.busy ? 'thinking' : 'listening',
      };
      this.armSilence();
      this.emit();
      return;
    }
    if (isGoodbye(text)) {
      this.snap = { ...this.snap, turns: [...this.snap.turns, this.turn('user', text)] };
      this.closeMic();
      this.fx.endSession();
      if (this.synthesisAvailable) {
        this.snap = { ...this.snap, state: 'speaking' };
        this.emit();
        this.speakAloud('Bye for now.', {
          onEnd: () => {
            this.snap = { ...this.snap, state: this.restState(false), open: false };
            this.emit();
          },
        });
      } else {
        this.snap = { ...this.snap, state: this.restState(false), open: false };
        this.emit();
      }
      return;
    }
    void this.send(text);
  }

  private sendQueued(): void {
    if (!this.queued.length) return;
    const next = this.queued.join(' ');
    this.queued = [];
    this.snap = { ...this.snap, queuedText: '' };
    this.emit();
    void this.send(next);
  }

  private startMic(): void {
    this.snap = { ...this.snap, error: null };
    // Listening again cancels whatever a released hotkey was still owed. Without
    // this, pressing the shortcut again inside RELEASE_TAIL_MS leaves the last
    // release's tail armed: the next final would flush and then close the
    // microphone the person is holding down right now, and everything said into
    // that hold would be lost with nothing to show for it.
    this.clearRelease();
    this.fx.startMic();
  }

  // The mic goes quiet and the conversation forgets what it was about to send;
  // the panel and the session are untouched.
  private closeMic(): void {
    this.fx.stopMic();
    this.clearPause();
    this.clearSilence();
    this.clearRelease();
    this.snap = { ...this.snap, interim: '', voice: false };
  }

  // Everything Friday says goes out through here, so the guard knows exactly
  // what was in the room and for how long: the record opens when the sentence
  // starts and closes when the mouth reports it done, whether it was read to the
  // end or cut off.
  private speakAloud(text: string, opts: SpeakOptions): () => void {
    this.echo.started(text, this.fx.now());
    this.fx.setSpeaking(true);
    return this.fx.speak(text, {
      streaming: opts.streaming,
      onStart: opts.onStart,
      onEnd: () => {
        this.echo.ended(this.fx.now());
        this.fx.setSpeaking(false);
        opts.onEnd?.();
      },
    });
  }

  // The person has the floor now: stop the sentence softly (so the turn
  // finishes) and cut the audio. A reply still being written is marked as cut
  // so the rest of it, when it arrives, is not spoken over them.
  private cutSpeechOff(): void {
    if (this.stream) {
      this.stream.cut = true;
      this.stream.open = false;
    }
    this.stopSpeech?.();
    this.stopSpeech = null;
    this.fx.stopSpeaking();
  }

  private armPause(ms: number): void {
    this.clearPause();
    this.pauseTimer = this.fx.setTimeout(() => {
      this.pauseTimer = null;
      this.flushPending();
    }, ms);
  }

  private clearPause(): void {
    if (this.pauseTimer === null) return;
    this.fx.clearTimeout(this.pauseTimer);
    this.pauseTimer = null;
  }

  // While an operator job is running the person is watching it, not talking, so a
  // quiet conversation must not close the mic (a spoken "stop" needs it). The
  // ordinary timer resumes when the job ends.
  setJobActive(on: boolean): void {
    if (this.jobActive === on) return;
    this.jobActive = on;
    if (on) this.clearSilence();
    else if (this.snap.voice) this.armSilence();
  }

  private armSilence(): void {
    this.clearSilence();
    if (this.jobActive) return;
    this.silenceTimer = this.fx.setTimeout(() => {
      // Quiet for a while: close the mic, keep the panel.
      this.silenceTimer = null;
      this.closeMic();
      const state = this.restState();
      // The tone marks the conversation stepping back on its own, not the
      // person closing the panel - so it plays only here, and only when there
      // is somewhere for it to step back to (the wake word is on).
      if (state === 'standby') this.fx.standbyTone();
      this.snap = { ...this.snap, state };
      this.emit();
    }, SILENCE_MS);
  }

  private clearSilence(): void {
    if (this.silenceTimer === null) return;
    this.fx.clearTimeout(this.silenceTimer);
    this.silenceTimer = null;
  }

  private turn(
    role: 'user' | 'assistant',
    text: string,
    actions: AssistantTurn['actions'] = [],
    id?: number,
  ): AssistantTurn {
    const at = this.fx.now();
    return { id: id ?? -at, role, text, actions, created_at: new Date(at).toISOString() };
  }

  private emit(): void {
    this.onChange(this.snap);
  }

  // The page is going away: nothing left ticking.
  dispose(): void {
    this.clearPause();
    this.clearSilence();
    this.clearRelease();
  }
}
