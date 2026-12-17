// Thin wrappers over the browser's speech APIs, so the assistant can be tested and
// reasoned about without touching window.* directly.
//
// Recognition runs continuously for a whole conversation, not per utterance: the
// caller gets interim text as the person speaks and a final string when they stop.
// Synthesis speaks one utterance at a time and can be cut off (barge-in).
//
// There are two mouths behind one `speak()`. The neural voice in tts.ts is the
// one Friday uses wherever it is loaded and switched on; `speechSynthesis` is
// what speaks while that model is still downloading, in a browser tab that
// never asked for it, and if the worker fails before a word has been heard.

import { turnTiming } from './timing';
import { endNeuralStream, getTtsEngine, speakMoreNeural, speakNeural, stopNeural, ttsReady } from './tts';

export interface RecognitionHandle {
  stop: () => void;
}

export interface RecognitionCallbacks {
  onInterim: (text: string) => void;
  onFinal: (text: string) => void;
  onError: (err: string) => void;
  onEnd: () => void;
}

// The DOM lib ships SpeechRecognitionAlternative/Result/ResultList but not the
// recognizer itself or its events - the Web Speech API is still unstandardized,
// so only the pieces this module actually reads are declared here.
interface SpeechRecognitionEvent {
  resultIndex: number;
  results: SpeechRecognitionResultList;
}

interface SpeechRecognitionErrorEvent {
  error: string;
}

