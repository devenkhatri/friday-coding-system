import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { looksComplete, classify, nearWake, ackTick, standbyTone, isStopPhrase } from './turns';

describe('looksComplete', () => {
  it('treats a short command with an object, or a punctuated phrase, as finished', () => {
    for (const t of [
      'open the whiteboard',
      'Move it to ready.',
      'What is waiting on me?',
      'approve task 12',
      'read me the board',
    ])
      expect(looksComplete(t), t).toBe(true);
  });
  it('keeps waiting when the sentence is clearly mid-thought', () => {
    for (const t of [
      'open the',
      'create a task for the login and',
      'move it to',
      'so um',
      'I want to create a task that does the thing where the user can',
    ])
      expect(looksComplete(t), t).toBe(false);
  });
});

describe('classify', () => {
  it('drops fillers, unless Friday just asked something', () => {
    expect(classify('hmm', false)).toBe('filler');
    expect(classify('okay.', false)).toBe('filler');
    expect(classify('yeah', false)).toBe('filler');
    expect(classify('yes', true)).toBe('answer');
    expect(classify('okay', true)).toBe('answer');
  });
  it('recognises wait and never mind in English and Hinglish', () => {
    expect(classify('wait a second', false)).toBe('wait');
    expect(classify('hold on', true)).toBe('wait');
    expect(classify('ruko', false)).toBe('wait');
    expect(classify('never mind', false)).toBe('nevermind');
    expect(classify('cancel that', false)).toBe('nevermind');
    expect(classify('rehne do', false)).toBe('nevermind');
  });
  it('everything else is a request', () => {
    expect(classify('open the whiteboard', false)).toBe('request');
    expect(classify('no, the other one', false)).toBe('request');
  });
});

// Step 5.3: the standby "heard ..." pill only shows near misses of the wake
// word - this is deliberately looser than matchWake's own spelling check in
// localSpeech.ts (which decides whether a word actually opens the
// conversation), since here the point is only explaining why the ear twitched.
describe('nearWake', () => {
  it('flags a word within two edits of "friday"', () => {
    expect(nearWake('friday')).toBe(true);
    expect(nearWake('the fridge is empty')).toBe(true);
    expect(nearWake('ok fridee are you there')).toBe(true);
    expect(nearWake('fryday standup at ten')).toBe(true);
  });
  it('does not flag unrelated speech', () => {
    expect(nearWake('please check the login task')).toBe(false);
    expect(nearWake('what is on the whiteboard')).toBe(false);
    expect(nearWake('')).toBe(false);
  });
});

describe('standbyTone', () => {
  class FakeNode {
    frequency = { value: 0 };
    type = '';
    gain = { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() };
    connect() {
      return this;
    }
    start() {}
    stop() {}
  }
  class FakeAudioContext {
    currentTime = 0;
    createOscillator() {
      return new FakeNode();
    }
    createGain() {
      return new FakeNode();
    }
    close() {
      return Promise.resolve();
    }
  }

  beforeEach(() => {
    (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
  });
  afterEach(() => {
    delete (window as unknown as { AudioContext?: unknown }).AudioContext;
    vi.restoreAllMocks();
  });

  it('plays two descending tones without throwing', () => {
    expect(() => standbyTone()).not.toThrow();
  });

  it('does nothing when there is no audio output', () => {
    delete (window as unknown as { AudioContext?: unknown }).AudioContext;
    expect(() => standbyTone()).not.toThrow();
  });
});

describe('ackTick', () => {
  class FakeNode {
    frequency = { value: 0 };
    type = '';
    gain = { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() };
    connect() {
      return this;
    }
    start() {}
    stop() {}
  }
  class FakeAudioContext {
    currentTime = 0;
    createOscillator() {
      return new FakeNode();
    }
    createGain() {
      return new FakeNode();
    }
    close() {
      return Promise.resolve();
    }
  }

  beforeEach(() => {
    (window as unknown as { AudioContext: unknown }).AudioContext = FakeAudioContext;
  });
  afterEach(() => {
    delete (window as unknown as { AudioContext?: unknown }).AudioContext;
    vi.restoreAllMocks();
  });

  it('plays a short acknowledgment blip without throwing', () => {
    expect(() => ackTick()).not.toThrow();
  });

  it('does nothing when there is no audio output', () => {
    delete (window as unknown as { AudioContext?: unknown }).AudioContext;
    expect(() => ackTick()).not.toThrow();
  });
});

describe('isStopPhrase', () => {
  it('matches the exact stop utterances, ignoring case and punctuation', () => {
    for (const t of ['Stop.', 'friday, stop', 'halt', 'Hey Friday, stop!', 'cancel that', ' STOP NOW '])
      expect(isStopPhrase(t), t).toBe(true);
  });

  it('does not match a sentence that merely contains stop, or nothing', () => {
    for (const t of ['stop the run on task 12', "don't stop", '', 'stopwatch']) expect(isStopPhrase(t), t).toBe(false);
  });
});
