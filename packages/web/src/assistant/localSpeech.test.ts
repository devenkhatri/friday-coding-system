import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  applyVocabulary,
  setVocabulary,
  setScreenVocabulary,
  LocalListener,
  setVoiceModel,
  resetVoiceEngineForTests,
} from './localSpeech';
import type { LocalListenerCallbacks } from './localSpeech';
import type { WhisperRequest, WhisperResponse } from './whisper.worker';

// A minimal stand-in for @ricky0123/vad-web: pause() releases the microphone
// and start() on an already-initialized instance re-acquires it with a fresh
// getUserMedia() call, matching the real library's default pauseStream/resumeStream.
const vadState = vi.hoisted(() => ({ instances: [] as any[] }));
vi.mock('@ricky0123/vad-web', () => {
  class FakeMicVAD {
    options: any;
    initState: 'uninitialized' | 'initialized' = 'uninitialized';
    listening = false;
    connected = false;
    // Every setOptions() call, in order, so a test can see exactly what the
    // half-duplex safety net (step 2.2) asked for and when it asked to have it
    // undone, without caring how the fake applies the update.
    setOptionsCalls: any[] = [];
    // Every start() call, whether or not it actually did anything - step 5.4
    // is about a caller asking twice for a mode already in effect costing
    // nothing, and this is what lets a test see whether that held.
    startCalls = 0;
    constructor(options: any) {
      this.options = options;
      vadState.instances.push(this);
    }
    static async new(options: any) {
      const vad = new FakeMicVAD(options);
      if (options.startOnLoad) await vad.start();
      return vad;
    }
    setOptions(update: any) {
      this.setOptionsCalls.push(update);
      this.options = { ...this.options, ...update };
    }
    async start() {
      this.startCalls++;
      if (this.initState === 'uninitialized') {
        await this.options.getStream();
        this.initState = 'initialized';
        this.listening = true;
        this.connected = true;
        return;
      }
      if (this.listening) return;
      this.listening = true;
      // the real library reconnects with a brand-new getUserMedia() call here,
      // not the app's own getStream() - a real, unbounded-latency OS round trip.
      await navigator.mediaDevices.getUserMedia({ audio: {} });
      this.connected = true;
    }
    async pause() {
      if (!this.listening) return;
      this.listening = false;
      this.connected = false;
    }
    async destroy() {
      await this.pause();
    }
    // test-only: deliver one utterance the way the audio worklet would - but
    // only if a stream is actually connected right now.
    emit(): boolean {
      if (!this.connected) return false;
      this.options.onSpeechEnd(new Float32Array(16000));
      return true;
    }
  }
  return {
    MicVAD: FakeMicVAD,
    // The real library's model-independent frame processor defaults (see
    // node_modules/@ricky0123/vad-web/dist/frame-processor.js); LocalListener
    // reads positiveSpeechThreshold from here rather than hardcoding it.
    getDefaultRealTimeVADOptions: (model: string) => ({
      positiveSpeechThreshold: 0.3,
      negativeSpeechThreshold: 0.25,
      redemptionMs: 1400,
      preSpeechPadMs: 800,
      minSpeechMs: 400,
      model,
    }),
  };
});

// A stand-in for whisper.worker.ts, which cannot run in jsdom: it answers
// "load" with "ready" and every "transcribe" with the next queued phrase, so a
// test controls exactly what the microphone "heard". A phrase starting with "!"
// comes back as a failed transcription instead.
const workerState = { transcripts: [] as string[] };

