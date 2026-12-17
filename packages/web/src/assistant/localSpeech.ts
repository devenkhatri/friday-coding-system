// The offline speech engine: voice activity detection (Silero, via onnxruntime)
// cuts the microphone into utterances, and Whisper (transformers.js, WebGPU when
// the machine has it, wasm otherwise) transcribes each one in a worker of its
// own (whisper.worker.ts), so the page never freezes while it listens. Nothing
// leaves the machine and no key is needed.
//
// It runs in two modes on one microphone. In "wake" mode it listens for the wake
// phrase (wakePhrase.ts - "Hey Friday" unless Settings says otherwise) and hands
// over whatever followed; in "talk" mode every utterance
// is a turn of the conversation. The desktop app uses it for both (Chromium's
// own recognition does not work inside Electron); a browser without Web Speech
// uses it for "talk" only.

import type { RecognitionCallbacks, RecognitionHandle } from './speech';
import { looksComplete } from './turns';
import { confirmWakeSpelling, editDistance, matchWake } from './wakePhrase';
import { turnTiming } from './timing';
import { cleanTranscript } from './transcriptFilter';
// Type-only: the library itself is always loaded dynamically (see ensureStarted
// below), so this costs nothing at runtime, but it means `this.vad` and its
// setOptions() calls are checked against the real shape instead of `any`.
import type { MicVAD as MicVadInstance } from '@ricky0123/vad-web';
// Type-only as well: the worker is never imported, only instantiated by URL
// (see WhisperClient.load), so this costs nothing at runtime and the two ends
// of the message protocol cannot drift apart.
import type { WhisperRequest, WhisperResponse } from './whisper.worker';

// Both `.catch()` and a dynamic-import IIFE's `.catch()` type their rejection
// reason as `any`, not `unknown`, so callers get real fields back untyped;
// this narrows to what an Error or a DOMException-shaped rejection carries.
function errInfo(err: unknown): { name?: string; message: string } {
  if (err instanceof Error) return { name: err.name, message: err.message };
  if (typeof err === 'object' && err !== null && 'message' in err) {
    const e = err as { name?: unknown; message?: unknown };
    return { name: typeof e.name === 'string' ? e.name : undefined, message: String(e.message) };
  }
  return { message: String(err) };
}

// How long the detector waits after the voice stops before calling the utterance
// done. Short when the words so far already read like a finished request, long
// when they are clearly mid-sentence, so a breath does not cut a thought in half.
// Shortened from the original 450/1100 (step 3.2, Findings B): those numbers
// carried slack for a final that might be stuck in the same queue as a live
// caption's partial pass. Now that each lane has its own worker (see
// WhisperClient below) a caption can never delay the final, so the detector no
// longer has to wait as long to be safe before calling the utterance done.
const END_QUICK_MS = 350;
const END_SLOW_MS = 800;
// The detector's own minSpeechMs while the person has the floor: short, so a
// quick "wait" or "stop" is not thrown away as a misfire.
const BASE_MIN_SPEECH_MS = 250;

// The half-duplex safety net (Findings A, step 2.2): while Friday is talking and
// for a moment after, its own voice can still slip into the microphone as a
// faint, half-formed echo that never becomes a clean transcript but is loud
// enough to open a segment anyway. Raising the bar for what counts as speech
// during that window keeps those segments from ever starting, which is cheaper
// and more reliable than catching them afterwards with the echo guard.
const HALF_DUPLEX_POSITIVE_SPEECH_THRESHOLD = 0.85;
const HALF_DUPLEX_MIN_SPEECH_MS = 400;
// How long after Friday stops to keep the detector strict: the microphone
// still carries the tail of its voice for about this long.
const HALF_DUPLEX_RELEASE_MS = 1000;

// A partial exists to show the words forming, not to re-transcribe a growing
// utterance from the start on every tick - that is what made a long segment
// cost more with every pass (Findings C). Only the trailing 6 s goes to Whisper.
const PARTIAL_TRAILING_SAMPLES = 16000 * 6;

// A segment with no upper bound is where Whisper loops (Findings C: a noisy
// room produced "Friday, Friday, Friday, ..." seventy times over). The
// installed @ricky0123/vad-web has no maxSpeechMs option of its own (checked
// frame-processor.d.ts and real-time-vad.d.ts), so the cap is enforced here:
// once the buffered segment reaches this many samples, it is cut and sent to
// the worker as if the person had paused, and a fresh segment starts
// buffering right away for whatever they go on to say.
const MAX_SEGMENT_SAMPLES = 16000 * 20;
// Standby (step 5.1) is listening to the whole room on the tiny model, not to
// a person mid-request, so there is no reason to ever let it buffer as long
// as a real conversation turn: a shorter cap keeps a noisy room from running
// the cheap model any longer than the expensive one ever was allowed to.
const MAX_SEGMENT_SAMPLES_WAKE = 16000 * 6;

export interface LocalStatus {
  phase: 'loading' | 'ready' | 'error';
  detail: string;
  progress?: number;
  // Which pipeline this status is about (step 5.1): standby's tiny model and
  // the conversation's chosen one now load independently, so a caller showing
  // one status pill needs to know which download it is watching.
  lane?: 'wake' | 'talk';
}

export type Mode = 'wake' | 'talk' | 'off';

