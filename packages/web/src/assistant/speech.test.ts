import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { endSpeech, speak, speakMore, stopSpeaking } from './speech';
import { loadTts, resetTts } from './tts';
import type { TtsRequest, TtsResponse } from './tts.worker';

// Real browsers (Chrome and WebKit are both widely reported to do this) tear a
// cancelled utterance down asynchronously: speechSynthesis.cancel() returns
// immediately, but the engine is still unwinding for a tick afterwards. A
// speak() issued into that window is silently dropped - no onstart, no onend,
// no onerror, nothing ever plays - instead of being queued behind the teardown.
// This fake models exactly that race so the bug is deterministic in a test.
class FakeSpeechSynthesis {
  speaking = false;
  private tearingDown = false;
  spoken: FakeUtterance[] = [];
  dropped: string[] = [];
  private current: any = null;

  getVoices() {
    return [];
  }

  cancel() {
    if (!this.speaking) return;
    this.speaking = false;
    this.tearingDown = true;
    queueMicrotask(() => {
      this.tearingDown = false;
    });
  }

  speak(u: any) {
    if (this.tearingDown) {
      this.dropped.push(u.text);
      return;
    }
    this.speaking = true;
    this.current = u;
    this.spoken.push(u);
    queueMicrotask(() => u.onstart?.());
  }

  // Simulates the browser reporting that whatever is currently playing has finished.
  finishCurrent() {
    const u = this.current;
    this.speaking = false;
    this.current = null;
    u?.onend?.();
  }
}

class FakeUtterance {
  lang = '';
  voice: any = null;
  rate = 1;
  pitch = 1;
  onend: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onstart: (() => void) | null = null;
  constructor(public text: string) {}
}

let fake: FakeSpeechSynthesis;

beforeEach(() => {
  fake = new FakeSpeechSynthesis();
  (window as any).speechSynthesis = fake;
  (window as any).SpeechSynthesisUtterance = FakeUtterance;
});

afterEach(() => {
  delete (window as any).speechSynthesis;
  delete (window as any).SpeechSynthesisUtterance;
});

describe('speak', () => {
  // AssistantProvider.send() speaks a short "On it." filler while the brain is
  // still thinking, then - as soon as the real reply comes back - stops that
  // filler and speaks the reply: `ack.stop?.(); speak(r.say, ...)`. Both calls
  // land in the same synchronous tick.
  it('does not drop the reply that follows the "on it" filler', () => {
    const stopAck = speak('On it.');
    expect(fake.spoken.map(u => u.text)).toEqual(['On it.']);

    let replyEnded = false;
    stopAck();
    speak('Created the task and opened it.', {
      onEnd: () => {
        replyEnded = true;
      },
    });

    // The reply should have been queued for actual playback...
    expect(fake.spoken.map(u => u.text)).toContain('Created the task and opened it.');
    // ...but the cancel-then-speak race silently drops it instead, and since the
    // browser never fires onend/onerror for a dropped utterance, the caller's
    // onEnd never runs either - the assistant is left stuck in "speaking" state.
    expect(fake.dropped).toEqual([]);

    // Once the browser reports the reply actually finished playing, onEnd must
    // still fire normally - the fix must not have short-circuited that wiring.
    fake.finishCurrent();
    expect(replyEnded).toBe(true);
  });

  it('speaks at a natural, brisk rate rather than a sluggish one', () => {
    speak('hello there');
    expect(fake.spoken).toHaveLength(1);
    // Friday's default voice reads noticeably slower than natural speech at 1.04x.
    // Anything below 1.15x reads as sluggish; this pins the regression.
    expect(fake.spoken[0].rate).toBeGreaterThanOrEqual(1.15);
  });
});

// Step 4.1: the same speak() has a second mouth behind it. The details of how
// Kokoro's samples are scheduled live in tts.test.ts; what matters here is the
// choice - once the local model is loaded and switched on, nothing Friday says
// goes to the system voice any more.
class MinimalTtsWorker {
  static last: MinimalTtsWorker | null = null;
  onmessage: ((event: { data: TtsResponse }) => void) | null = null;
  onerror: ((event: { message: string }) => void) | null = null;
  readonly posted: TtsRequest[] = [];
  constructor() {
    MinimalTtsWorker.last = this;
  }
  postMessage(message: TtsRequest): void {
    this.posted.push(message);
    if (message.type === 'load') queueMicrotask(() => this.onmessage?.({ data: { type: 'ready', device: 'wasm' } }));
  }
  terminate(): void {}
}

