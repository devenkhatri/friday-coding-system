import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  endNeuralStream,
  getSpeechSpeed,
  loadTts,
  resetTts,
  setSpeechSpeed,
  speakMoreNeural,
  speakNeural,
  stopNeural,
  ttsReady,
  ttsSupported,
} from './tts';
import { speak } from './speech';
import type { TtsRequest, TtsResponse } from './tts.worker';

// Friday's own voice, without the 82 million parameters or a sound card.
//
// Two things stand in for the browser here. The worker is faked because
// kokoro-js cannot run in jsdom, which lets a test decide exactly when each
// sentence is rendered. Web Audio is faked because jsdom has none at all, and
// because the thing worth asserting - that sentence two starts where sentence
// one ends, in one context, with no gap and no overlap - is a property of the
// times this code schedules, not of anything a real card would do with them.

const SAMPLE_RATE = 24000;

class FakeSource {
  buffer: { length: number; sampleRate: number } | null = null;
  onended: (() => void) | null = null;
  startedAt: number | null = null;
  stopped = false;
  connected = false;

  connect(): void {
    this.connected = true;
  }

  start(at: number): void {
    this.startedAt = at;
  }

  stop(): void {
    this.stopped = true;
  }

  // test-only: the card reports this buffer finished playing.
  finish(): void {
    this.onended?.();
  }
}

class FakeAudioContext {
  static instances: FakeAudioContext[] = [];
  currentTime = 0;
  state: 'running' | 'suspended' | 'closed' = 'running';
  destination = {};
  sources: FakeSource[] = [];

  constructor() {
    FakeAudioContext.instances.push(this);
  }

  createBuffer(channels: number, length: number, sampleRate: number) {
    const data = new Float32Array(length);
    return { length, sampleRate, numberOfChannels: channels, getChannelData: () => data };
  }

  createBufferSource(): FakeSource {
    const s = new FakeSource();
    this.sources.push(s);
    return s;
  }

  resume(): Promise<void> {
    this.state = 'running';
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.state = 'closed';
    return Promise.resolve();
  }
}