class FakeWhisperWorker {
  static instances: FakeWhisperWorker[] = [];
  onmessage: ((event: { data: WhisperResponse }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  readonly url: string;
  readonly posted: WhisperRequest[] = [];
  terminated = false;
  // How many times this worker has run its "load" handshake to completion -
  // the real whisper.worker.ts does one warmup transcription per lane before
  // it ever says the lane is ready (step 3.2), which never crosses the
  // postMessage boundary; this counts the handshake standing in for it.
  warmups = 0;

  constructor(url: URL | string) {
    this.url = String(url);
    FakeWhisperWorker.instances.push(this);
  }

  postMessage(message: WhisperRequest, transfer?: Transferable[]): void {
    // A real transfer, so code that reads the audio after handing it over
    // fails here exactly as it would in a browser.
    const sent = transfer?.length ? structuredClone(message, { transfer }) : message;
    this.posted.push(sent);
    queueMicrotask(() => {
      if (sent.type === 'load') {
        // The real load() posts a "warming up" status, then does its warmup
        // transcription (invisible to the page), then finally says ready -
        // modeled here as this same status-then-ready order, one microtask
        // apart, so a test can see the client waits for it correctly.
        this.reply({ type: 'status', lane: sent.lane, detail: 'warming up' });
        this.warmups++;
        queueMicrotask(() => this.reply({ type: 'ready', lane: sent.lane, device: 'wasm' }));
        return;
      }
      const next = workerState.transcripts.shift();
      if (next === undefined) return this.reply({ type: 'error', id: sent.id, message: 'nothing was queued' });
      if (next.startsWith('!')) return this.reply({ type: 'error', id: sent.id, message: next.slice(1) });
      // "~" is an utterance the worker never answers, for the case where it
      // dies with a transcription still in flight.
      if (next === '~') return;
      this.reply({ type: 'result', id: sent.id, text: next, ms: 7 });
    });
  }

  terminate(): void {
    this.terminated = true;
  }

  // test-only: the worker process goes down, the way a browser reports it.
  crash(message: string): void {
    this.onerror?.({ message });
  }

  private reply(data: WhisperResponse): void {
    this.onmessage?.({ data });
  }
}
globalThis.Worker = FakeWhisperWorker as unknown as typeof Worker;

const flush = () => new Promise(r => setTimeout(r, 0));
const noop = () => {};

beforeEach(() => {
  vadState.instances.length = 0;
  FakeWhisperWorker.instances.length = 0;
  workerState.transcripts.length = 0;
  // Each lane's worker is shared by every listener on the page and outlives a
  // model switch on purpose (setVoiceModel only drops the talk lane now, step
  // 3.2/5.1), so a full reset between tests needs its own, test-only hook.
  resetVoiceEngineForTests();
  setVoiceModel('auto');
  // Step 3.6's vocabulary is also a module-level global, shared for the same
  // reason and reset here so one test's lexicon never leaks into the next.
  setVocabulary([]);
  setScreenVocabulary([]);
  // One test gives jsdom's navigator a WebGPU it does not otherwise have.
  delete (navigator as { gpu?: unknown }).gpu;
});

// The transcriber writes what names sound like; the vocabulary puts them back.
describe('applyVocabulary', () => {
  const vocab = ['Friday AI', 'whiteboard', 'Fix OAuth redirect', 'backend'];
  it('repairs misheard names in place and keeps the rest', () => {
    expect(applyVocabulary('open the white bored please', vocab)).toBe('open the whiteboard please');
    expect(applyVocabulary('move fix o auth redirect to ready', vocab)).toBe('move Fix OAuth redirect to ready');
    expect(applyVocabulary('go to friday ai tasks.', vocab)).toBe('go to Friday AI tasks.');
  });
  it('leaves ordinary words alone', () => {
    expect(applyVocabulary('what is waiting on me', vocab)).toBe('what is waiting on me');
    expect(applyVocabulary('bring the board over', vocab)).toBe('bring the board over');
  });

  // Step 3.6, Findings E: a lexicon entry this short is also a real English
  // word, so the fuzzy pass on it catches too much ordinary speech - the exact
  // pass is still trusted at any length, since it is never a false positive.
  it('still fuzzy-matches a lexicon entry of five letters or more', () => {
    expect(applyVocabulary('move it to backlot', ['backlog'])).toBe('move it to backlog');
    // "retreat" is close enough in length to "retry" to reach the edit-distance
    // check, but three edits apart is too far - the budget for a five-letter
    // target rejects it, not the length gate this step adds.
    expect(applyVocabulary('retreat the draft', ['retry'])).toBe('retreat the draft');
  });
  it('does not fuzzy-match a lexicon entry shorter than five letters', () => {
    // "plsn" is one edit from "plan", which the old, blanket length-4 cutoff
    // would have let through; a common four-letter word is too easy to
    // collide with real speech to risk it.
    expect(applyVocabulary('open the plsn stage', ['plan'])).toBe('open the plsn stage');
  });
  it('still repairs a short lexicon entry when the transcript already spells it, case and all', () => {
    expect(applyVocabulary('open the plan', ['Plan'])).toBe('open the Plan');
  });
});

// Step 3.6: what is on screen changes turn to turn and is never known to the
// server, so it goes through the same repair pass as a project or ticket name
// once merged in - inside the same cap, not a second unbounded list.
describe('setScreenVocabulary', () => {
  it('merges the on-screen labels with the server list for applyVocabulary', () => {
    setVocabulary(['whiteboard']);
    setScreenVocabulary(['Plan']);
    expect(applyVocabulary('open the white bored')).toBe('open the whiteboard');
    expect(applyVocabulary('open the plan')).toBe('open the Plan');
  });
});

// Step 5.4: a rearmed wake-word effect used to call setMode('wake') on every
// preference change, not only when the wake word itself was toggled, so a
// mode already fully in effect must cost nothing when asked for again.
describe('LocalListener: setMode is a no-op when already in that mode (step 5.4)', () => {
  it('produces one vad.start() and one onMode for two setMode("wake") calls in a row', async () => {
    const stream = () => ({ getTracks: () => [{ stop: noop }] });
    const getUserMedia = vi.fn(() => Promise.resolve(stream()));
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
    const onMode = vi.fn();
    const l = new LocalListener({
      onInterim: noop,
      onFinal: noop,
      onWake: noop,
      onError: noop,
      onEnd: noop,
      onStatus: noop,
      onMode,
      onLevel: noop,
      onHeard: noop,
    });

    await Promise.all([l.setMode('wake'), l.setMode('wake')]);

    const vad = vadState.instances.at(-1);
    expect(vad.startCalls).toBe(1);
    expect(onMode).toHaveBeenCalledTimes(1);
    expect(onMode).toHaveBeenCalledWith('wake');

    // Once fully armed and settled, asking again costs nothing at all.
    onMode.mockClear();
    await l.setMode('wake');
    expect(vad.startCalls).toBe(1);
    expect(onMode).not.toHaveBeenCalled();
  });
});

// Step 5.2, Findings D: a fuzzy hit used to teach itself into the wake-word
// list the moment it happened, so a single misheard word from ordinary room
// noise became a permanent false positive. Now it is only remembered once the
// conversation it opened actually sends a request - LocalListener holds the
// pending spelling and the provider confirms it later.
describe('LocalListener: confirmPendingWakeSpelling (step 5.2)', () => {
  const LEARNED_KEY = 'friday.wake.spellings';

  async function makeWakeListener(cb: Partial<LocalListenerCallbacks> = {}) {
    const stream = () => ({ getTracks: () => [{ stop: noop }] });
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(() => Promise.resolve(stream())) },
      configurable: true,
    });
    const l = new LocalListener({
      onInterim: noop,
      onFinal: noop,
      onWake: noop,
      onError: noop,
      onEnd: noop,
      onStatus: noop,
      onMode: noop,
      onLevel: noop,
      onHeard: noop,
      ...cb,
    });
    await l.setMode('wake');
    return { l, vad: vadState.instances.at(-1) };
  }