class MinimalAudioContext {
  currentTime = 0;
  state = 'running';
  destination = {};
  createBuffer(_channels: number, length: number, sampleRate: number) {
    const data = new Float32Array(length);
    return { length, sampleRate, getChannelData: () => data };
  }
  createBufferSource() {
    return { buffer: null, onended: null, connect: () => {}, start: () => {}, stop: () => {} };
  }
  resume(): Promise<void> {
    return Promise.resolve();
  }
  close(): Promise<void> {
    return Promise.resolve();
  }
}

describe('speak, with the local neural voice loaded', () => {
  beforeEach(async () => {
    globalThis.Worker = MinimalTtsWorker as unknown as typeof Worker;
    (window as unknown as { AudioContext: unknown }).AudioContext = MinimalAudioContext;
    localStorage.setItem('friday.tts.engine', 'neural');
    localStorage.setItem('friday.tts.voice', 'bf_emma');
    vi.spyOn(console, 'info').mockImplementation(() => {});
    await loadTts(() => {});
  });

  afterEach(() => {
    resetTts();
    localStorage.clear();
    vi.restoreAllMocks();
    delete (globalThis as { Worker?: unknown }).Worker;
    delete (window as unknown as { AudioContext?: unknown }).AudioContext;
  });

  it('sends the reply to the neural voice instead of the system one', () => {
    speak('Two are in review.');
    expect(fake.spoken).toEqual([]);
    expect(MinimalTtsWorker.last!.posted.at(-1)).toEqual({
      type: 'speak',
      id: 1,
      text: 'Two are in review.',
      voice: 'bf_emma',
      speed: 1.15,
    });
  });

  it('still uses the system voice when the setting says so', () => {
    localStorage.setItem('friday.tts.engine', 'system');
    speak('Two are in review.');
    expect(fake.spoken.map(u => u.text)).toEqual(['Two are in review.']);
  });

  // Step 4.2: a streamed reply is spoken a sentence at a time, so whichever
  // mouth started it has to take the rest of it too.
  it('adds later sentences of a streamed reply to the neural utterance already in progress', () => {
    speak('Two are in review.', { streaming: true });
    speakMore('Want me to open one?');

    expect(fake.spoken).toEqual([]);
    const spoken = MinimalTtsWorker.last!.posted.filter(m => m.type === 'speak');
    expect(spoken.map(m => (m.type === 'speak' ? m.text : ''))).toEqual(['Two are in review.', 'Want me to open one?']);
  });
});

// The same streamed reply on the system voice: `speechSynthesis` plays queued
// utterances back to back on its own, so a sentence appended to the reply is
// simply another one queued behind it - and the caller is told the reply is
// over once, when the last of them has been read out. That queue is what this
// fake models, which the one above deliberately does not.
class QueuedSpeechSynthesis {
  spoken: string[] = [];
  private queue: FakeUtterance[] = [];
  getVoices(): FakeUtterance[] {
    return [];
  }
  cancel(): void {
    this.queue = [];
  }
  speak(u: FakeUtterance): void {
    this.spoken.push(u.text);
    this.queue.push(u);
    if (this.queue.length === 1) queueMicrotask(() => u.onstart?.());
  }
  // The browser reports the utterance at the head of the queue as finished and
  // starts the next one.
  finishHead(): void {
    this.queue.shift()?.onend?.();
    this.queue[0]?.onstart?.();
  }
}

describe('a streamed reply on the system voice', () => {
  let queued: QueuedSpeechSynthesis;

  beforeEach(() => {
    queued = new QueuedSpeechSynthesis();
    (window as any).speechSynthesis = queued;
  });

  afterEach(() => {
    stopSpeaking();
  });

  it('queues each sentence and reports the end only when the last one finishes', () => {
    const onEnd = vi.fn();
    speak('Two are in review.', { streaming: true, onEnd });
    speakMore('Want me to open one?');
    expect(queued.spoken).toEqual(['Two are in review.', 'Want me to open one?']);

    queued.finishHead();
    endSpeech();
    // The reply is complete, but its last sentence has not been read out yet.
    expect(onEnd).not.toHaveBeenCalled();

    queued.finishHead();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it('reports the start once, at the first sentence, not once per sentence', async () => {
    const onStart = vi.fn();
    speak('Two are in review.', { streaming: true, onStart });
    speakMore('Want me to open one?');
    await new Promise(r => setTimeout(r, 0));
    expect(onStart).toHaveBeenCalledTimes(1);
  });
});
