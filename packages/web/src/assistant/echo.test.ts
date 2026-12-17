import { describe, it, expect } from 'vitest';
import { EchoGuard, ECHO_WINDOW_MS, AUDIBLE_MS } from './echo';

// The word rules on their own, at whatever times the test likes. The sentences
// are the ones the live app produced (docs/voice-fix-plan.md, Finding A), not
// invented ones, because the whole point of the guard is what a real
// transcriber makes of Friday's own voice.

// Friday says something at t=0 and stops at t=1000, so every test can talk in
// milliseconds since it stopped.
function afterSpeaking(text: string) {
  const guard = new EchoGuard();
  guard.started(text, 0);
  guard.ended(1000);
  return guard;
}

describe('the echo guard', () => {
  it('has nothing to say when Friday has not spoken', () => {
    const guard = new EchoGuard();
    expect(guard.judge('move it to backlog', 5000)).toEqual({ kind: 'clean', text: 'move it to backlog' });
    expect(guard.audible(5000)).toBe(false);
  });

  it('knows its own sentence coming back, punctuated differently', () => {
    const guard = afterSpeaking('You are on the task board, nothing is running.');
    expect(guard.judge('You are on the task board. Nothing is running.', 3000).kind).toBe('echo');
  });

  it('knows a sentence it is still in the middle of saying', () => {
    const guard = new EchoGuard();
    guard.started('Two are in review.', 0);
    expect(guard.judge('two are in review', 400).kind).toBe('echo');
    expect(guard.audible(400)).toBe(true);
  });

  it('knows the sentence back with a word missing or a word added', () => {
    const guard = afterSpeaking('Draft 36 finished writing, it is ready in Plan.');
    expect(guard.judge('36 finished writing.', 2000).kind).toBe('echo');
    expect(guard.judge('36 finished writing now', 2000).kind).toBe('echo');
  });

  it('forgets what it said once the window has passed', () => {
    const guard = afterSpeaking('Two are in review.');
    expect(guard.judge('Two are in review.', 1000 + ECHO_WINDOW_MS).kind).toBe('echo');
    expect(guard.judge('Two are in review.', 1000 + ECHO_WINDOW_MS + 1)).toEqual({
      kind: 'clean',
      text: 'Two are in review.',
    });
  });

  it('stops counting as audible a second after it stopped', () => {
    const guard = afterSpeaking('Two are in review.');
    expect(guard.audible(1000 + AUDIBLE_MS - 1)).toBe(true);
    expect(guard.audible(1000 + AUDIBLE_MS)).toBe(false);
  });

  it('keeps the person out of an utterance that starts with its own words', () => {
    const guard = afterSpeaking("I'll let you know once it's done.");
    expect(guard.judge("I'll let you know once it's done. move it to backlog", 2000)).toEqual({
      kind: 'mixed',
      text: 'move it to backlog',
    });
  });

  it('treats a fragment of its own sentence as an echo, not as a request', () => {
    const guard = new EchoGuard();
    guard.started("I can't see the underlying error.", 0);
    // A partial the detector shows while the sentence is still playing.
    expect(guard.judge("I can't see the", 900).kind).toBe('echo');
  });

  it('leaves a request that only shares a word or two alone', () => {
    const guard = afterSpeaking('Two are in review.');
    expect(guard.judge('move the review task to ready', 2000)).toEqual({
      kind: 'clean',
      text: 'move the review task to ready',
    });
  });

  it('compares against every sentence it said recently, not only the last one', () => {
    const guard = new EchoGuard();
    guard.started('Will do.', 0);
    guard.ended(600);
    guard.started('Sounds good.', 700);
    guard.ended(1300);
    expect(guard.judge('Will do.', 2000).kind).toBe('echo');
    expect(guard.judge('Sounds good.', 2000).kind).toBe('echo');
  });
});