  it('does not persist a fuzzy spelling until the pending wake is confirmed', async () => {
    localStorage.removeItem(LEARNED_KEY);
    const onWake = vi.fn();
    const { l, vad } = await makeWakeListener({ onWake });

    // "fridan" is one edit from "friday" and has never been seen before, so
    // it only matches through the fuzzy path, never an exact one.
    workerState.transcripts.push('hey fridan set a task');
    vad.options.onSpeechEnd(new Float32Array(16000));
    await flush();

    expect(onWake).toHaveBeenCalledWith('set a task', 'fridan');
    expect(JSON.parse(localStorage.getItem(LEARNED_KEY) ?? '[]')).not.toContain('fridan');

    // The provider calls this once the conversation the wake opened actually
    // sends a request - only then is it worth remembering.
    l.confirmPendingWakeSpelling();
    expect(JSON.parse(localStorage.getItem(LEARNED_KEY) ?? '[]')).toContain('fridan');
  });

  it('is a no-op when nothing is pending', async () => {
    localStorage.removeItem(LEARNED_KEY);
    const { l } = await makeWakeListener();
    expect(() => l.confirmPendingWakeSpelling()).not.toThrow();
    expect(localStorage.getItem(LEARNED_KEY)).toBeNull();
  });
});

// Task #55: AssistantProvider.stopMic() calls asHandle().stop() (setMode('off'))
// immediately followed by setMode(restMode()) - two uncoordinated, unawaited
// transitions that used to pause and restart the vad, releasing and re-acquiring
// the OS mic. Until that reacquire resolves, "Hey Friday" was silently dropped.
describe('LocalListener: wake mode after a conversation ends', () => {
  it('still hears "Hey Friday" said right after a conversation closes, not only once the OS hands the mic back', async () => {
    const stream = () => ({ getTracks: () => [{ stop: noop }] });
    const getUserMedia = vi
      .fn()
      .mockImplementationOnce(async () => stream())
      // The real vad-web default reconnects with a fresh getUserMedia() call,
      // which on real hardware is a slow, variable OS round trip - never
      // instant. A working implementation must not depend on it resolving
      // before the next wake word can be heard, so this one never resolves.
      .mockImplementationOnce(() => new Promise(() => {}));
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });

    const onWake = vi.fn();
    const l = new LocalListener({
      onInterim: noop,
      onFinal: noop,
      onWake,
      onError: noop,
      onEnd: noop,
      onStatus: noop,
      onMode: noop,
      onLevel: noop,
      onHeard: noop,
    });

    await l.setMode('wake');
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    const vad = vadState.instances[0];

    // A conversation just ended: AssistantProvider.stopMic()'s exact sequence
    // (rec.current.stop() then local.current.setMode(restMode()), neither awaited).
    l.asHandle().stop();
    l.setMode('wake').catch(() => {});
    await flush();

    // The person immediately says the wake word again. This must be heard -
    // there is no reason "Hey Friday" should stop working the instant a
    // conversation ends, however long the microphone reconnection takes.
    workerState.transcripts.push('hey friday create a task');
    vad.emit();
    await flush();
    expect(onWake).toHaveBeenCalledWith('create a task', 'friday');
  });
});