// ---------- vocabulary: names the transcriber should get right ----------
//
// Whisper does not know "Friday AI" or your ticket titles, so it writes what
// they sound like. Given the real names, a transcript is repaired by replacing
// any run of words that is within a small edit distance of a name with the
// name itself: "white bored" becomes "whiteboard", "fix o auth redirect"
// becomes "Fix OAuth redirect".
//
// The list comes from two places that change independently: the server sends
// project, task, label and member names (and the static action/board lexicon,
// step 3.6) whenever the project changes, and the page sends whatever is
// clickable on screen right now, which the server has no way to know. Both are
// kept so replacing one never throws the other away, and merged into the one
// capped, longest-first list applyVocabulary actually reads.
let SERVER_VOCAB: string[] = [];
let SCREEN_VOCAB: string[] = [];
let VOCAB: string[] = [];
const VOCAB_CAP = 150;
function rebuildVocabulary(): void {
  VOCAB = [...new Set([...SERVER_VOCAB, ...SCREEN_VOCAB].map(w => String(w).trim()).filter(w => w.length >= 3))]
    .sort((a, b) => b.length - a.length)
    .slice(0, VOCAB_CAP);
}
export function setVocabulary(words: string[]): void {
  SERVER_VOCAB = words;
  rebuildVocabulary();
}
// The labels on screen right now (a "Retry" button, a "Plan" column) - sent
// alongside `setVocabulary` so a word the person can see repaired the same way
// a project or ticket name is, inside the same cap rather than a second,
// unbounded list.
export function setScreenVocabulary(labels: string[]): void {
  SCREEN_VOCAB = labels;
  rebuildVocabulary();
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export function applyVocabulary(text: string, words: string[] = VOCAB): string {
  if (!words.length || !text) return text;
  const tokens = text.split(/(\s+)/); // keep the whitespace between words
  const wordIdx = tokens.map((t, i) => (i % 2 === 0 && t ? i : -1)).filter(i => i >= 0);
  for (const name of words) {
    const target = norm(name);
    if (!target) continue;
    // A short lexicon entry ("plan", "task", "done") is also an ordinary
    // English word, so an edit-distance match on it catches too much real
    // speech (Findings E's "vocabulary must not eat common words"). An exact
    // match is never a false positive regardless of length, so only the fuzzy
    // pass is restricted to names of five letters or more.
    const allowFuzzy = target.length >= 5;
    const n = name.trim().split(/\s+/).length;
    const budget = Math.max(1, Math.floor(target.length / 5));
    // A one-word name may come back as two words ("white bored"), a long one may lose a word.
    for (let span = n + 1; span >= Math.max(1, n - 1); span--) {
      for (let k = 0; k + span <= wordIdx.length; k++) {
        const idxs = wordIdx.slice(k, k + span);
        const candidate = norm(idxs.map(i => tokens[i]).join(''));
        if (!candidate || Math.abs(candidate.length - target.length) > budget) continue;
        if (candidate === target) {
          if (idxs.map(i => tokens[i]).join(' ') !== name) tokens[idxs[0]] = name;
          for (const i of idxs.slice(1)) tokens[i] = '';
          k += span - 1;
          continue;
        }
        if (!allowFuzzy) continue;
        if (editDistance(candidate, target) <= budget) {
          // Keep the trailing punctuation of the last replaced word.
          const tail = (tokens[idxs[idxs.length - 1]].match(/[.,!?]+$/) ?? [''])[0];
          tokens[idxs[0]] = name + tail;
          for (const i of idxs.slice(1)) tokens[i] = '';
          k += span - 1;
        }
      }
    }
  }
  return tokens
    .join('')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export const localSpeechSupported = (): boolean =>
  typeof window !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof AudioContext !== 'undefined';

// Which Whisper to run. The English-only models are fastest; the multilingual
// ones understand Indian-accented English, Hindi and Hinglish, at a larger
// download. "auto" picks by hardware: base.en on WebGPU, tiny.en on CPU.
export interface VoiceModel {
  id: string;
  label: string;
  hint: string;
  hf: string;
  multilingual: boolean;
}
export const VOICE_MODELS: VoiceModel[] = [
  { id: 'auto', label: 'English (auto)', hint: 'base on GPU, tiny on CPU', hf: '', multilingual: false },
  { id: 'tiny.en', label: 'English, fast', hint: '40 MB', hf: 'onnx-community/whisper-tiny.en', multilingual: false },
  {
    id: 'base.en',
    label: 'English, accurate',
    hint: '75 MB',
    hf: 'onnx-community/whisper-base.en',
    multilingual: false,
  },
  {
    id: 'base',
    label: 'Hinglish + Indian accent',
    hint: 'multilingual, 80 MB',
    hf: 'onnx-community/whisper-base',
    multilingual: true,
  },
  {
    id: 'small',
    label: 'Hinglish, accurate',
    hint: 'multilingual, 250 MB, needs a GPU to feel quick',
    hf: 'onnx-community/whisper-small',
    multilingual: true,
  },
];
const MODEL_KEY = 'friday.voice.model';
export const getVoiceModel = (): string => {
  try {
    return localStorage.getItem(MODEL_KEY) || 'auto';
  } catch {
    return 'auto';
  }
};
export const setVoiceModel = (id: string): void => {
  try {
    localStorage.setItem(MODEL_KEY, id);
  } catch {
    /* private mode */
  }
  // Only the talk lane is tied to what the person picked (step 3.2, step 5.1):
  // the wake lane is always tiny.en regardless of this setting, so a model
  // switch drops just the talk lane's worker, along with whatever it had
  // decided about the GPU, rather than the whole client - standby keeps
  // listening on the worker it already has instead of paying for a reload it
  // has no reason to need.
  whisper?.dropTalkLane();
};

// Test-only: dropTalkLane above deliberately leaves the wake lane's worker
// running, so it can no longer serve as "start the next test with nothing
// loaded" the way terminating the whole client used to. This drops both
// lanes, for a test's beforeEach to call between cases; nothing in the app
// itself has a reason to reset both lanes together.
export function resetVoiceEngineForTests(): void {
  whisper?.terminate();
  whisper = null;
}

// The two lanes a WhisperClient runs (step 5.1): 'wake' is standby's own tiny
// model, always tiny.en regardless of what the person picked, so it stays
// cheap for as long as it is listening to the whole room; 'talk' is whatever
// model the person chose for a real conversation.
type Lane = 'wake' | 'talk';
const WAKE_LANE_MODEL: VoiceModel = VOICE_MODELS.find(m => m.id === 'tiny.en')!;

// The page's end of the worker protocol: two workers, one per lane, each
// holding its own single pipeline, and a transcription is a message out and a
// message back matched by id. Everything about how a model is loaded and
// which device it runs on lives in the worker; this side only asks and waits.
//
// Two workers rather than one holding two lanes (step 3.2, Findings B) is the
// point: a single shared worker is still one JS thread with one queue, so a
// live caption's partial pass and a request's final still waited behind each
// other even though they were logically separate lanes - that queueing is
// exactly what stacked queue_wait_ms up past a second. A worker's module
// state, including whisper.worker.ts's own `queue` variable, is created fresh
// per Worker instance, so giving each lane its own worker gives it, for free,
// a queue nothing on the other lane can ever get in front of.
class WhisperClient {
  private workers: Record<Lane, Worker | null> = { wake: null, talk: null };
  // Each lane's own "loaded and ready" promise and the resolve/reject that
  // will settle it once its worker answers with that lane's 'ready' or
  // load-time 'error' - the two lanes never wait on each other.
  private laneReady: Record<Lane, Promise<void> | null> = { wake: null, talk: null };
  private laneSettle: Record<Lane, { resolve: () => void; reject: (err: Error) => void } | null> = {
    wake: null,
    talk: null,
  };
  private status: (s: LocalStatus) => void = () => {};
  private pending = new Map<
    number,
    { resolve: (result: { text: string; ms: number }) => void; reject: (err: Error) => void }
  >();
  // Which lane each pending request belongs to, so one lane's worker dying
  // only fails that lane's own requests - the other lane is a wholly separate
  // worker and keeps whatever it was doing.
  private pendingLane = new Map<number, Lane>();
  private nextId = 1;
  private laneModelId: Record<Lane, string> = { wake: 'tiny.en', talk: 'auto' };

  private ensureWorker(lane: Lane): Worker {
    const existing = this.workers[lane];
    if (existing) return existing;
    const worker = new Worker(new URL('./whisper.worker.ts', import.meta.url), { type: 'module' });
    worker.onmessage = (event: MessageEvent<WhisperResponse>) => this.receive(event.data);
    worker.onerror = event => {
      // A worker that dies takes every transcription in flight with it, but
      // only on its own lane now - the other lane is a separate process and
      // keeps running. The next utterance on this lane starts a fresh worker.
      this.dropLane(lane, new Error(event.message || 'the voice worker stopped'));
    };
    this.workers[lane] = worker;
    return worker;
  }

  // Loads one lane on the first call; later calls wait on that same load. The
  // status callback is replaced every time because the listener that wants to
  // hear about the download may be a new one - the provider rebuilds
  // LocalListener when the microphone changes - while a loaded lane is
  // deliberately kept.
  private loadLane(lane: Lane, chosen: VoiceModel, onStatus: (s: LocalStatus) => void): Promise<void> {
    this.status = onStatus;
    const existing = this.laneReady[lane];
    if (existing) return existing;
    this.laneModelId[lane] = chosen.id;
    const worker = this.ensureWorker(lane);
    const ready = new Promise<void>((resolve, reject) => {
      this.laneSettle[lane] = { resolve, reject };
    });
    this.laneReady[lane] = ready;
    // A failed load leaves nothing behind for this lane, so asking again (a
    // different model, or the network came back) starts a clean attempt
    // rather than handing out the same rejection for the rest of the session.
    ready.catch((err: unknown) => {
      const detail = err instanceof Error ? err.message : String(err);
      if (this.laneReady[lane] === ready) this.laneReady[lane] = null;
      this.status({ phase: 'error', detail: `voice model failed: ${detail}`, lane });
    });
    const load: WhisperRequest = {
      type: 'load',
      lane,
      model: { id: chosen.id, hf: chosen.hf, multilingual: chosen.multilingual },
      // A page with no WebGPU at all saves the worker a doomed attempt, and it
      // is the page that knows: a worker has a `navigator.gpu` of its own even
      // where the page has had it taken away (the end-to-end harness does).
      // It has to be a truthiness test, not `'gpu' in navigator`: taking WebGPU
      // away is done by defining a getter that answers undefined, so the
      // property is still there.
      forceWasm: !(navigator as { gpu?: unknown }).gpu,
    };
    worker.postMessage(load);
    return ready;
  }

  // Standby's own tiny model, loaded first (step 5.1) so a wake word never
  // waits on the conversation model, which may be several times its size.
  loadWake(onStatus: (s: LocalStatus) => void): Promise<void> {
    return this.loadLane('wake', WAKE_LANE_MODEL, onStatus);
  }

  // The model the person chose for a conversation, loaded only once one
  // actually starts and cached from then on - it is never asked for merely to
  // stand by.
  loadTalk(onStatus: (s: LocalStatus) => void): Promise<void> {
    const chosen = VOICE_MODELS.find(m => m.id === getVoiceModel()) ?? VOICE_MODELS[0];
    return this.loadLane('talk', chosen, onStatus);
  }

  // Each lane runs on its own worker (step 3.2), so a final is never queued
  // behind a partial: they are not merely different requests, they are
  // different threads. There is nothing left here to guard against a partial
  // getting in a final's way - LocalListener.partial() always asks the wake
  // lane, never the lane a talk-mode final will use, so the two can never
  // even reach the same worker's queue.
  async transcribe(audio: Float32Array, lane: Lane, language?: string): Promise<{ text: string; ms: number }> {
    await (lane === 'wake' ? this.loadWake(this.status) : this.loadTalk(this.status));
    const worker = this.workers[lane];
    if (!worker) throw new Error('the voice worker is gone');
    const id = this.nextId++;
    this.pendingLane.set(id, lane);
    return await new Promise<{ text: string; ms: number }>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const req: WhisperRequest = { type: 'transcribe', id, lane, audio, language };
      // The audio is handed over rather than copied: vad-web builds a fresh
      // Float32Array for every segment and never looks at it again, so the only
      // rule on this side is not to read the audio after posting it.
      worker.postMessage(req, [audio.buffer as ArrayBuffer]);
    });
  }

  terminate(): void {
    (['wake', 'talk'] as const).forEach(lane => this.dropLane(lane, new Error('the voice model was replaced')));
  }

  // Tears down only the talk lane's worker (step 3.2, step 5.1): a model
  // switch is about what the person picked for a conversation, which has
  // nothing to do with standby's own tiny.en on the wake lane, so that worker
  // - and whatever it already decided about the GPU - is left running.
  dropTalkLane(): void {
    this.dropLane('talk', new Error('the voice model was replaced'));
  }

  private dropLane(lane: Lane, err: Error): void {
    const worker = this.workers[lane];
    this.workers[lane] = null;
    // A load that never finished must not leave whoever is awaiting it
    // hanging forever; a lane that already loaded settles a second time,
    // which a promise simply ignores.
    this.laneSettle[lane]?.reject(err);
    this.laneSettle[lane] = null;
    this.laneReady[lane] = null;
    for (const [id, l] of this.pendingLane) {
      if (l !== lane) continue;
      this.pending.get(id)?.reject(err);
      this.pending.delete(id);
      this.pendingLane.delete(id);
    }
    worker?.terminate();
  }

  private receive(msg: WhisperResponse): void {
    switch (msg.type) {
      case 'status':
        this.status({ phase: 'loading', detail: msg.detail, progress: msg.progress, lane: msg.lane });
        return;
      case 'ready':
        // Said here rather than in the worker because worker console output
        // reaches neither the Electron log nor the end-to-end harness. The
        // worker only sends this after its own GPU warmup pass (step 3.2),
        // so this line always means the lane is actually ready to transcribe
        // at speed, not merely that its weights are loaded.
        console.info(`[friday voice] whisper ${this.laneModelId[msg.lane]} (${msg.lane}) ready on ${msg.device}`);
        this.status({
          phase: 'ready',
          detail: msg.device === 'webgpu' ? 'voice ready (GPU)' : 'voice ready',
          lane: msg.lane,
        });
        this.laneSettle[msg.lane]?.resolve();
        return;
      case 'warn':
        console.warn(`[friday voice] ${msg.message}`);
        return;
      case 'result':
        this.pending.get(msg.id)?.resolve({ text: msg.text, ms: msg.ms });
        this.pending.delete(msg.id);
        this.pendingLane.delete(msg.id);
        return;
      case 'error':
        if (msg.id === null) {
          if (msg.lane) this.laneSettle[msg.lane]?.reject(new Error(msg.message));
          return;
        }
        this.pending.get(msg.id)?.reject(new Error(msg.message));
        this.pending.delete(msg.id);
        this.pendingLane.delete(msg.id);
        return;
    }
  }
}

