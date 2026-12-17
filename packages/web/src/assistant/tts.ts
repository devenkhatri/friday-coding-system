// Friday's mouth, on the page side.
//
// Until now Friday spoke through `speechSynthesis`, which on Windows is the
// system voice: a robot, and - worse - audio that plays outside Chromium
// (Findings A and F). Chromium's echo canceller can only subtract sound it
// played itself, so the system voice came straight back through the microphone
// and Friday answered itself. Kokoro's samples are played here through an
// `AudioContext` inside Chromium, which finally gives the canceller its
// reference signal, so most of the echo is gone at the source rather than being
// caught afterwards by the guard in echo.ts. That is why the neural voice is
// part of the echo fix and not a polish item, and it is why `micStream()`'s
// constraints are left exactly as they are.
//
// The worker (tts.worker.ts) sends one buffer per sentence as it is rendered.
// This file queues them into a single AudioContext, scheduled back to back, so
// the first sentence is already playing while the last is still being made.

import type { TtsRequest, TtsResponse } from './tts.worker';

export interface TtsStatus {
  phase: 'loading' | 'ready' | 'error';
  detail: string;
  progress?: number;
}

export interface TtsVoiceOption {
  id: string;
  label: string;
}

// Kokoro's English voices, best first, with the grades from the model card.
// Listed here rather than read from `KokoroTTS.voices` on purpose: reaching for
// that getter would pull the whole library - model code, tokenizer and the
// espeak phonemizer - into the page bundle, when the only place it is ever
// wanted is the worker.
export const TTS_VOICES: TtsVoiceOption[] = [
  { id: 'af_heart', label: 'Heart (US, warm)' },
  { id: 'af_bella', label: 'Bella (US, bright)' },
  { id: 'af_nicole', label: 'Nicole (US, soft)' },
  { id: 'af_aoede', label: 'Aoede (US)' },
  { id: 'af_kore', label: 'Kore (US)' },
  { id: 'af_sarah', label: 'Sarah (US)' },
  { id: 'am_fenrir', label: 'Fenrir (US, male)' },
  { id: 'am_michael', label: 'Michael (US, male)' },
  { id: 'am_puck', label: 'Puck (US, male)' },
  { id: 'bf_emma', label: 'Emma (UK)' },
  { id: 'bf_isabella', label: 'Isabella (UK)' },
  { id: 'bm_george', label: 'George (UK, male)' },
  { id: 'bm_fable', label: 'Fable (UK, male)' },
];

export const DEFAULT_VOICE = 'af_heart';

const VOICE_KEY = 'friday.tts.voice';
const ENGINE_KEY = 'friday.tts.engine';
const SPEECH_SPEED_KEY = 'friday.tts.speed';

const DEFAULT_SPEECH_SPEED = 1.15;
const MIN_SPEECH_SPEED = 0.8;
const MAX_SPEECH_SPEED = 1.5;

export const getVoice = (): string => {
  try {
    const saved = localStorage.getItem(VOICE_KEY);
    if (saved && TTS_VOICES.some(v => v.id === saved)) return saved;
  } catch {
    /* private mode, or storage is full */
  }
  return DEFAULT_VOICE;
};

export const setVoice = (id: string): void => {
  try {
    localStorage.setItem(VOICE_KEY, id);
  } catch {
    /* the choice is then only for this session */
  }
};

export const getSpeechSpeed = (): number => {
  try {
    const saved = localStorage.getItem(SPEECH_SPEED_KEY);
    if (saved) {
      const speed = parseFloat(saved);
      if (!isNaN(speed) && speed >= MIN_SPEECH_SPEED && speed <= MAX_SPEECH_SPEED) return speed;
    }
  } catch {
    /* private mode, or storage is full */
  }
  return DEFAULT_SPEECH_SPEED;
};

export const setSpeechSpeed = (speed: number): void => {
  try {
    const clamped = Math.max(MIN_SPEECH_SPEED, Math.min(MAX_SPEECH_SPEED, speed));
    localStorage.setItem(SPEECH_SPEED_KEY, clamped.toString());
  } catch {
    /* the choice is then only for this session */
  }
};

export type TtsEngine = 'neural' | 'system';