// The half-duplex safety net (docs/voice-fix-plan.md, step 2.2): while Friday
// is speaking and for a moment after, the detector should be harder to trip,
// so a faint echo never even becomes a segment for the echo guard to catch.
describe('LocalListener: setSpeaking (half-duplex safety net)', () => {
  async function makeListener(): Promise<{ l: LocalListener; vad: any }> {
    const stream = () => ({ getTracks: () => [{ stop: noop }] });
    const getUserMedia = vi.fn(async () => stream());
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
    const l = new LocalListener({
      onInterim: noop,
      onFinal: noop,
      onWake: noop,
      onError: noop,
      onEnd: noop,
      onStatus: noop,
      onMode: noop,
      onLevel: noop,
      onHeard: noop,
    });
    await l.setMode('talk');
    const vad = vadState.instances.at(-1);
    vad.setOptionsCalls.length = 0; // drop whatever start-up called with
    return { l, vad };
  }

  it('raises the threshold the instant Friday starts speaking', async () => {
    const { l, vad } = await makeListener();

    l.setSpeaking(true);

    expect(vad.setOptionsCalls).toEqual([{ positiveSpeechThreshold: 0.85, minSpeechMs: 400 }]);
  });

  it('waits a second after Friday stops before restoring the library defaults', async () => {
    vi.useFakeTimers();
    try {
      const { l, vad } = await makeListener();
      l.setSpeaking(true);
      vad.setOptionsCalls.length = 0;

      l.setSpeaking(false);
      expect(vad.setOptionsCalls).toEqual([]);

      await vi.advanceTimersByTimeAsync(999);
      expect(vad.setOptionsCalls).toEqual([]);

      await vi.advanceTimersByTimeAsync(2);
      // 0.3 and 250 are the values LocalListener itself runs with day to day:
      // 0.3 is @ricky0123/vad-web's own default (read through
      // getDefaultRealTimeVADOptions, not copied as a literal here), and 250 is
      // the shorter minSpeechMs LocalListener already configures at start-up.
      expect(vad.setOptionsCalls).toEqual([{ positiveSpeechThreshold: 0.3, minSpeechMs: 250 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels a pending restore if Friday starts speaking again in time', async () => {
    vi.useFakeTimers();
    try {
      const { l, vad } = await makeListener();
      l.setSpeaking(true);
      l.setSpeaking(false);
      await vi.advanceTimersByTimeAsync(500);

      vad.setOptionsCalls.length = 0;
      l.setSpeaking(true); // Friday is talking again before the restore fired
      await vi.advanceTimersByTimeAsync(2000);

      // Only the renewed "speaking" call, never the restore the first stop armed.
      expect(vad.setOptionsCalls).toEqual([{ positiveSpeechThreshold: 0.85, minSpeechMs: 400 }]);
    } finally {
      vi.useRealTimers();
    }
  });
});

// Step 3.1: Whisper lives in a worker, so the page can keep drawing while it
// listens. What the app depends on is the contract with that worker - audio
// out, words back, and a clean answer when either end gives up.
describe('LocalListener: the Whisper worker', () => {
  async function makeListener(cb: Partial<LocalListenerCallbacks> = {}) {
    const stream = () => ({ getTracks: () => [{ stop: noop }] });
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(() => Promise.resolve(stream())) },
      configurable: true,
    });
    const l = new LocalListener({
      onInterim: noop,
      onFinal: noop,
      onWake: noop,
      onError: noop,
      onEnd: noop,
      onStatus: noop,
      onMode: noop,
      onLevel: noop,
      onHeard: noop,
      ...cb,
    });
    await l.setMode('talk');
    return { l, vad: vadState.instances.at(-1), worker: FakeWhisperWorker.instances.at(-1)! };
  }

  it('hands the segment over to the worker rather than copying it', async () => {
    const onFinal = vi.fn();
    const { vad, worker } = await makeListener({ onFinal });

    const audio = new Float32Array(16000);
    workerState.transcripts.push('move it to backlog');
    vad.options.onSpeechEnd(audio);
    await flush();

    const sent = worker.posted.at(-1);
    expect(sent?.type).toBe('transcribe');
    expect(sent?.type === 'transcribe' && sent.audio.length).toBe(16000);
    // Transferred, not cloned: the page's own view of the audio is gone, which
    // is why nothing after the hand-off may read its length.
    expect(audio.byteLength).toBe(0);
    expect(onFinal).toHaveBeenCalledWith('move it to backlog');
  });

  it('reports a transcription the worker could not finish instead of hanging on it', async () => {
    const onFinal = vi.fn();
    const onStatus = vi.fn();
    const { vad } = await makeListener({ onFinal, onStatus });

    workerState.transcripts.push('!the GPU adapter was lost');
    vad.options.onSpeechEnd(new Float32Array(16000));
    await flush();

    expect(onStatus).toHaveBeenCalledWith({ phase: 'error', detail: 'voice failed: the GPU adapter was lost' });
    expect(onFinal).not.toHaveBeenCalled();
  });

  it('does not leave the engine waiting for words a dead worker will never send', async () => {
    const onFinal = vi.fn();
    const onStatus = vi.fn();
    const { vad, worker } = await makeListener({ onFinal, onStatus });

    workerState.transcripts.push('~');
    vad.options.onSpeechEnd(new Float32Array(16000));
    await flush();
    worker.crash('the voice worker ran out of memory');
    await flush();
    expect(onStatus).toHaveBeenCalledWith({
      phase: 'error',
      detail: 'voice failed: the voice worker ran out of memory',
    });

    // The next utterance must be heard: a worker that fell over is replaced,
    // not waited on, or the engine goes quietly deaf for the rest of the session.
    workerState.transcripts.push('are we back');
    vad.options.onSpeechEnd(new Float32Array(16000));
    await flush();
    // One wake worker (untouched by any of this) plus the talk worker that
    // died and the fresh one that replaced it.
    expect(FakeWhisperWorker.instances).toHaveLength(3);
    expect(onFinal).toHaveBeenCalledWith('are we back');
  });

  it('keeps one worker per lane across listeners, and a model switch recreates only the talk one (step 3.2)', async () => {
    await makeListener();
    // Talk mode loads both lanes (standby's own tiny model first): two
    // independent workers, never one worker asked to hold both pipelines.
    expect(FakeWhisperWorker.instances).toHaveLength(2);
    const [wakeWorker, talkWorker] = FakeWhisperWorker.instances;
    expect(wakeWorker.posted[0]).toMatchObject({ type: 'load', lane: 'wake' });
    expect(talkWorker.posted[0]).toMatchObject({ type: 'load', lane: 'talk' });

    // A second listener (a new microphone, a conversation reopening) must not
    // pay for either lane's weights again.
    await makeListener();
    expect(FakeWhisperWorker.instances).toHaveLength(2);

    setVoiceModel('base');
    // Only the talk lane's worker is torn down: the conversation model is
    // what changed, and the wake lane's tiny.en has nothing to do with it -
    // standby keeps listening on the worker it already has.
    expect(talkWorker.terminated).toBe(true);
    expect(wakeWorker.terminated).toBe(false);

    await makeListener();
    expect(FakeWhisperWorker.instances).toHaveLength(3);
    // The wake lane never reloads: the worker from before the switch is
    // exactly the one still in use.
    expect(FakeWhisperWorker.instances[0]).toBe(wakeWorker);
    const newTalkWorker = FakeWhisperWorker.instances[2];
    expect(newTalkWorker.posted[0]).toEqual({
      type: 'load',
      lane: 'talk',
      model: { id: 'base', hf: 'onnx-community/whisper-base', multilingual: true },
      // jsdom's navigator has no WebGPU, and the page is the side that knows.
      forceWasm: true,
    });
  });

  // A worker has a navigator.gpu of its own, so it cannot see that the page was
  // told there is none. The end-to-end harness takes WebGPU away by defining a
  // getter that answers undefined - the property is still there - and a headless
  // Chromium that tries WebGPU anyway cannot then fall back to wasm, which left
  // the engine unable to start at all.
  it('tells the worker to skip WebGPU when the page has none, however it was taken away', async () => {
    Object.defineProperty(navigator, 'gpu', { get: () => undefined, configurable: true });
    const { worker } = await makeListener();
    const load = worker.posted[0];
    expect(load.type === 'load' && load.forceWasm).toBe(true);

    Object.defineProperty(navigator, 'gpu', { get: () => ({}), configurable: true });
    setVoiceModel('tiny.en');
    const withGpu = (await makeListener()).worker.posted[0];
    expect(withGpu.type === 'load' && withGpu.forceWasm).toBe(false);
  });
});

// Step 3.2: a partial pass must never be what a final transcript waits behind.
// It transcribes only the trailing 6 s, runs on a lane a talk-mode final never
// touches, and a stale result (one whose segment has already ended) is dropped.
describe('LocalListener: partials that do not delay the final', () => {
  async function makeTalkListener(cb: Partial<LocalListenerCallbacks> = {}) {
    const stream = () => ({ getTracks: () => [{ stop: noop }] });
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(() => Promise.resolve(stream())) },
      configurable: true,
    });
    const l = new LocalListener({
      onInterim: noop,
      onFinal: noop,
      onWake: noop,
      onError: noop,
      onEnd: noop,
      onStatus: noop,
      onMode: noop,
      onLevel: noop,
      onHeard: noop,
      ...cb,
    });
    await l.setMode('talk');
    const vad = vadState.instances.at(-1);
    // Talk mode loads both lanes; a partial always goes to the wake worker,
    // a talk-mode final always to the talk one - the two never share a queue.
    const [wakeWorker, talkWorker] = FakeWhisperWorker.instances;
    return { l, vad, wakeWorker, talkWorker };
  }

  it('keeps only the trailing 6 s of a longer segment for a partial pass, sent to the wake worker', async () => {
    const { l, vad, wakeWorker, talkWorker } = await makeTalkListener();
    vad.options.onSpeechStart();
    // Three seconds of 1s, three of 2s, two of 3s: 8 s buffered, of which only
    // the last 6 s (1 s of the first frame, all of the second and third) should
    // ever reach the worker.
    vad.options.onFrameProcessed({ isSpeech: 1 }, new Float32Array(16000 * 3).fill(1));
    vad.options.onFrameProcessed({ isSpeech: 1 }, new Float32Array(16000 * 3).fill(2));
    vad.options.onFrameProcessed({ isSpeech: 1 }, new Float32Array(16000 * 2).fill(3));

    workerState.transcripts.push('partial words');
    (l as any).partial();
    await flush();

    const sent = wakeWorker.posted.at(-1);
    expect(sent?.type).toBe('transcribe');
    expect(sent?.type === 'transcribe' && sent.lane).toBe('wake');
    const audio = sent?.type === 'transcribe' ? sent.audio : new Float32Array();
    expect(audio.length).toBe(16000 * 6);
    expect(audio[0]).toBe(1); // the last second of the first frame
    expect(audio[16000]).toBe(2); // the whole second frame follows
    expect(audio[16000 + 16000 * 3]).toBe(3); // then the whole third frame
    expect(audio.at(-1)).toBe(3);
    // Nothing about a live caption ever reaches the lane a final will use.
    expect(talkWorker.posted.some(m => m.type === 'transcribe')).toBe(false);
  });

  it('drops a partial result that comes back after the segment it belonged to has ended', async () => {
    const onInterim = vi.fn();
    const onFinal = vi.fn();
    const { l, vad } = await makeTalkListener({ onInterim, onFinal });
    vad.options.onSpeechStart();
    vad.options.onFrameProcessed({ isSpeech: 1 }, new Float32Array(16000));

    // Queued in the order the two transcribe calls below will consume them.
    workerState.transcripts.push('partial words');
    workerState.transcripts.push('final words');

    (l as any).partial(); // posted first, still unanswered
    vad.options.onSpeechEnd(new Float32Array(16000)); // bumps the generation, then posts the final
    await flush();

    expect(onInterim).not.toHaveBeenCalledWith('partial words');
    expect(onFinal).toHaveBeenCalledWith('final words');
  });

  // The point of splitting the worker per lane (step 3.2, Findings B): a final
  // is never merely "not refused" behind a partial, it is architecturally
  // incapable of queueing behind one, because the two are different threads.
  it('resolves the final on the talk worker even while an earlier partial is left hanging on the wake worker', async () => {
    const onFinal = vi.fn();
    const { l, vad, wakeWorker, talkWorker } = await makeTalkListener({ onFinal });
    vad.options.onSpeechStart();
    vad.options.onFrameProcessed({ isSpeech: 1 }, new Float32Array(16000));

    // The wake lane's partial never answers - standing in for a slow pass -
    // and stays unanswered for the rest of this test.
    workerState.transcripts.push('~');
    (l as any).partial();
    await flush();
    expect(wakeWorker.posted.some(m => m.type === 'transcribe')).toBe(true);

    workerState.transcripts.push('move it to backlog');
    vad.options.onSpeechEnd(new Float32Array(16000));
    await flush();

    expect(talkWorker.posted.some(m => m.type === 'transcribe')).toBe(true);
    expect(onFinal).toHaveBeenCalledWith('move it to backlog');
  });

  it('reports queue_wait_ms and the lane as a prefix, so the end-to-end harness log line still matches', async () => {
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    try {
      const { vad } = await makeTalkListener();
      workerState.transcripts.push('move it to backlog');
      vad.options.onSpeechEnd(new Float32Array(16000));
      await flush();

      const line = infoSpy.mock.calls.map(c => String(c[0])).find(t => t.includes('queue_wait_ms='));
      expect(line).toBeDefined();
      // packages/e2e/src/voice.mjs reads "(...)" as the very end of the line;
      // queue_wait_ms and lane must sit before "talk:"/"wake:", never after
      // the closing parenthesis.
      expect(/queue_wait_ms=\d+ lane=(wake|talk) \b(talk|wake): "(.*)" \(([\d.]+)s audio, (\d+)ms\)$/.test(line!)).toBe(
        true,
      );
    } finally {
      infoSpy.mockRestore();
    }
  });
});