// One worker per page, shared by every LocalListener: the weights cost tens of
// megabytes and seconds to load, so restarting the engine (a new microphone, a
// conversation ending) must not throw them away. Only a model switch does.
let whisper: WhisperClient | null = null;
function whisperClient(): WhisperClient {
  whisper ??= new WhisperClient();
  return whisper;
}

export interface LocalListenerCallbacks extends RecognitionCallbacks {
  // `word` is the exact spelling that matched (step 5.2), for a caller that
  // wants to confirm it later via LocalListener.confirmPendingWakeSpelling -
  // optional so an existing `rest => ...` implementation keeps compiling.
  onWake: (rest: string, word?: string) => void;
  onStatus: (s: LocalStatus) => void;
  onMode: (mode: Mode) => void;
  // Microphone level (0-1) and the VAD's speech probability, a few times a second.
  onLevel: (level: number, speech: number) => void;
  // Every transcription, wake-word hit or not, so the UI can show what was heard.
  onHeard: (text: string, wake: boolean) => void;
}

const DEVICE_KEY = 'friday.mic.deviceId';
export const getPreferredDevice = (): string => {
  try {
    return localStorage.getItem(DEVICE_KEY) ?? '';
  } catch {
    return '';
  }
};
export const setPreferredDevice = (id: string): void => {
  try {
    if (id) localStorage.setItem(DEVICE_KEY, id);
    else localStorage.removeItem(DEVICE_KEY);
  } catch {
    /* private mode */
  }
};