const isDesktop = (): boolean => typeof window !== 'undefined' && !!window.friday?.desktop;

// The desktop app is where the system voice is worst and where the echo matters
// most, so it speaks with Kokoro by default. A browser tab keeps the system
// voice until someone asks for the other one: nobody opening Friday in Chrome
// asked for a 90 MB download.
export const getTtsEngine = (): TtsEngine => {
  try {
    const saved = localStorage.getItem(ENGINE_KEY);
    if (saved === 'neural' || saved === 'system') return saved;
  } catch {
    /* private mode */
  }
  return isDesktop() ? 'neural' : 'system';
};

export const setTtsEngine = (engine: TtsEngine): void => {
  try {
    localStorage.setItem(ENGINE_KEY, engine);
  } catch {
    /* the choice is then only for this session */
  }
};

type AudioContextCtor = new () => AudioContext;

const audioContextCtor = (): AudioContextCtor | null => {
  if (typeof window === 'undefined') return null;
  const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
};

// A neural voice needs a worker to render in and Web Audio to play through.
// Neither exists in a plain jsdom, which is also the honest answer there.
export const ttsSupported = (): boolean =>
  typeof window !== 'undefined' && typeof Worker !== 'undefined' && !!audioContextCtor();

export interface NeuralSpeakOptions {
  onStart?: () => void;
  onEnd?: () => void;
  // The utterance could not be spoken at all - the worker died, or the model is
  // gone - and nothing was heard. speech.ts uses this to fall back to the
  // system voice for exactly this sentence, so a person is never left in
  // silence waiting for a reply that was already written.
  onFail?: () => void;
  // The reply is still being written and more sentences will follow (step 4.2).
  // The utterance is not over when the sentences it has run out - it is over
  // when the caller says so with endStream() - so `onEnd` waits for that rather
  // than firing between two halves of the same reply.
  streaming?: boolean;
}

interface Utterance {
  id: number;
  opts: NeuralSpeakOptions;
  nodes: AudioBufferSourceNode[];
  // Where the next sentence should start, in AudioContext time, so sentences
  // play back to back with no gap and no overlap.
  cursor: number;
  started: boolean;
  // No more text is coming: once what has been sent is rendered and played, the
  // utterance is finished.
  closed: boolean;
  // Batches of text handed to the worker that have not reported their end yet.
  streams: number;
  playing: number;
  done: boolean;
  startTimer: number | null;
}

class TtsClient {
  private worker: Worker | null = null;
  private ready: Promise<void> | null = null;
  private loaded = false;
  private status: (s: TtsStatus) => void = () => {};
  private ctx: AudioContext | null = null;
  private nextId = 1;
  private current: Utterance | null = null;

  get isReady(): boolean {
    return this.loaded;
  }