// Step 3.4: transcriptFilter.cleanTranscript replaces the old bracket-only
// HALLUCINATIONS regex, applied to both the final and every partial - a loop
// can just as easily start mid-utterance as show up in the finished segment.
describe('LocalListener: cleanTranscript on partials and finals (step 3.4)', () => {
  async function makeTalkListener(cb: Partial<LocalListenerCallbacks> = {}) {
    const stream = () => ({ getTracks: () => [{ stop: noop }] });
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(() => Promise.resolve(stream())) },
      configurable: true,
    });
    const l = new LocalListener({
      onInterim: noop,
      onFinal: noop,
      onWake: noop,
      onError: noop,
      onEnd: noop,
      onStatus: noop,
      onMode: noop,
      onLevel: noop,
      onHeard: noop,
      ...cb,
    });
    await l.setMode('talk');
    return { l, vad: vadState.instances.at(-1), worker: FakeWhisperWorker.instances.at(-1)! };
  }

  it('drops a final that is only a transcription placeholder instead of sending it as a request', async () => {
    const onFinal = vi.fn();
    const onInterim = vi.fn();
    const { vad } = await makeTalkListener({ onFinal, onInterim });

    workerState.transcripts.push('[NON-ENGLISH SPEECH]');
    vad.options.onSpeechEnd(new Float32Array(16000));
    await flush();

    expect(onFinal).not.toHaveBeenCalled();
    expect(onInterim).toHaveBeenCalledWith('');
  });

  it('collapses a stutter in the final rather than discarding it outright', async () => {
    const onFinal = vi.fn();
    const { vad } = await makeTalkListener({ onFinal });

    workerState.transcripts.push('the cat the cat the cat sat down');
    vad.options.onSpeechEnd(new Float32Array(16000));
    await flush();

    expect(onFinal).toHaveBeenCalledWith('the cat sat down');
  });

  it('applies the same filter to a partial, so a placeholder never shows as forming text', async () => {
    const onInterim = vi.fn();
    const { l, vad } = await makeTalkListener({ onInterim });
    vad.options.onSpeechStart();
    vad.options.onFrameProcessed({ isSpeech: 1 }, new Float32Array(16000));

    workerState.transcripts.push('(speaking in foreign language)');
    (l as any).partial();
    await flush();

    expect(onInterim).not.toHaveBeenCalledWith('(speaking in foreign language)');
  });
});