export interface MicDevice {
  id: string;
  label: string;
}
export async function listMicrophones(): Promise<MicDevice[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const all = await navigator.mediaDevices.enumerateDevices();
  return all
    .filter(d => d.kind === 'audioinput')
    .map((d, i) => ({ id: d.deviceId, label: d.label || `Microphone ${i + 1}` }));
}

// The constraints every engine uses: one channel, the browser's own cleanup on,
// and the chosen device when there is one (falling back to the default if it is gone).
export function micStream(): Promise<MediaStream> {
  const id = getPreferredDevice();
  const audio: MediaTrackConstraints = {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  };
  const withDevice = id ? { ...audio, deviceId: { exact: id } } : audio;
  return navigator.mediaDevices.getUserMedia({ audio: withDevice }).catch((err: unknown) => {
    if (id && errInfo(err).name === 'OverconstrainedError') {
      setPreferredDevice('');
      return navigator.mediaDevices.getUserMedia({ audio });
    }
    throw err;
  });
}

// A short two-tone chime so "Hey Friday" is acknowledged before the window is even up.
export function chime(): void {
  try {
    const ctx = new AudioContext();
    const play = (freq: number, at: number) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, ctx.currentTime + at);
      g.gain.exponentialRampToValueAtTime(0.18, ctx.currentTime + at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + 0.22);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + at);
      o.stop(ctx.currentTime + at + 0.25);
    };
    play(660, 0);
    play(990, 0.14);
    setTimeout(() => {
      ctx.close().catch(() => {});
    }, 800);
  } catch {
    /* no audio output is fine */
  }
}