class FakeTtsWorker {
  static instances: FakeTtsWorker[] = [];
  onmessage: ((event: { data: TtsResponse }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  readonly posted: TtsRequest[] = [];
  terminated = false;

  constructor() {
    FakeTtsWorker.instances.push(this);
  }

  postMessage(message: TtsRequest): void {
    this.posted.push(message);
    // The real worker answers "load" once the weights are in memory. Everything
    // else in here is driven by the test, one sentence at a time.
    if (message.type === 'load') queueMicrotask(() => this.reply({ type: 'ready', device: 'wasm' }));
  }

  terminate(): void {
    this.terminated = true;
  }

  reply(data: TtsResponse): void {
    this.onmessage?.({ data });
  }

  get speakId(): number {
    const req = [...this.posted].reverse().find(m => m.type === 'speak');
    if (!req || req.type !== 'speak') throw new Error('nothing was asked to be spoken');
    return req.id;
  }

  // One sentence of rendered speech, `seconds` long.
  sendAudio(seconds: number): void {
    this.reply({
      type: 'audio',
      id: this.speakId,
      samples: new Float32Array(Math.round(seconds * SAMPLE_RATE)),
      sampleRate: SAMPLE_RATE,
    });
  }
}

// A minimal speechSynthesis, only enough to see what the fallback said.
class FakeSpeechSynthesis {
  spoken: string[] = [];
  getVoices() {
    return [];
  }
  cancel(): void {}
  speak(u: { text: string; onstart?: () => void }): void {
    this.spoken.push(u.text);
    queueMicrotask(() => u.onstart?.());
  }
}

class FakeUtterance {
  lang = '';
  voice: unknown = null;
  rate = 1;
  pitch = 1;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onstart: (() => void) | null = null;
  constructor(public text: string) {}
}

let synth: FakeSpeechSynthesis;

const flush = () => new Promise(r => setTimeout(r, 0));
const worker = () => FakeTtsWorker.instances.at(-1)!;
const ctx = () => FakeAudioContext.instances.at(-1)!;

beforeEach(async () => {
  FakeTtsWorker.instances.length = 0;
  FakeAudioContext.instances.length = 0;
  globalThis.Worker = FakeTtsWorker as unknown as typeof Worker;
  (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
  synth = new FakeSpeechSynthesis();
  (window as unknown as { speechSynthesis: unknown }).speechSynthesis = synth;
  (window as unknown as { SpeechSynthesisUtterance: unknown }).SpeechSynthesisUtterance = FakeUtterance;
  localStorage.setItem('friday.tts.engine', 'neural');
  // The console is Friday's voice log; the tests do not need to read it.
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await loadTts(() => {});
});

afterEach(() => {
  resetTts();
  localStorage.clear();
  vi.restoreAllMocks();
  delete (globalThis as { Worker?: unknown }).Worker;
  delete (window as unknown as { AudioContext?: unknown }).AudioContext;
  delete (window as unknown as { speechSynthesis?: unknown }).speechSynthesis;
  delete (window as unknown as { SpeechSynthesisUtterance?: unknown }).SpeechSynthesisUtterance;
});

describe('the neural voice', () => {
  it('is available once its worker says the model is loaded', () => {
    expect(ttsSupported()).toBe(true);
    expect(ttsReady()).toBe(true);
    expect(worker().posted[0]).toEqual({ type: 'load', forceWasm: true });
  });

  it('plays a reply sentence by sentence, back to back in one context', () => {
    speakNeural('Two are in review. One is blocked. Nothing else is waiting.', {});
    worker().sendAudio(1);
    worker().sendAudio(0.5);
    worker().sendAudio(0.25);

    // One context for the whole conversation: a new one per sentence would cost
    // a hardware handshake each time and lose the schedule between them.
    expect(FakeAudioContext.instances).toHaveLength(1);
    // Each sentence starts exactly where the one before it ends, so the reply
    // is heard as speech rather than as three clips with holes between them.
    expect(ctx().sources.map(s => s.startedAt)).toEqual([0, 1, 1.5]);
    expect(ctx().sources.every(s => s.connected)).toBe(true);
  });

  it('starts a sentence that arrives late immediately rather than in the past', () => {
    speakNeural('First.', {});
    worker().sendAudio(0.5);
    // The card has already played past the end of the first sentence by the
    // time the second one is rendered: it must not be scheduled behind now.
    ctx().currentTime = 3;
    worker().sendAudio(0.5);
    expect(ctx().sources.map(s => s.startedAt)).toEqual([0, 3]);
  });

  it('reports the start at the first sentence and the end when the last one has played', () => {
    const onStart = vi.fn();
    const onEnd = vi.fn();
    speakNeural('First. Second.', { onStart, onEnd });
    expect(onStart).not.toHaveBeenCalled();

    worker().sendAudio(1);
    // The timing marks first_audio here, so it has to be the moment sound
    // starts, not the moment the request was made.
    expect(onStart).toHaveBeenCalledTimes(1);

    worker().sendAudio(1);
    worker().reply({ type: 'end', id: worker().speakId });
    // The worker is done rendering, but two seconds of audio are still queued.
    expect(onEnd).not.toHaveBeenCalled();

    ctx().sources[0].finish();
    expect(onEnd).not.toHaveBeenCalled();
    ctx().sources[1].finish();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('ends an utterance the worker had nothing to say for', () => {
    const onEnd = vi.fn();
    speakNeural('...', { onEnd });
    worker().reply({ type: 'end', id: worker().speakId });
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('stops every scheduled sentence at once and tells the worker to drop the rest', () => {
    const onEnd = vi.fn();
    const stop = speakNeural('First. Second. Third.', { onEnd });
    worker().sendAudio(1);
    worker().sendAudio(1);
    const id = worker().speakId;

    stop();

    // Barge-in has to be silence now, not at the end of the sentence in flight.
    expect(ctx().sources.map(s => s.stopped)).toEqual([true, true]);
    expect(worker().posted).toContainEqual({ type: 'cancel', id });
    // The conversation is told the mouth is free, exactly once.
    expect(onEnd).toHaveBeenCalledTimes(1);
    ctx().sources[0].finish();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('drops what it was saying when a new reply arrives', () => {
    const stopped = vi.fn();
    speakNeural('On it.', { onEnd: stopped });
    worker().sendAudio(0.4);
    const filler = worker().speakId;

    speakNeural('Created the task and opened it.', {});
    expect(worker().posted).toContainEqual({ type: 'cancel', id: filler });
    expect(ctx().sources[0].stopped).toBe(true);
    expect(stopped).toHaveBeenCalledTimes(1);

    // The new reply starts from silence, not queued behind the filler it replaced.
    worker().sendAudio(1);
    expect(ctx().sources[1].startedAt).toBe(0);
  });

  it('stopNeural silences whatever is playing', () => {
    speakNeural('A long answer.', {});
    worker().sendAudio(2);
    stopNeural();
    expect(ctx().sources[0].stopped).toBe(true);
  });

  // The point of the fallback: a reply that has been written must always be
  // heard, even when the neural voice picks that moment to fall over.
  it('falls back to the system voice when the worker cannot say a word of it', async () => {
    speak('Two are in review.');
    worker().reply({ type: 'error', id: worker().speakId, message: 'the GPU adapter was lost' });
    await flush();
    expect(synth.spoken).toEqual(['Two are in review.']);
  });

  it('does not repeat itself when the worker fails halfway through', () => {
    const onEnd = vi.fn();
    speak('First. Second.', { onEnd });
    worker().sendAudio(1);
    worker().reply({ type: 'error', id: worker().speakId, message: 'the GPU adapter was lost' });

    // The first sentence was already heard; saying the whole thing again with
    // the system voice would be worse than stopping where it stopped.
    expect(synth.spoken).toEqual([]);
    ctx().sources[0].finish();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('goes back to the system voice for good once the worker dies', async () => {
    worker().onerror?.({ message: 'the voice worker ran out of memory' });
    expect(ttsReady()).toBe(false);

    speak('Two are in review.');
    await flush();
    expect(synth.spoken).toEqual(['Two are in review.']);
  });
});

// Step 4.2: the reply arrives a sentence at a time, so the mouth has to take
// sentences after it has started and still be one utterance - the person hears
// continuous speech, and the conversation is told it is over exactly once, at
// the real end.
describe('the neural voice, spoken as the reply is written', () => {
  const speakRequests = () => worker().posted.filter(m => m.type === 'speak');

  it('adds a sentence to the utterance in progress, scheduled straight after the last one', () => {
    speakNeural('Two are in review.', { streaming: true });
    worker().sendAudio(1);
    expect(speakMoreNeural('Want me to open one?')).toBe(true);
    worker().sendAudio(0.5);

    expect(speakRequests()).toHaveLength(2);
    // The same utterance: one id, and the second sentence starts where the
    // first ends rather than on top of it.
    expect(new Set(speakRequests().map(m => m.id)).size).toBe(1);
    expect(ctx().sources.map(s => s.startedAt)).toEqual([0, 1]);
  });

  it('is not over when its text runs out, only when the caller says the reply is complete', () => {
    const onEnd = vi.fn();
    speakNeural('Two are in review.', { streaming: true, onEnd });
    worker().sendAudio(1);
    worker().reply({ type: 'end', id: worker().speakId });
    ctx().sources[0].finish();
    // Everything sent so far has been heard, but the reply is still being
    // written: ending the turn here would cut Friday off mid-thought.
    expect(onEnd).not.toHaveBeenCalled();

    speakMoreNeural('Want me to open one?');
    worker().sendAudio(0.5);
    endNeuralStream();
    expect(onEnd).not.toHaveBeenCalled();

    worker().reply({ type: 'end', id: worker().speakId });
    ctx().sources[1].finish();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('ends as soon as the reply is complete when the audio has already run out', () => {
    const onEnd = vi.fn();
    speakNeural('Two are in review.', { streaming: true, onEnd });
    worker().sendAudio(1);
    worker().reply({ type: 'end', id: worker().speakId });
    ctx().sources[0].finish();

    endNeuralStream();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('takes no more sentences once it has been stopped', () => {
    speakNeural('Two are in review.', { streaming: true });
    worker().sendAudio(1);
    stopNeural();

    expect(speakMoreNeural('Want me to open one?')).toBe(false);
    expect(speakRequests()).toHaveLength(1);
  });
});

describe('speech speed', () => {
  it('defaults to 1.15', () => {
    expect(getSpeechSpeed()).toBe(1.15);
  });

  it('returns the saved speed when set', () => {
    setSpeechSpeed(1.2);
    expect(getSpeechSpeed()).toBe(1.2);
  });

  it('clamps speed to the allowed range 0.8 to 1.5', () => {
    setSpeechSpeed(0.5);
    expect(getSpeechSpeed()).toBe(0.8);
    setSpeechSpeed(2.0);
    expect(getSpeechSpeed()).toBe(1.5);
  });

  it('sends the current speech speed with each speak message', () => {
    setSpeechSpeed(1.2);
    speakNeural('First sentence.', {});
    const speakReqs = worker().posted.filter(m => m.type === 'speak');
    expect(speakReqs).toHaveLength(1);
    if (speakReqs[0].type === 'speak') {
      expect(speakReqs[0].speed).toBe(1.2);
    }
  });

  it('uses the default speed when no custom speed is set', () => {
    speakNeural('First sentence.', {});
    const speakReqs = worker().posted.filter(m => m.type === 'speak');
    expect(speakReqs).toHaveLength(1);
    if (speakReqs[0].type === 'speak') {
      expect(speakReqs[0].speed).toBe(1.15);
    }
  });
});