// Step 3.4: the installed @ricky0123/vad-web has no maxSpeechMs of its own
// (checked node_modules/@ricky0123/vad-web/dist/{frame-processor,real-time-vad}.d.ts),
// so LocalListener counts samples itself and cuts a segment that runs past 20 s -
// the Findings C loop happened on a segment that never closed.
describe('LocalListener: the 20 s segment cap (step 3.4)', () => {
  async function makeTalkListener(cb: Partial<LocalListenerCallbacks> = {}) {
    const stream = () => ({ getTracks: () => [{ stop: noop }] });
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(() => Promise.resolve(stream())) },
      configurable: true,
    });
    const l = new LocalListener({
      onInterim: noop,
      onFinal: noop,
      onWake: noop,
      onError: noop,
      onEnd: noop,
      onStatus: noop,
      onMode: noop,
      onLevel: noop,
      onHeard: noop,
      ...cb,
    });
    await l.setMode('talk');
    return { l, vad: vadState.instances.at(-1), worker: FakeWhisperWorker.instances.at(-1)! };
  }

  it('cuts a segment at 20 s and keeps buffering, without the detector saying speech ended', async () => {
    const onFinal = vi.fn();
    const { vad, worker } = await makeTalkListener({ onFinal });
    vad.options.onSpeechStart();

    workerState.transcripts.push('the first twenty seconds');
    // One frame the size of the whole cap: the VAD never calls onSpeechEnd for
    // this to work, which is the point - the person kept right on talking.
    vad.options.onFrameProcessed({ isSpeech: 1 }, new Float32Array(16000 * 20));
    await flush();

    const sent = worker.posted.find(m => m.type === 'transcribe');
    expect(sent?.type).toBe('transcribe');
    expect(sent?.type === 'transcribe' && sent.audio.length).toBe(16000 * 20);
    expect(onFinal).toHaveBeenCalledWith('the first twenty seconds');

    // The segment was reset, not the conversation: what comes after keeps
    // accumulating and is still delivered normally when speech really ends.
    workerState.transcripts.push('and the rest of it');
    vad.options.onSpeechEnd(new Float32Array(16000));
    await flush();
    expect(onFinal).toHaveBeenCalledWith('and the rest of it');
  });
});

