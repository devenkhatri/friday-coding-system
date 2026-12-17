// Whisper, off the main thread.
//
// transformers.js and onnxruntime hold whichever core they run on for the whole
// of a transcription, so with the model in the page every utterance froze
// everything the page was drawing - the orb, the level meter, the HUD - for as
// long as Whisper took: a quarter of a second on a warm GPU, several seconds on
// wasm behind a queued partial. Worse, a fault inside that stack landed in the
// renderer and took the window with it (Findings C). Here the model lives in a
// worker of its own: the page posts audio and receives words, and nothing else
// it does can be blocked, or brought down, by what happens in here.
//
// The worker also owns the choice of device, because it is the only place that
// can see whether the GPU path really works. It tries WebGPU first (unless the
// page already knows there is none), falls back to wasm when the pipeline will
// not build, and falls back again - for the rest of the worker's life - when a
// pipeline that built on the GPU then fails to run.
//
// Step 5.1: standby and a conversation want different models - a tiny, cheap
// one listening to the whole room all day, and whatever the person picked for
// the words that actually matter - so this one worker holds two independent
// pipelines, one per "lane", rather than forcing the room's chatter and a real
// request to share a single, larger model. A `lane` on every message says
// which pipeline it is about; the two never touch each other's state, and the
// one thing they still share is the queue, since only one of them is ever
// actually listening at a time (wake and talk are two modes of one microphone).

import { pipeline, env } from '@huggingface/transformers';
import type { AutomaticSpeechRecognitionPipeline, ProgressInfo } from '@huggingface/transformers';

export type WhisperDevice = 'webgpu' | 'wasm';
export type WhisperLane = 'wake' | 'talk';

// Which Whisper to load. The page resolves the person's choice against
// VOICE_MODELS (localSpeech.ts) and sends the result, so the catalogue stays in
// one place and the worker needs nothing from the app but these three fields.
export interface WhisperModelSpec {
  id: string;
  // The Hugging Face repository, or '' for the "auto" model: pick by device.
  hf: string;
  multilingual: boolean;
}

export type WhisperRequest =
  | { type: 'load'; lane: WhisperLane; model: WhisperModelSpec; forceWasm: boolean }
  | { type: 'transcribe'; id: number; lane: WhisperLane; audio: Float32Array; language?: string };

export type WhisperResponse =
  | { type: 'status'; lane: WhisperLane; detail: string; progress?: number }
  | { type: 'ready'; lane: WhisperLane; device: WhisperDevice }
  // Something the page should print. Console output from a worker does not
  // reach the Electron log or the end-to-end harness, so every "[friday voice]"
  // line this worker has to say is said by the page on its behalf.
  | { type: 'warn'; message: string }
  // `ms` is Whisper's own time, without however long the request waited its
  // turn in here; the page measures the round trip separately, and step 3.2 of
  // the voice plan is about closing the gap between the two. No `lane` here:
  // the id alone is enough for the page to route the answer, since it is the
  // page that chose which lane to ask.
  | { type: 'result'; id: number; text: string; ms: number }
  // `id` is null for a failure to load, which belongs to no one transcription
  // but does belong to one lane.
  | { type: 'error'; id: number | null; lane?: WhisperLane; message: string };

// What "auto" means: the best model the device can keep up with. Base on a GPU
// is noticeably better than tiny; on wasm, tiny keeps a three-second utterance
// under a second on a laptop CPU.
const AUTO_MODEL: Record<WhisperDevice, string> = {
  webgpu: 'onnx-community/whisper-base.en',
  wasm: 'onnx-community/whisper-tiny.en',
};

// The web app is compiled with the DOM lib, so `self` is typed as a window
// here. This is the same object under the shape it really has in a worker.
const port = self as unknown as {
  postMessage(message: WhisperResponse): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<WhisperRequest>) => void): void;
};
const post = (message: WhisperResponse): void => port.postMessage(message);

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