  // Starts the worker and the model download on the first call; later calls
  // wait on that same load. The status callback is replaced every time because
  // the caller that wants to hear about the download may be a new one.
  load(onStatus: (s: TtsStatus) => void): Promise<void> {
    this.status = onStatus;
    if (this.ready) return this.ready;
    if (!ttsSupported()) return Promise.reject(new Error('this browser has no neural voice'));
    const worker = new Worker(new URL('./tts.worker.ts', import.meta.url), { type: 'module' });
    this.worker = worker;
    this.ready = new Promise<void>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<TtsResponse>) => this.receive(event.data, resolve, reject);
      worker.onerror = event => {
        const err = new Error(event.message || 'the voice worker stopped');
        reject(err);
        this.teardown(err);
      };
    });
    // A failed load leaves nothing behind, so asking again (the network came
    // back) starts a clean attempt rather than handing out the same rejection
    // for the rest of the session. Friday keeps talking either way: speech.ts
    // sees `isReady` false and uses the system voice.
    this.ready.catch((err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      this.status({ phase: 'error', detail: `voice failed: ${detail}` });
    });
    const load: TtsRequest = {
      type: 'load',
      // A page with no WebGPU at all saves the worker a doomed attempt, and it
      // is the page that knows: a worker has a `navigator.gpu` of its own even
      // where the page has had it taken away (the end-to-end harness does).
      forceWasm: !(navigator as { gpu?: unknown }).gpu,
    };
    worker.postMessage(load);
    return this.ready;
  }

  speak(text: string, opts: NeuralSpeakOptions): () => void {
    if (!this.loaded || !this.worker || !text.trim()) {
      opts.onFail?.();
      return () => {};
    }
    // One mouth: whatever was being said is dropped, here and in the worker, so
    // the reply never has to wait for the filler word it is replacing.
    this.stop();
    const ctx = this.audioContext();
    // Browsers start a context suspended until the page has been interacted
    // with. By the time Friday speaks the person has clicked or spoken, so this
    // resolves; the samples are scheduled either way and play when it does.
    if (ctx.state === 'suspended') void ctx.resume().catch(() => {});
    const u: Utterance = {
      id: this.nextId++,
      opts,
      nodes: [],
      cursor: 0,
      started: false,
      closed: !opts.streaming,
      streams: 0,
      playing: 0,
      done: false,
      startTimer: null,
    };
    this.current = u;
    this.send(u, text);
    return () => this.stopUtterance(u);
  }

  // Another sentence of the same utterance, rendered while the one before it is
  // still playing so the two run together with no gap. Answers whether there
  // was an open utterance to add it to.
  speakMore(text: string): boolean {
    const u = this.current;
    if (!u || u.done || u.closed || !this.worker || !text.trim()) return false;
    this.send(u, text);
    return true;
  }

  // No more sentences are coming; the utterance ends when what is already here
  // has been heard.
  endStream(): void {
    const u = this.current;
    if (!u || u.done || u.closed) return;
    u.closed = true;
    if (u.streams === 0 && u.playing === 0) this.finish(u);
  }

  private send(u: Utterance, text: string): void {
    u.streams++;
    const req: TtsRequest = { type: 'speak', id: u.id, text, voice: getVoice(), speed: getSpeechSpeed() };
    this.worker!.postMessage(req);
  }

  // Cuts the audio off at once - barge-in, or the panel closing - and reports
  // the utterance done so the conversation moves on.
  stop(): void {
    if (this.current) this.stopUtterance(this.current);
  }

  private stopUtterance(u: Utterance): void {
    if (u.done) return;
    this.cancel(u);
    this.finish(u);
  }

  private cancel(u: Utterance): void {
    if (u.startTimer !== null) {
      window.clearTimeout(u.startTimer);
      u.startTimer = null;
    }
    for (const node of u.nodes) {
      node.onended = null;
      try {
        node.stop();
      } catch {
        /* already finished */
      }
    }
    u.nodes = [];
    u.playing = 0;
    const req: TtsRequest = { type: 'cancel', id: u.id };
    this.worker?.postMessage(req);
  }

  private finish(u: Utterance): void {
    if (u.done) return;
    u.done = true;
    if (this.current === u) this.current = null;
    u.opts.onEnd?.();
  }

  private audioContext(): AudioContext {
    if (!this.ctx) {
      const Ctor = audioContextCtor()!;
      this.ctx = new Ctor();
    }
    return this.ctx;
  }

  private onAudio(id: number, samples: Float32Array, sampleRate: number): void {
    const u = this.current;
    if (!u || u.id !== id || u.done) return;
    const ctx = this.audioContext();
    const buffer = ctx.createBuffer(1, samples.length, sampleRate);
    buffer.getChannelData(0).set(samples);
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(ctx.destination);
    // Back to back: the next sentence starts where the last one ends, unless
    // the last one has already finished playing, in which case now.
    const at = Math.max(ctx.currentTime, u.cursor);
    node.onended = () => this.nodeEnded(u);
    node.start(at);
    // Computed rather than read off the buffer so the duration is the samples
    // the worker sent, whatever a host's AudioBuffer chooses to report.
    u.cursor = at + samples.length / sampleRate;
    u.playing++;
    u.nodes.push(node);
    if (!u.started) {
      u.started = true;
      const delayMs = Math.max(0, (at - ctx.currentTime) * 1000);
      if (delayMs < 1) u.opts.onStart?.();
      else u.startTimer = window.setTimeout(() => u.opts.onStart?.(), delayMs);
    }
  }

  private nodeEnded(u: Utterance): void {
    if (u.done) return;
    u.playing = Math.max(0, u.playing - 1);
    if (u.playing === 0 && u.streams === 0 && u.closed) this.finish(u);
  }

  private receive(msg: TtsResponse, ready: () => void, failed: (err: Error) => void): void {
    switch (msg.type) {
      case 'status':
        this.status({ phase: 'loading', detail: msg.detail, progress: msg.progress });
        return;
      case 'ready':
        // Said here rather than in the worker because worker console output
        // reaches neither the Electron log nor the end-to-end harness.
        console.info(`[friday voice] kokoro ready on ${msg.device}`);
        this.loaded = true;
        this.status({ phase: 'ready', detail: msg.device === 'webgpu' ? 'voice ready (GPU)' : 'voice ready' });
        ready();
        return;
      case 'warn':
        console.warn(`[friday voice] ${msg.message}`);
        return;
      case 'audio':
        this.onAudio(msg.id, msg.samples, msg.sampleRate);
        return;
      case 'end': {
        const u = this.current;
        if (!u || u.id !== msg.id || u.done) return;
        u.streams = Math.max(0, u.streams - 1);
        if (u.streams === 0 && u.closed && u.playing === 0) this.finish(u);
        return;
      }
      case 'error':
        if (msg.id === null) {
          this.loaded = false;
          failed(new Error(msg.message));
          return;
        }
        console.warn(`[friday voice] kokoro could not speak: ${msg.message}`);
        this.failUtterance(msg.id);
        return;
    }
  }

  // The worker could not finish an utterance. If nothing has been heard yet the
  // caller is told so and speaks it with the system voice instead; if Friday
  // was already halfway through a sentence, cutting over would repeat words, so
  // the utterance is simply closed - including the sentences that had not been
  // rendered yet, since a voice that failed once will not manage the rest.
  private failUtterance(id: number): void {
    const u = this.current;
    if (!u || u.id !== id || u.done) return;
    if (u.started) {
      u.streams = 0;
      u.closed = true;
      if (u.playing === 0) this.finish(u);
      return;
    }
    this.cancel(u);
    u.done = true;
    if (this.current === u) this.current = null;
    u.opts.onFail?.();
  }

  // Throws the worker, the model and the audio graph away.
  dispose(): void {
    this.stop();
    this.loaded = false;
    this.ready = null;
    const worker = this.worker;
    this.worker = null;
    worker?.terminate();
    void this.ctx?.close().catch(() => {});
    this.ctx = null;
  }

  // The worker died and every utterance in flight went with it.
  private teardown(err: Error): void {
    this.loaded = false;
    this.ready = null;
    const worker = this.worker;
    this.worker = null;
    if (this.current) this.failUtterance(this.current.id);
    this.status({ phase: 'error', detail: `voice failed: ${err.message}` });
    worker?.terminate();
  }
}