// Step 5.1: standby listens to the whole room all day, so it gets its own
// small, cheap model on its own lane rather than sharing the (often much
// larger) model chosen for a real conversation - and a far shorter leash,
// since it is never transcribing a person's actual request.
describe('LocalListener: two Whisper lanes for standby and conversation (step 5.1)', () => {
  async function makeListener(mode: 'wake' | 'talk', cb: Partial<LocalListenerCallbacks> = {}) {
    const stream = () => ({ getTracks: () => [{ stop: noop }] });
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(() => Promise.resolve(stream())) },
      configurable: true,
    });
    const l = new LocalListener({
      onInterim: noop,
      onFinal: noop,
      onWake: noop,
      onError: noop,
      onEnd: noop,
      onStatus: noop,
      onMode: noop,
      onLevel: noop,
      onHeard: noop,
      ...cb,
    });
    await l.setMode(mode);
    return { l, vad: vadState.instances.at(-1), worker: FakeWhisperWorker.instances.at(-1)! };
  }

  it('sends a wake-mode transcription to the tiny lane, whatever model was chosen for conversation', async () => {
    setVoiceModel('small'); // a much bigger model, but only for a real conversation
    const onWake = vi.fn();
    const { vad, worker } = await makeListener('wake', { onWake });

    // The tiny lane loads on its own, immediately - no conversation has
    // started, so there is nothing for the chosen model to do yet.
    const loads = worker.posted.filter(m => m.type === 'load');
    expect(loads).toHaveLength(1);
    expect(loads[0]).toMatchObject({ lane: 'wake', model: { id: 'tiny.en' } });

    workerState.transcripts.push('hey friday what is waiting');
    vad.options.onSpeechEnd(new Float32Array(16000));
    await flush();

    const sent = worker.posted.filter(m => m.type === 'transcribe').at(-1);
    expect(sent?.type === 'transcribe' && sent.lane).toBe('wake');
    expect(onWake).toHaveBeenCalled();
  });

  it('loads the chosen conversation model on its own lane and its own worker, only once talk mode actually starts', async () => {
    setVoiceModel('base.en');
    const onFinal = vi.fn();
    const { vad } = await makeListener('talk', { onFinal });
    // The tiny standby lane still loads first, ahead of the conversation lane -
    // each on its own worker now (step 3.2), never sharing one.
    const [wakeWorker, talkWorker] = FakeWhisperWorker.instances;
    expect(wakeWorker.posted[0]).toMatchObject({ type: 'load', lane: 'wake' });
    expect(talkWorker.posted[0]).toMatchObject({ type: 'load', lane: 'talk', model: { id: 'base.en' } });

    workerState.transcripts.push('move it to backlog');
    vad.options.onSpeechEnd(new Float32Array(16000));
    await flush();

    const sent = talkWorker.posted.filter(m => m.type === 'transcribe').at(-1);
    expect(sent?.type === 'transcribe' && sent.lane).toBe('talk');
    expect(wakeWorker.posted.some(m => m.type === 'transcribe')).toBe(false);
    expect(onFinal).toHaveBeenCalledWith('move it to backlog');
  });

  it("caps a wake-mode segment at 6 s, far short of a conversation turn's 20 s", async () => {
    const { vad, worker } = await makeListener('wake');
    vad.options.onSpeechStart();

    workerState.transcripts.push('hey friday');
    // One frame the size of the 6 s cap: the detector never calls onSpeechEnd -
    // the room just kept on making noise, which is the point.
    vad.options.onFrameProcessed({ isSpeech: 1 }, new Float32Array(16000 * 6));
    await flush();

    const sent = worker.posted.find(m => m.type === 'transcribe');
    expect(sent?.type === 'transcribe' && sent.audio.length).toBe(16000 * 6);
    expect(sent?.type === 'transcribe' && sent.lane).toBe('wake');
  });
});