export class LocalListener {
  private vad: MicVadInstance | null = null;
  private mode: Mode = 'off';
  private cb: LocalListenerCallbacks;
  private whisper: WhisperClient | null = null;
  private starting: Promise<void> | null = null;
  // The final's own queue: it never shares a chain with a partial (step 3.2),
  // so a final is never left waiting behind whatever partial pass happened to
  // be running when the person stopped talking.
  private finalQueue: Promise<void> = Promise.resolve();
  // Set the moment an utterance ends and cleared once that final's answer (or
  // failure) is in. While true, a new partial is not even attempted.
  private finalPending = false;
  // The spelling a wake hit matched on, held here rather than learned right
  // away (step 5.2, Findings D): a fuzzy hit on ordinary room noise must not
  // teach itself just because it happened, only once the conversation it
  // opened actually sent a request. Overwritten by whatever wake hit is most
  // recent - an abandoned wake never gets confirmed by a later, unrelated one.
  private pendingSpelling: string | null = null;
  // Bumped every time a segment ends (cleanly or by misfire): a partial pass
  // captures this before it awaits the worker, and a result that comes back
  // for a generation that is no longer current is a stale guess about an
  // utterance that is already over, so it is dropped rather than shown.
  private segmentGeneration = 0;
  // Live partials: while the detector says speech is in progress, the audio so
  // far is re-transcribed on a timer and shown as it forms, like dictation.
  private speaking = false;
  private segment: Float32Array[] = [];
  // Samples buffered in `segment` since it was last reset: counted rather than
  // summed with a `.reduce()` on every frame, since this is read 8 times a
  // second's worth more often than that (step 3.4's 20 s cap).
  private segmentSamples = 0;
  private partialTimer: number | null = null;
  private partialBusy = false;
  // The half-duplex window: the timer that restores the normal detector
  // settings once Friday has been quiet for a moment, and the library's own
  // positiveSpeechThreshold default, read once from the library so the value
  // this restores to is never a second, drifting copy of a number defined there.
  private halfDuplexTimer: number | null = null;
  private basePositiveSpeechThreshold = 0.3;
  // The mode actually applied to the vad right now (started or paused), as
  // opposed to `mode`, which is only the most recently requested one. The gap
  // between the two is exactly a transition in flight; a repeat call for a
  // mode that is both requested and already applied touches nothing (step
  // 5.4) - a rearmed wake-word effect used to call setMode('wake') on every
  // preference change, not only when the wake word itself was toggled, and
  // each of those calls paused and restarted the microphone for no reason.
  private armedMode: Mode = 'off';
  // Bumped on every call so that when several setMode() calls for the same
  // mode overlap while one is still mid-transition, only the most recent one
  // - the last word on what the mode should be - is the one that actually
  // touches the vad; an earlier, now-stale call finds itself outrun and quits.
  private modeGeneration = 0;

  constructor(cb: LocalListenerCallbacks) {
    this.cb = cb;
  }

  get currentMode(): Mode {
    return this.mode;
  }