interface Loaded {
  pipe: AutomaticSpeechRecognitionPipeline;
  device: WhisperDevice;
  model: WhisperModelSpec;
}

// One independent pipeline per lane: each has its own build in flight (or not)
// and its own memory of whether the GPU turned out to be unusable, so a
// standby model failing over to the CPU says nothing about whether the
// conversation model - a different set of weights entirely - can still try it.
interface LaneState {
  loaded: Promise<Loaded> | null;
  gpuIsBroken: boolean;
}
const lanes: Record<WhisperLane, LaneState> = {
  wake: { loaded: null, gpuIsBroken: false },
  talk: { loaded: null, gpuIsBroken: false },
};
// Whisper runs one utterance at a time - a pipeline is a single model instance
// and two overlapping calls would fight over it - and every lane's loads and
// transcriptions share this one queue. That is safe rather than a bottleneck:
// wake and talk are two modes of one microphone, never listening at once, so
// there is never a real reason for the two lanes' work to run concurrently.
let queue: Promise<void> = Promise.resolve();

async function build(lane: WhisperLane, model: WhisperModelSpec, wasmOnly: boolean): Promise<Loaded> {
  env.allowLocalModels = false;
  const state = lanes[lane];
  const seen = new Map<string, number>();
  const progress_callback = (p: ProgressInfo): void => {
    if (p.status !== 'progress' || !p.file) return;
    seen.set(p.file, Number(p.progress) || 0);
    let sum = 0;
    for (const v of seen.values()) sum += v;
    const avg = sum / seen.size;
    const label = lane === 'wake' ? 'standby model' : 'voice model';
    post({ type: 'status', lane, detail: `downloading ${label} ${Math.round(avg)}%`, progress: avg });
  };
  post({ type: 'status', lane, detail: lane === 'wake' ? 'loading standby model' : 'loading voice model' });
  if (!wasmOnly && !state.gpuIsBroken && (navigator as { gpu?: unknown }).gpu) {
    try {
      const pipe = await pipeline('automatic-speech-recognition', model.hf || AUTO_MODEL.webgpu, {
        device: 'webgpu',
        dtype: 'fp32',
        progress_callback,
      });
      return { pipe, device: 'webgpu', model };
    } catch (err) {
      // WebGPU is missing or broken on this machine: the CPU path is slower but always works.
      post({ type: 'warn', message: `WebGPU whisper (${lane}) failed, falling back to wasm: ${reason(err)}` });
      seen.clear();
    }
  }
  const pipe = await pipeline('automatic-speech-recognition', model.hf || AUTO_MODEL.wasm, {
    device: 'wasm',
    dtype: 'q8',
    progress_callback,
  });
  return { pipe, device: 'wasm', model };
}

// Builds the pipeline and tells the page how it went. A failure leaves nothing
// loaded, so the page can ask again (with a different model, or after the
// network came back) instead of being stuck with a rejected promise.
async function load(lane: WhisperLane, model: WhisperModelSpec, wasmOnly: boolean): Promise<void> {
  const state = lanes[lane];
  const building = build(lane, model, wasmOnly);
  state.loaded = building;
  try {
    const loaded = await building;
    // Warm the GPU (step 3.2, Findings B): the first pass through a freshly
    // built WebGPU pipeline pays for compiling its shaders, which is exactly
    // what made the very first utterance after a model loaded slow no matter
    // how short it was. Running one silent second through the pipeline here,
    // before this lane is ever told it is ready, means a real utterance is
    // never the one that pays that cost.
    post({ type: 'status', lane, detail: lane === 'wake' ? 'warming up standby model' : 'warming up voice model' });
    await warmup(loaded, lane);
    post({ type: 'ready', lane, device: loaded.device });
  } catch (err) {
    if (state.loaded === building) state.loaded = null;
    post({ type: 'error', id: null, lane, message: reason(err) });
  }
}