// Step 3.5: the multilingual model's "no language specified" default only
// applies when nothing is asked for; wake mode always knows the reply should
// be in English, so it says so rather than paying for the (still not
// implemented) auto-detect path and the warning that comes with it.
describe('LocalListener: language hint (step 3.5)', () => {
  it('sends language "en" for a wake-mode final, and no language for a talk-mode one', async () => {
    const stream = () => ({ getTracks: () => [{ stop: noop }] });
    Object.defineProperty(navigator, 'mediaDevices', {
      value: { getUserMedia: vi.fn(() => Promise.resolve(stream())) },
      configurable: true,
    });
    const onWake = vi.fn();
    const wake = new LocalListener({
      onInterim: noop,
      onFinal: noop,
      onWake,
      onError: noop,
      onEnd: noop,
      onStatus: noop,
      onMode: noop,
      onLevel: noop,
      onHeard: noop,
    });
    await wake.setMode('wake');
    const wakeVad = vadState.instances.at(-1);
    const wakeWorker = FakeWhisperWorker.instances.at(-1)!;

    workerState.transcripts.push('hey friday what is waiting');
    wakeVad.options.onSpeechEnd(new Float32Array(16000));
    await flush();
    const wakeSent = wakeWorker.posted.find(m => m.type === 'transcribe');
    expect(wakeSent?.type === 'transcribe' && wakeSent.language).toBe('en');

    const onFinal = vi.fn();
    const talk = new LocalListener({
      onInterim: noop,
      onFinal,
      onWake: noop,
      onError: noop,
      onEnd: noop,
      onStatus: noop,
      onMode: noop,
      onLevel: noop,
      onHeard: noop,
    });
    await talk.setMode('talk');
    const talkVad = vadState.instances.at(-1);
    const talkWorker = FakeWhisperWorker.instances.at(-1)!;

    workerState.transcripts.push('move it to backlog');
    talkVad.options.onSpeechEnd(new Float32Array(16000));
    await flush();
    // The two listeners share the wake lane's worker (loaded once and kept),
    // but talk mode's own lane is a separate worker of its own (step 3.2), so
    // this reads that worker's own transcribe request rather than the wake
    // one checked above.
    const talkSent = talkWorker.posted.filter(m => m.type === 'transcribe').at(-1);
    expect(talkSent?.type === 'transcribe' && talkSent.language).toBeUndefined();
  });
});

// Step 3.6: a paused engine's default resume re-acquires the microphone with a
// bare getUserMedia() call, which drops back to the system default device -
// latent today because the wake word never actually pauses the engine, but
// real the moment it does (5.x). Routing resume through the app's own
// micStream() keeps the chosen device.
describe('LocalListener: resumeStream (step 3.6)', () => {
  it('passes resumeStream built on micStream to MicVAD.new', async () => {
    const stream = () => ({ getTracks: () => [{ stop: noop }] });
    const getUserMedia = vi.fn(() => Promise.resolve(stream()));
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
    const l = new LocalListener({
      onInterim: noop,
      onFinal: noop,
      onWake: noop,
      onError: noop,
      onEnd: noop,
      onStatus: noop,
      onMode: noop,
      onLevel: noop,
      onHeard: noop,
    });
    await l.setMode('talk');
    const vad = vadState.instances.at(-1);
    expect(typeof vad.options.resumeStream).toBe('function');

    // Calling it re-acquires the microphone the same way the initial start did
    // (the app's own micStream(), not a bare call the library would make on
    // its own), which is the whole point of passing it in.
    getUserMedia.mockClear();
    await vad.options.resumeStream();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });
});