  async setMode(mode: Mode): Promise<void> {
    // Already exactly where this call wants to be, and nothing is mid-flight
    // to get there: a true no-op, resolved before even yielding a microtask.
    if (this.mode === mode && this.armedMode === mode) return;
    this.mode = mode;
    const gen = ++this.modeGeneration;
    // Yield a microtask so an uncoordinated setMode('off') immediately followed by
    // setMode(restMode()) (AssistantProvider.stopMic()) collapses into one no-op
    // instead of pausing the vad and re-acquiring the mic via a slow getUserMedia().
    await Promise.resolve();
    if (this.mode !== mode || gen !== this.modeGeneration) return;
    if (mode === 'off') {
      await this.vad?.pause();
      this.armedMode = 'off';
      this.cb.onMode('off');
      return;
    }
    await this.ensureStarted();
    // The conversation model is worth its download only once a conversation
    // is actually starting (step 5.1); firing this here rather than at
    // startup is what keeps it from ever being paid for by standby alone.
    // loadTalk() memoizes on its own, so a mode already in talk costs nothing
    // extra here beyond the one microtask this method already yields.
    if (mode === 'talk') this.whisper?.loadTalk(this.cb.onStatus).catch(() => {});
    if (this.mode !== 'off' && gen === this.modeGeneration) {
      await this.vad?.start();
      this.armedMode = this.mode;
      this.cb.onMode(this.mode);
      console.info(`[friday voice] mode ${this.mode}`);
    }
  }

  private ensureStarted(): Promise<void> {
    if (this.starting) return this.starting;
    this.starting = (async () => {
      this.whisper = whisperClient();
      // The tiny model loads first (step 5.1): standby's ear has to be ready
      // fast, well before the conversation model - which may be many times
      // its size - has even started downloading.
      await this.whisper.loadWake(this.cb.onStatus);
      const { MicVAD, getDefaultRealTimeVADOptions } = await import('@ricky0123/vad-web');
      this.basePositiveSpeechThreshold = getDefaultRealTimeVADOptions('v5').positiveSpeechThreshold;
      let frames = 0;
      const PARTIAL_EVERY_MS = 900;
      this.vad = await MicVAD.new({
        baseAssetPath: '/vad/',
        onnxWASMBasePath: '/vad/',
        model: 'v5',
        startOnLoad: false,
        getStream: micStream,
        onFrameProcessed: (probs: { isSpeech: number }, frame: Float32Array) => {
          // This one runs on every 32 ms of audio and throwing in here is
          // uncatchable from the app's side: the library calls it with `void`
          // from the audio worklet's message handler, so an exception lands in
          // the page as an uncaught error rather than anywhere this code could
          // report it. Nothing is worth that, least of all a level meter.
          if (!frame?.length) return;
          if (this.speaking) {
            this.segment.push(new Float32Array(frame));
            this.segmentSamples += frame.length;
            // Standby's cap is far shorter (step 5.1): it is listening to
            // the whole room, not to a person mid-request.
            const cap = this.mode === 'wake' ? MAX_SEGMENT_SAMPLES_WAKE : MAX_SEGMENT_SAMPLES;
            if (this.segmentSamples >= cap) this.forceSegmentSplit();
          }
          // Every ~4th frame (about 8 times a second) is plenty for a meter.
          if (++frames % 4 !== 0) return;
          let sum = 0;
          for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
          const rms = Math.sqrt(sum / frame.length);
          this.cb.onLevel(Math.min(1, rms * 6), probs.isSpeech);
        },
        redemptionMs: END_SLOW_MS,
        minSpeechMs: BASE_MIN_SPEECH_MS,
        preSpeechPadMs: 250,
        onSpeechStart: () => {
          this.speaking = true;
          this.segment = [];
          this.segmentSamples = 0;
          this.vad?.setOptions({ redemptionMs: END_SLOW_MS });
          if (this.mode === 'talk') this.cb.onInterim('…');
          if (this.partialTimer) window.clearInterval(this.partialTimer);
          this.partialTimer = window.setInterval(() => this.partial(), PARTIAL_EVERY_MS);
        },
        onSpeechEnd: (audio: Float32Array) => {
          // The utterance is over: this is where a spoken turn's clock starts.
          turnTiming.mark('speech_end');
          this.speaking = false;
          if (this.partialTimer) {
            window.clearInterval(this.partialTimer);
            this.partialTimer = null;
          }
          this.segment = [];
          this.segmentSamples = 0;
          // Any partial still in flight belongs to the segment that just
          // ended; bumping the generation is what makes its result arrive too
          // late to matter, and finalPending is what stops a new one from
          // starting while this final is out (step 3.2).
          this.segmentGeneration++;
          this.finalPending = true;
          this.finalQueue = this.finalQueue
            .then(() => this.transcribeSegment(audio))
            .catch(() => {})
            .finally(() => {
              this.finalPending = false;
            });
        },
        onVADMisfire: () => {
          this.speaking = false;
          if (this.partialTimer) {
            window.clearInterval(this.partialTimer);
            this.partialTimer = null;
          }
          this.segment = [];
          this.segmentSamples = 0;
          this.segmentGeneration++;
          if (this.mode === 'talk') this.cb.onInterim('');
        },
        // The library's own default reconnects with a bare getUserMedia() call
        // when a paused engine resumes, which drops whatever microphone the
        // person chose back to the system default (Findings C). Routing it
        // through the app's own micStream() keeps the chosen device - and its
        // fallback to the default if that device is gone - on every resume,
        // not only on the very first start.
        resumeStream: () => micStream(),
      });
    })().catch((err: unknown) => {
      this.starting = null;
      console.error('[friday voice] engine failed to start:', err);
      const info = errInfo(err);
      this.cb.onStatus({
        phase: 'error',
        detail: info.name === 'NotAllowedError' ? 'microphone blocked' : `voice failed: ${info.message.slice(0, 80)}`,
      });
      this.cb.onError(info.name === 'NotAllowedError' ? 'not-allowed' : info.message);
      throw err;
    });
    return this.starting;
  }

