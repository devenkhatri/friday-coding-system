import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { TurnTiming } from './timing';

describe('TurnTiming', () => {
  let now = 0;

  beforeEach(() => {
    now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports the gap between every consecutive mark that was recorded, and the speech-end-to-first-audio total', () => {
    const t = new TurnTiming();
    now = 1000;
    t.mark('speech_end');
    now = 1300;
    t.mark('transcript');
    now = 1350;
    t.mark('sent');
    now = 3200;
    t.mark('reply');
    now = 3250;
    t.mark('first_audio');
    now = 5000;
    t.mark('spoken');

    expect(t.flush()).toEqual({
      speech_end_to_transcript: 300,
      transcript_to_sent: 50,
      sent_to_reply: 1850,
      reply_to_first_audio: 50,
      first_audio_to_spoken: 1750,
      total: 2250,
    });
  });

  it('skips marks that were never recorded, as a typed turn that never speaks does', () => {
    const t = new TurnTiming();
    now = 0;
    t.mark('sent');
    now = 400;
    t.mark('reply');

    expect(t.flush()).toEqual({ sent_to_reply: 400 });
  });

  it('has no total when speech_end or first_audio is missing', () => {
    const t = new TurnTiming();
    now = 0;
    t.mark('sent');
    now = 400;
    t.mark('reply');
    now = 450;
    t.mark('first_audio');

    const out = t.flush();
    expect(out.total).toBeUndefined();
    expect(out.reply_to_first_audio).toBe(50);
  });

  it('resets after flush, so a mark from one turn cannot leak into the next', () => {
    const t = new TurnTiming();
    now = 0;
    t.mark('speech_end');
    now = 100;
    t.mark('first_audio');
    expect(t.flush().total).toBe(100);

    now = 500;
    t.mark('sent');
    now = 900;
    t.mark('reply');
    expect(t.flush()).toEqual({ sent_to_reply: 400 });
  });

  // Step 4.2: the reply is streamed, so Friday starts speaking from its first
  // sentence and the first audio comes before the finished reply rather than
  // after it. The line has to read as what happened, in the order it happened.
  it('reports a streamed turn in the order it really ran, first delta included', () => {
    const t = new TurnTiming();
    now = 0;
    t.mark('speech_end');
    now = 300;
    t.mark('transcript');
    now = 320;
    t.mark('sent');
    now = 900;
    t.mark('first_delta');
    now = 1200;
    t.mark('first_audio');
    now = 1600;
    t.mark('reply');
    now = 3000;
    t.mark('spoken');

    expect(t.flush()).toEqual({
      speech_end_to_transcript: 300,
      transcript_to_sent: 20,
      sent_to_first_delta: 580,
      first_delta_to_first_audio: 300,
      first_audio_to_reply: 400,
      reply_to_spoken: 1400,
      total: 1200,
    });
  });
});
