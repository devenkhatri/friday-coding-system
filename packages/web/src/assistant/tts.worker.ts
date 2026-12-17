// Friday's own voice, off the main thread.
//
// Kokoro-82M is a neural text-to-speech model that runs entirely on the machine
// through transformers.js. Synthesising a sentence is the same kind of work
// Whisper does - a few hundred milliseconds of solid tensor maths that pins
// whichever core it lands on - so it lives in a worker for the same reasons
// (Findings C): the page keeps drawing while Friday talks, and a fault inside
// onnxruntime cannot take the renderer down with it.
//
// The unit of work is a sentence, not an utterance. The page gets each
// sentence's samples the moment it is ready and starts playing the first one
// while the rest is still being rendered, so the wait before Friday's first
// word is the cost of one sentence rather than the whole reply.
//
// Like whisper.worker.ts, this worker owns the choice of device, because it is
// the only place that can see whether the GPU path really works: WebGPU with
// fp32 first, wasm with q8 when the pipeline will not build, and wasm for the
// rest of the worker's life when a model that built on the GPU then fails.

import { KokoroTTS } from 'kokoro-js';
import type { ProgressInfo } from '@huggingface/transformers';

export type TtsDevice = 'webgpu' | 'wasm';

export type TtsRequest =
  | { type: 'load'; forceWasm: boolean }
  | { type: 'speak'; id: number; text: string; voice: string; speed?: number }
  | { type: 'cancel'; id: number };

export type TtsResponse =
  | { type: 'status'; detail: string; progress?: number }
  | { type: 'ready'; device: TtsDevice }
  // Something the page should print. Console output from a worker reaches
  // neither the Electron log nor the end-to-end harness, so every
  // "[friday voice]" line this worker has to say is said by the page for it.
  | { type: 'warn'; message: string }
  // One sentence of speech, ready to play. `samples` is mono PCM handed over
  // rather than copied, so the page must not read it again after posting.
  | { type: 'audio'; id: number; samples: Float32Array; sampleRate: number }
  | { type: 'end'; id: number }
  // `id` is null for a failure to load, which belongs to no one utterance.
  | { type: 'error'; id: number | null; message: string };

const MODEL = 'onnx-community/Kokoro-82M-v1.0-ONNX';

// The neural voice speaks at a natural pace (1.0). The system voice (Windows)
// was set to 1.2, and when Friday's voice was switched to Kokoro the people who
// had been listening to 1.2 found 1.0 slow. 1.15 is a compromise that feels
// natural while respecting that expectation.
const SPEECH_SPEED = 1.15;

// kokoro-js types its voices as a union of the names it ships with, and that
// union is not exported under a name of its own, so it is recovered from the
// method that takes it. Callers pass a plain string (it comes from a select and
// from localStorage) and the worker widens it here in one place.
type GenerateOptions = NonNullable<Parameters<KokoroTTS['generate']>[1]>;
type KokoroVoice = NonNullable<GenerateOptions['voice']>;

// The web app is compiled with the DOM lib, so `self` is typed as a window
// here. This is the same object under the shape it really has in a worker.
const port = self as unknown as {
  postMessage(message: TtsResponse, transfer?: Transferable[]): void;
  addEventListener(type: 'message', listener: (event: MessageEvent<TtsRequest>) => void): void;
};
const post = (message: TtsResponse, transfer?: Transferable[]): void => port.postMessage(message, transfer);

const reason = (err: unknown): string => (err instanceof Error ? err.message : String(err));

interface Loaded {
  tts: KokoroTTS;
  device: TtsDevice;
}

let loaded: Promise<Loaded> | null = null;
// Set for good once a model that built on the GPU has failed to run: that
// machine's WebGPU cannot be trusted for the rest of this worker's life.
let gpuIsBroken = false;
// One utterance at a time - the model is a single instance and two overlapping
// calls would fight over it - and the load shares the queue so nothing can be
// synthesised before the weights are there.
let queue: Promise<void> = Promise.resolve();
// Utterances the page has taken back. A cancel has to be seen the moment it
// arrives, not when it reaches the front of the queue, so it is recorded here
// synchronously and the render loop checks it between sentences. One utterance
// can be several speak requests long, because the page adds sentences to a
// reply as they are streamed to it (step 4.2), so the flag stands until a later
// utterance is spoken rather than being cleared when one request finishes:
// otherwise the sentences queued behind a cancelled one would be rendered for
// nobody, and the next real reply would wait behind that wasted work.
const cancelled = new Set<number>();

// Where a sentence ends, for a reply read aloud: after . ! ? … or a line break,
// but not after an initial or a common abbreviation, which would cut "e.g." in
// half. A stretch with no end at all is broken at a comma once it is long
// enough that waiting for the whole of it would be heard as a pause.
const ABBREVIATION = /(?:^|\s)(?:[A-Za-z]|Mr|Mrs|Ms|Dr|Prof|St|vs|etc|e\.g|i\.e|no|approx)\.$/i;
const LONG_SENTENCE = 220;