  // Joins every frame buffered for the current segment into one Float32Array,
  // in order. Shared by the 20 s cap below and nowhere else - the partial
  // pass (below) only ever wants the trailing slice of this, not the whole
  // thing, so it walks the frames itself instead of calling this and trimming.
  private concatSegment(): Float32Array {
    const total = this.segment.reduce((n, f) => n + f.length, 0);
    const audio = new Float32Array(total);
    let off = 0;
    for (const f of this.segment) {
      audio.set(f, off);
      off += f.length;
    }
    return audio;
  }

  // Bound the utterance (step 3.4): a segment this long is more likely a noisy
  // room than a single breath, and Whisper on a long buffer is where the
  // "Friday, Friday, Friday, ..." loop of Findings C came from. Cut what has
  // been buffered so far to the worker exactly as `onSpeechEnd` would, but
  // without telling the detector speech has stopped - it has not, so the next
  // 20 s starts buffering immediately and the person never sees a gap.
  private forceSegmentSplit(): void {
    const audio = this.concatSegment();
    this.segment = [];
    this.segmentSamples = 0;
    this.segmentGeneration++;
    this.finalPending = true;
    this.finalQueue = this.finalQueue
      .then(() => this.transcribeSegment(audio))
      .catch(() => {})
      .finally(() => {
        this.finalPending = false;
      });
  }

  // One pass over the trailing 6 s of the speech so far, shown as interim
  // text. Skipped when a pass is already running (a slow CPU just updates
  // less often) or when a final is queued or running - once speech has ended
  // there is nothing left mid-formation to caption.
  private partial(): void {
    const whisper = this.whisper;
    if (!this.speaking || this.partialBusy || !whisper || this.mode === 'off' || this.finalPending) return;
    const total = this.segment.reduce((n, f) => n + f.length, 0);
    if (total < 16000 * 0.8) return;
    // Walk the buffered frames from the end, collecting at most the trailing
    // PARTIAL_TRAILING_SAMPLES: re-transcribing the whole growing segment on
    // every tick is what made a long utterance cost more with every pass.
    const take = Math.min(total, PARTIAL_TRAILING_SAMPLES);
    const frames: Float32Array[] = [];
    let filled = 0;
    for (let i = this.segment.length - 1; i >= 0 && filled < take; i--) {
      const f = this.segment[i];
      const need = take - filled;
      if (f.length <= need) {
        frames.unshift(f);
        filled += f.length;
      } else {
        frames.unshift(f.subarray(f.length - need));
        filled += need;
      }
    }
    const audio = new Float32Array(filled);
    let off = 0;
    for (const f of frames) {
      audio.set(f, off);
      off += f.length;
    }
    this.partialBusy = true;
    const gen = this.segmentGeneration;
    // A partial always runs on the wake lane's cheap tiny.en model (step 3.2),
    // never the lane a talk-mode final will use: a live caption is a nice
    // extra, not something worth ever making the final wait behind, and the
    // two can only ever queue behind each other if they share a worker.
    whisper
      .transcribe(audio, 'wake', 'en')
      .then(({ text: raw }) => {
        this.partialBusy = false;
        // Speech may have ended, or a new segment begun, while this pass was
        // running in the worker; a stale guess must never surface as if it
        // were what is being said right now.
        if (gen !== this.segmentGeneration || !this.speaking) return;
        // Bound the utterance and filter loops (step 3.4): a partial is a live
        // guess taken mid-utterance, exactly where a stuck Whisper pass on a
        // noisy segment starts looping, so it gets the same treatment as a
        // final rather than only the old bracket-only filter.
        const text = cleanTranscript(raw.replace(/\s+/g, ' ').trim());
        if (text) {
          if (this.mode === 'talk') this.cb.onInterim(applyVocabulary(text));
          else this.cb.onHeard(text, matchWake(text).hit);
          // Adapt how long the detector keeps waiting to what has been said so far.
          this.vad?.setOptions({ redemptionMs: looksComplete(text) ? END_QUICK_MS : END_SLOW_MS });
        }
      })
      .catch(() => {
        // Either the worker refused this lane because a final is in flight, or
        // the pass itself failed; the final transcription still runs either way.
        this.partialBusy = false;
      });
  }