// One client per page: the weights cost tens of megabytes and seconds to load,
// and a single AudioContext is what keeps sentences playing back to back.
let client: TtsClient | null = null;
const ttsClient = (): TtsClient => (client ??= new TtsClient());

export const loadTts = (onStatus: (s: TtsStatus) => void): Promise<void> => ttsClient().load(onStatus);

export const ttsReady = (): boolean => !!client && client.isReady;

// Speaks with the neural voice. Kokoro is trained at a natural pace, so there
// is no rate to raise the way there is for the system voice: speed stays 1.
export const speakNeural = (text: string, opts: NeuralSpeakOptions): (() => void) => ttsClient().speak(text, opts);

// Adds a sentence to the utterance already in progress, so a reply that arrives
// a sentence at a time is heard as one continuous piece of speech rather than
// as a series of separate ones. False when there is no open utterance to add to.
export const speakMoreNeural = (text: string): boolean => !!client && client.speakMore(text);

// The streamed reply is complete: the utterance ends when the last sentence has
// played.
export const endNeuralStream = (): void => client?.endStream();

export const stopNeural = (): void => client?.stop();

// Drops the page's whole neural voice, model and audio graph included. Only the
// tests need it, between cases that each set up their own fake worker.
export const resetTts = (): void => {
  client?.dispose();
  client = null;
};