interface SpeechRecognition {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  maxAlternatives: number;
  start: () => void;
  stop: () => void;
  onresult: ((ev: SpeechRecognitionEvent) => void) | null;
  onerror: ((ev: SpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
}

interface SpeechRecognitionConstructor {
  new (): SpeechRecognition;
}

interface SpeechWindow extends Window {
  SpeechRecognition?: SpeechRecognitionConstructor;
  webkitSpeechRecognition?: SpeechRecognitionConstructor;
}

function recognitionCtor(): SpeechRecognitionConstructor | null {
  const w = window as SpeechWindow;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

export const speechSupported = (): boolean => typeof window !== 'undefined' && !!recognitionCtor();
export const synthesisSupported = (): boolean => typeof window !== 'undefined' && 'speechSynthesis' in window;

export function startRecognition(
  cb: RecognitionCallbacks,
  lang = navigator.language || 'en-US',
): RecognitionHandle | null {
  const Ctor = recognitionCtor();
  if (!Ctor) return null;
  const rec: SpeechRecognition = new Ctor();
  rec.continuous = true;
  rec.interimResults = true;
  rec.lang = lang;
  rec.maxAlternatives = 1;
  let stopped = false;

  rec.onresult = ev => {
    let interim = '';
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const r = ev.results[i];
      const text = String(r[0]?.transcript ?? '');
      if (r.isFinal) {
        // Web Speech delivers the finished utterance and its text as one event,
        // unlike the offline engine where they are two separate moments.
        turnTiming.mark('speech_end');
        turnTiming.mark('transcript');
        cb.onFinal(text.trim());
      } else interim += text;
    }
    if (interim.trim()) cb.onInterim(interim.trim());
  };
  rec.onerror = ev => {
    // "no-speech" and "aborted" are the normal rhythm of a continuous session.
    if (ev?.error === 'no-speech' || ev?.error === 'aborted') return;
    cb.onError(String(ev?.error ?? 'speech error'));
  };
  rec.onend = () => {
    // Browsers end continuous recognition on their own every so often; keep the
    // conversation open by restarting until the caller says stop.
    if (stopped) {
      cb.onEnd();
      return;
    }
    try {
      rec.start();
    } catch {
      cb.onEnd();
    }
  };
  try {
    rec.start();
  } catch (err) {
    cb.onError(err instanceof Error ? err.message : 'could not start the microphone');
    return null;
  }
  return {
    stop: () => {
      stopped = true;
      try {
        rec.stop();
      } catch {
        /* already stopped */
      }
    },
  };
}

let currentUtterance: SpeechSynthesisUtterance | null = null;

// Picks a natural-sounding voice for the language when the browser offers several.
function pickVoice(lang: string): SpeechSynthesisVoice | null {
  const voices = window.speechSynthesis.getVoices();
  if (!voices.length) return null;
  const base = lang.split('-')[0];
  const preferred = ['Google', 'Natural', 'Neural', 'Samantha', 'Aria', 'Jenny', 'Zira', 'Daniel'];
  const candidates = voices.filter(v => v.lang.toLowerCase().startsWith(base));
  return candidates.find(v => preferred.some(p => v.name.includes(p))) ?? candidates[0] ?? voices[0];
}

export interface SpeakOptions {
  onEnd?: () => void;
  onStart?: () => void;
  lang?: string;
  // The reply is being streamed and more sentences will follow (step 4.2), so
  // this utterance is not over when its text runs out: it is over when
  // endSpeech() says so. Without it speak() behaves exactly as it always has.
  streaming?: boolean;
}

// The neural voice speaks when it is switched on and its model is in memory.
// Everything else - the download still running, a browser tab on the system
// voice, a machine with no Web Audio - falls through to `speechSynthesis`.
const neuralIsSpeaking = (): boolean => getTtsEngine() === 'neural' && ttsReady();

// Which mouth is speaking the utterance in progress, so a sentence appended to
// it and the end-of-stream signal reach the same one - including when the
// neural voice failed on the first sentence and the system voice took over
// mid-reply.
let streamMouth: 'neural' | 'system' | null = null;

export function speak(text: string, opts: SpeakOptions = {}): () => void {
  if (!neuralIsSpeaking()) {
    streamMouth = 'system';
    return speakWithSystemVoice(text, opts);
  }
  streamMouth = 'neural';
  // If the worker cannot say it at all, the sentence is spoken by the system
  // voice instead, so a written reply is never left unspoken.
  let fallbackStop: (() => void) | null = null;
  let fellBack = false;
  const stopNeuralUtterance = speakNeural(text, {
    streaming: opts.streaming,
    onStart: opts.onStart,
    onEnd: () => {
      if (!fellBack) opts.onEnd?.();
    },
    onFail: () => {
      fellBack = true;
      streamMouth = 'system';
      fallbackStop = speakWithSystemVoice(text, opts);
    },
  });
  return () => (fellBack ? fallbackStop?.() : stopNeuralUtterance());
}

// One more sentence of the reply already being spoken. The neural voice renders
// it while the sentence before it plays, so the two run together; the system
// voice simply queues another utterance behind the current one, which is the
// same thing as far as the listener is concerned.
export function speakMore(text: string): void {
  if (!text.trim()) return;
  if (streamMouth === 'neural' && speakMoreNeural(text)) return;
  if (streamMouth) speakMoreSystem(text);
}

// The reply is complete: whichever mouth is speaking reports the utterance done
// once the last sentence has been heard.
export function endSpeech(): void {
  if (streamMouth === 'neural') endNeuralStream();
  else endSystemStream();
}

// A reply spoken by `speechSynthesis` a sentence at a time. The browser plays
// queued utterances back to back on its own, so the only thing to keep track of
// is how many are still outstanding and whether more are coming, because the
// caller must be told the reply is over exactly once and only at its real end.
interface SystemStream {
  opts: SpeakOptions;
  outstanding: number;
  closed: boolean;
  started: boolean;
  ended: boolean;
}
let systemStream: SystemStream | null = null;

function speakWithSystemVoice(text: string, opts: SpeakOptions): () => void {
  if (!synthesisSupported() || !text.trim()) {
    opts.onEnd?.();
    return () => {};
  }
  const stream: SystemStream = { opts, outstanding: 0, closed: !opts.streaming, started: false, ended: false };
  systemStream = stream;
  enqueueSystemUtterance(stream, text);
  // Soft stop: detach and report done without cutting the browser off mid-word. Callers that
  // need the audio to stop immediately (barge-in, closing the panel) call stopSpeaking() too.
  return () => endSystemUtterance(stream);
}

function speakMoreSystem(text: string): void {
  const stream = systemStream;
  if (!stream || stream.ended || stream.closed || !synthesisSupported()) return;
  enqueueSystemUtterance(stream, text);
}

function endSystemStream(): void {
  const stream = systemStream;
  if (!stream || stream.ended || stream.closed) return;
  stream.closed = true;
  if (stream.outstanding === 0) endSystemUtterance(stream);
}

function enqueueSystemUtterance(stream: SystemStream, text: string): void {
  const synth = window.speechSynthesis;
  const u = new SpeechSynthesisUtterance(text);
  const lang = stream.opts.lang ?? (navigator.language || 'en-US');
  u.lang = lang;
  const voice = pickVoice(lang);
  if (voice) u.voice = voice;
  u.rate = 1.2;
  u.pitch = 1;
  stream.outstanding++;
  // Browsers sometimes never report the end of an utterance (notably after a
  // cancel). A watchdog sized to the text guarantees the conversation moves on.
  const words = text.trim().split(/\s+/).length;
  const expectedMs = Math.max(1500, words * 420 + 1500);
  let settled = false;
  let watchdog = window.setTimeout(() => settle(), expectedMs + 2500);
  const settle = () => {
    if (settled) return;
    settled = true;
    window.clearTimeout(watchdog);
    if (currentUtterance === u) currentUtterance = null;
    stream.outstanding--;
    if (stream.closed && stream.outstanding === 0) endSystemUtterance(stream);
  };
  u.onstart = () => {
    window.clearTimeout(watchdog);
    watchdog = window.setTimeout(() => settle(), expectedMs + 2500);
    if (stream.started) return;
    stream.started = true;
    stream.opts.onStart?.();
  };
  u.onend = settle;
  u.onerror = settle;
  currentUtterance = u;
  // No cancel() here: Chrome/WebKit tear a cancelled utterance down asynchronously, so a
  // speak() issued right after cancel() (e.g. handing off from a filler word to the real
  // reply) can be silently dropped. Queueing behind whatever's still playing is also the
  // smoother choice - the filler finishes its word instead of getting chopped off.
  synth.speak(u);
}

function endSystemUtterance(stream: SystemStream): void {
  if (stream.ended) return;
  stream.ended = true;
  stream.closed = true;
  if (systemStream === stream) systemStream = null;
  stream.opts.onEnd?.();
}

// Both mouths, because a fallback may have handed over mid-conversation and the
// caller (barge-in, closing the panel) only knows that it wants silence.
export function stopSpeaking(): void {
  stopNeural();
  streamMouth = null;
  const stream = systemStream;
  if (stream) endSystemUtterance(stream);
  if (!synthesisSupported()) return;
  window.speechSynthesis.cancel();
  currentUtterance = null;
}

// Phrases that end a conversation on their own, before the brain even sees them.
export const isGoodbye = (text: string): boolean =>
  /^(that'?s all( friday)?|that is all( friday)?|thanks? (you )?friday|thank you friday|bye( friday)?|goodbye( friday)?|stop listening|go to sleep|friday stop)[.!]?$/i.test(
    text.trim(),
  );