  private async transcribeSegment(audio: Float32Array): Promise<void> {
    const whisper = this.whisper;
    if (this.mode === 'off' || !whisper) return;
    // Under 0.4 s is a click or a breath; Whisper would make something up.
    if (audio.length < 16000 * 0.4) {
      if (this.mode === 'talk') this.cb.onInterim('');
      return;
    }
    // Measured before the audio is handed to the worker, which detaches it.
    const seconds = audio.length / 16000;
    const t0 = performance.now();
    // Wake mode's final stays on the wake lane's tiny.en, the same lane its
    // own partials use - there is no separate model for standby to hand off
    // to. Talk mode's final is the one that goes to the person's chosen
    // model, on the talk lane, which no partial ever touches (see partial()
    // above), so it is never queued behind one.
    const lane: Lane = this.mode === 'wake' ? 'wake' : 'talk';
    let text = '';
    let workerMs = 0;
    try {
      const result = await whisper.transcribe(audio, lane, this.mode === 'wake' ? 'en' : undefined);
      text = result.text.replace(/\s+/g, ' ').trim();
      workerMs = result.ms;
    } catch (err) {
      // The worker rebuilds itself on the CPU when a GPU pipeline will not run,
      // so anything that reaches here is a failure it could not recover from.
      console.error('[friday voice] transcription failed:', err);
      const detail = errInfo(err).message;
      this.cb.onStatus({ phase: 'error', detail: `voice failed: ${detail.slice(0, 80)}` });
      if (this.mode === 'talk') this.cb.onInterim('');
      return;
    }
    const roundTripMs = Math.round(performance.now() - t0);
    // The worker's own `ms` is only Whisper's pipeline time; the rest of this
    // round trip is queue_wait_ms, the time the request spent waiting its turn
    // in here (step 3.2 is what keeps that number small by never letting a
    // partial sit ahead of a final). Reported as a prefix before "talk:"/
    // "wake:" rather than appended after the closing parenthesis, so the
    // end-to-end harness's regex - which reads "(...)" as the very end of the
    // line - keeps matching this line unchanged.
    const queueWaitMs = Math.max(0, roundTripMs - workerMs);
    console.info(
      `[friday voice] queue_wait_ms=${queueWaitMs} lane=${lane} ${this.mode}: "${text}" (${seconds.toFixed(1)}s audio, ${roundTripMs}ms)`,
    );
    // Logged above as Whisper actually wrote it, so a loop is visible in the
    // console even though cleanTranscript is what decides whether it goes on
    // to the brain (step 3.4): collapse a stutter first, then judge what is
    // left, the same treatment a partial gets.
    text = cleanTranscript(text);
    if (!text) {
      if (this.mode === 'talk') this.cb.onInterim('');
      return;
    }
    // The whole utterance is transcribed: this is what the person actually said.
    turnTiming.mark('transcript');
    if (this.mode === 'wake') {
      const w = matchWake(text);
      this.cb.onHeard(text, w.hit);
      if (w.hit) {
        this.pendingSpelling = w.word;
        chime();
        this.cb.onWake(w.rest, w.word);
      }
      return;
    }
    this.cb.onHeard(text, false);
    if (this.mode === 'talk') {
      this.cb.onInterim('');
      this.cb.onFinal(applyVocabulary(text));
    }
  }

  // The half-duplex safety net: the conversation calls this the moment Friday's
  // voice starts and the moment it stops, so the detector is stricter for
  // exactly as long as an echo could plausibly still be in the room.
  // Turning it on takes effect at once, because the echo starts the instant
  // speech does; turning it off waits a second, because the microphone still
  // carries the tail of Friday's voice for that long after the audio stops.
  setSpeaking(on: boolean): void {
    if (this.halfDuplexTimer !== null) {
      window.clearTimeout(this.halfDuplexTimer);
      this.halfDuplexTimer = null;
    }
    if (on) {
      this.vad?.setOptions({
        positiveSpeechThreshold: HALF_DUPLEX_POSITIVE_SPEECH_THRESHOLD,
        minSpeechMs: HALF_DUPLEX_MIN_SPEECH_MS,
      });
      return;
    }
    this.halfDuplexTimer = window.setTimeout(() => {
      this.halfDuplexTimer = null;
      this.vad?.setOptions({
        positiveSpeechThreshold: this.basePositiveSpeechThreshold,
        minSpeechMs: BASE_MIN_SPEECH_MS,
      });
    }, HALF_DUPLEX_RELEASE_MS);
  }

  // Called by the provider once the conversation that a wake hit opened has
  // actually sent a request to the brain (step 5.2) - only then is the
  // spelling that opened it worth remembering, so a fuzzy hit on ordinary
  // room noise (Findings D) never teaches itself a new wake word just because
  // it happened to fire. A no-op when there is nothing pending, which covers
  // both "no wake happened" and "already confirmed".
  confirmPendingWakeSpelling(): void {
    if (!this.pendingSpelling) return;
    confirmWakeSpelling(this.pendingSpelling);
    this.pendingSpelling = null;
  }

  // The RecognitionHandle shape the conversation expects, for "talk" mode.
  asHandle(): RecognitionHandle {
    return {
      stop: () => {
        // Fire-and-forget: RecognitionHandle.stop is a synchronous callback contract.
        void this.setMode('off');
        this.cb.onEnd();
      },
    };
  }

  async destroy(): Promise<void> {
    this.mode = 'off';
    this.armedMode = 'off';
    this.modeGeneration++;
    this.speaking = false;
    this.finalPending = false;
    this.pendingSpelling = null;
    this.segmentGeneration++;
    if (this.partialTimer) {
      window.clearInterval(this.partialTimer);
      this.partialTimer = null;
    }
    if (this.halfDuplexTimer !== null) {
      window.clearTimeout(this.halfDuplexTimer);
      this.halfDuplexTimer = null;
    }
    try {
      await this.vad?.destroy();
    } catch {
      /* already gone */
    }
    this.vad = null;
    this.starting = null;
    // The worker itself stays up with the model in it: a new listener asks
    // whisperClient() for it again and listens without a second download.
    this.whisper = null;
    this.cb.onMode('off');
    this.cb.onLevel(0, 0);
  }
}