// Discards its result on purpose: the point is only to force whatever
// compilation the device is going to do once, on silence, rather than on the
// first thing the person actually says. A failed warmup is not fatal - the
// real transcribe() below still has its own GPU-to-CPU fallback for a
// pipeline that built but will not run - so it is logged and the lane still
// goes ready with whatever device it has.
async function warmup(loaded: Loaded, lane: WhisperLane): Promise<void> {
  try {
    await run(
      loaded.pipe,
      { type: 'transcribe', id: -1, lane, audio: new Float32Array(16000) },
      loaded.model.multilingual,
    );
  } catch (err) {
    post({ type: 'warn', message: `whisper (${lane}) warmup failed: ${reason(err)}` });
  }
}

// transformers.js prints this, verbatim, every time a multilingual model
// generates without a language hint (talk mode keeps auto-detection, so this
// is every talk-mode pass): src/models.js's `_retrieve_init_tokens` has no
// verbosity switch to turn it down (checked src/env.js - Env carries cache and
// remote-model settings, nothing about logging), so the only way to quiet it
// without also losing a real warning is to catch this exact line where it is
// printed. Step 3.5's own findings, quoted in the plan: 1,885 of 3,418 lines
// in one desktop log were this warning drowning out everything else.
const LANGUAGE_WARNING = 'No language specified - defaulting to English (en).';

// Runs `fn` with `console.warn` filtered down to everything except
// `LANGUAGE_WARNING`, then restores it - scoped tightly to the one pipeline
// call that can produce it, so a real warning from anywhere else, including a
// different call to this same pipeline, is never at risk of being caught too.
async function withoutLanguageWarning<T>(fn: () => Promise<T>): Promise<T> {
  const original = console.warn;
  console.warn = (...args: unknown[]) => {
    if (args[0] === LANGUAGE_WARNING) return;
    original(...args);
  };
  try {
    return await fn();
  } finally {
    console.warn = original;
  }
}

async function run(
  pipe: AutomaticSpeechRecognitionPipeline,
  req: Extract<WhisperRequest, { type: 'transcribe' }>,
  multilingual: boolean,
): Promise<string> {
  // Multilingual models take a language hint; the English-only ones refuse one.
  // No hint at all lets Hinglish come out as it was spoken.
  const out = multilingual
    ? await withoutLanguageWarning(() =>
        pipe(req.audio, { task: 'transcribe', ...(req.language ? { language: req.language } : {}) }),
      )
    : await pipe(req.audio);
  const first = Array.isArray(out) ? out[0] : out;
  return String(first?.text ?? '').trim();
}

async function transcribe(req: Extract<WhisperRequest, { type: 'transcribe' }>): Promise<void> {
  const state = lanes[req.lane];
  try {
    if (!state.loaded) throw new Error('the voice model is not loaded');
    let model = await state.loaded;
    const t0 = performance.now();
    let text: string;
    try {
      text = await run(model.pipe, req, model.model.multilingual);
    } catch (err) {
      if (model.device !== 'webgpu') throw err;
      // The GPU pipeline built but will not run. Rebuild on the CPU and retry
      // this utterance once, rather than losing what the person just said.
      post({ type: 'warn', message: `whisper (${req.lane}) failed on the GPU, switching to the CPU: ${reason(err)}` });
      post({ type: 'status', lane: req.lane, detail: 'GPU voice failed; switching to CPU' });
      state.gpuIsBroken = true;
      const building = build(req.lane, model.model, true);
      state.loaded = building;
      try {
        model = await building;
      } catch (err2) {
        if (state.loaded === building) state.loaded = null;
        throw err2;
      }
      post({ type: 'ready', lane: req.lane, device: model.device });
      text = await run(model.pipe, req, model.model.multilingual);
    }
    post({ type: 'result', id: req.id, text, ms: Math.round(performance.now() - t0) });
  } catch (err) {
    post({ type: 'error', id: req.id, message: reason(err) });
  }
}

port.addEventListener('message', event => {
  const msg = event.data;
  queue = queue.then(() => (msg.type === 'load' ? load(msg.lane, msg.model, msg.forceWasm) : transcribe(msg)));
});