function splitSentences(text: string): string[] {
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const breaks = ch === '.' || ch === '!' || ch === '?' || ch === '…' || ch === '\n';
    if (!breaks) continue;
    // Keep runs of punctuation ("...!") together with the sentence they close.
    while (i + 1 < text.length && '.!?…\n'.includes(text[i + 1])) i++;
    const after = text[i + 1];
    if (ch !== '\n' && after !== undefined && !/\s/.test(after)) continue;
    const piece = text.slice(start, i + 1);
    if (ABBREVIATION.test(piece)) continue;
    if (piece.trim()) out.push(piece.trim());
    start = i + 1;
  }
  const tail = text.slice(start).trim();
  if (tail) out.push(tail);
  return out.flatMap(splitLong);
}

function splitLong(sentence: string): string[] {
  if (sentence.length <= LONG_SENTENCE) return [sentence];
  const out: string[] = [];
  let rest = sentence;
  while (rest.length > LONG_SENTENCE) {
    const cut = rest.lastIndexOf(', ', LONG_SENTENCE);
    if (cut < 40) break;
    out.push(rest.slice(0, cut + 1).trim());
    rest = rest.slice(cut + 1).trim();
  }
  if (rest) out.push(rest);
  return out;
}

async function build(wasmOnly: boolean): Promise<Loaded> {
  const seen = new Map<string, number>();
  const progress_callback = (p: ProgressInfo): void => {
    if (p.status !== 'progress' || !p.file) return;
    seen.set(p.file, Number(p.progress) || 0);
    let sum = 0;
    for (const v of seen.values()) sum += v;
    const avg = sum / seen.size;
    post({ type: 'status', detail: `downloading voice ${Math.round(avg)}%`, progress: avg });
  };
  post({ type: 'status', detail: 'loading voice' });
  if (!wasmOnly && !gpuIsBroken && (navigator as { gpu?: unknown }).gpu) {
    try {
      const tts = await KokoroTTS.from_pretrained(MODEL, { dtype: 'fp32', device: 'webgpu', progress_callback });
      return { tts, device: 'webgpu' };
    } catch (err) {
      // WebGPU is missing or broken on this machine: q8 on the CPU is slower
      // but always works, and 82 million parameters stay well inside real time.
      post({ type: 'warn', message: `WebGPU kokoro failed, falling back to wasm: ${reason(err)}` });
      seen.clear();
    }
  }
  const tts = await KokoroTTS.from_pretrained(MODEL, { dtype: 'q8', device: 'wasm', progress_callback });
  return { tts, device: 'wasm' };
}

// Builds the model and tells the page how it went. A failure leaves nothing
// loaded, so the page can ask again (after the network came back) instead of
// being stuck with a rejected promise.
async function load(wasmOnly: boolean): Promise<void> {
  const building = build(wasmOnly);
  loaded = building;
  try {
    post({ type: 'ready', device: (await building).device });
  } catch (err) {
    if (loaded === building) loaded = null;
    post({ type: 'error', id: null, message: reason(err) });
  }
}

// Renders sentences from `from` onwards, posting each one as it is ready, and
// answers how far it got - so a device that fails halfway can be replaced and
// the rest of the utterance spoken on the new one without repeating a word.
async function render(
  model: Loaded,
  id: number,
  voice: string,
  speed: number,
  sentences: string[],
  from: number,
): Promise<number> {
  let i = from;
  for (; i < sentences.length; i++) {
    if (cancelled.has(id)) return sentences.length;
    const audio = await model.tts.generate(sentences[i], { voice: voice as KokoroVoice, speed });
    if (cancelled.has(id)) return sentences.length;
    const samples = audio.audio;
    post({ type: 'audio', id, samples, sampleRate: audio.sampling_rate }, [samples.buffer as ArrayBuffer]);
  }
  return i;
}

async function speak(req: Extract<TtsRequest, { type: 'speak' }>): Promise<void> {
  try {
    if (!loaded) throw new Error('the neural voice is not loaded');
    const sentences = splitSentences(req.text);
    const speed = req.speed ?? SPEECH_SPEED;
    let model = await loaded;
    let done = 0;
    try {
      done = await render(model, req.id, req.voice, speed, sentences, 0);
    } catch (err) {
      if (model.device !== 'webgpu' || cancelled.has(req.id)) throw err;
      // The GPU model built but will not run. Rebuild on the CPU and finish the
      // utterance there, rather than leaving the person with half a sentence.
      post({ type: 'warn', message: `kokoro failed on the GPU, switching to the CPU: ${reason(err)}` });
      post({ type: 'status', detail: 'GPU voice failed; switching to CPU' });
      gpuIsBroken = true;
      const building = build(true);
      loaded = building;
      try {
        model = await building;
      } catch (err2) {
        if (loaded === building) loaded = null;
        throw err2;
      }
      post({ type: 'ready', device: model.device });
      await render(model, req.id, req.voice, speed, sentences, done);
    }
    post({ type: 'end', id: req.id });
  } catch (err) {
    post({ type: 'error', id: req.id, message: reason(err) });
  }
}

port.addEventListener('message', event => {
  const msg = event.data;
  if (msg.type === 'cancel') {
    cancelled.add(msg.id);
    return;
  }
  // Ids only ever go up, so anything cancelled before this utterance can never
  // come round again and is forgotten here, which is also what keeps the set
  // from growing for as long as the page is open.
  if (msg.type === 'speak') for (const id of cancelled) if (id < msg.id) cancelled.delete(id);
  queue = queue.then(() => (msg.type === 'load' ? load(msg.forceWasm) : speak(msg)));
});
