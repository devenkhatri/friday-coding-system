import { describe, it, expect } from 'vitest';
import { collapseRepeats, isHallucination, cleanTranscript } from './transcriptFilter';

// The 2026-09-04 case from docs/voice-fix-plan.md, Findings C: a noisy segment
// ran past the detector's silence window and Whisper looped on the wake word,
// then went on to say something real. Built rather than pasted from the doc's
// abbreviated quote ("... (70 times) ...") so the repeat count is literal.
const LOOPED_TRANSCRIPT = 'Friday, '.repeat(70) + 'Hey Friday! Here Friday. I am going to improve it.';

describe('collapseRepeats', () => {
  it('collapses the 2026-09-04 loop down to the sentence that was actually said', () => {
    expect(collapseRepeats(LOOPED_TRANSCRIPT)).toBe('Friday, Hey Friday! Here Friday. I am going to improve it.');
  });

  it('collapses a short phrase repeated three or more times', () => {
    expect(collapseRepeats('the cat the cat the cat sat down')).toBe('the cat sat down');
  });

  it('leaves two repeats alone - ordinary emphasis, not a stutter', () => {
    expect(collapseRepeats('very very good')).toBe('very very good');
  });

  it('collapses three repeats but keeps what follows, comma and all', () => {
    // "no" three times in a row is the threshold for a stutter, but the
    // request after it ("the other one") is real and must survive intact.
    expect(collapseRepeats('no no no, the other one')).toBe('no, the other one');
  });

  it('does not touch the same word said again after other words in between', () => {
    expect(collapseRepeats('Hey Friday! Here Friday. I am going to improve it.')).toBe(
      'Hey Friday! Here Friday. I am going to improve it.',
    );
  });

  it('leaves ordinary text with no repetition unchanged', () => {
    expect(collapseRepeats('move it to backlog')).toBe('move it to backlog');
  });
});

describe('isHallucination', () => {
  it('catches the stock fillers Whisper invents on silence', () => {
    expect(isHallucination('Thank you.')).toBe(true);
    expect(isHallucination('thanks for watching')).toBe(true);
    expect(isHallucination('you')).toBe(true);
    expect(isHallucination('bye')).toBe(true);
    expect(isHallucination('so')).toBe(true);
    expect(isHallucination('...')).toBe(true);
  });

  it('catches a bracketed or parenthesised placeholder anywhere, not only alone', () => {
    expect(isHallucination('[NON-ENGLISH SPEECH]')).toBe(true);
    expect(isHallucination('(speaking in foreign language)')).toBe(true);
    expect(isHallucination('(laughs)')).toBe(true);
    // Today's filter only catches these when they are the whole transcript;
    // this extends it to one sitting inside real-looking words too.
    expect(isHallucination('move it to backlog (laughs) and then archive it')).toBe(true);
  });

  it('catches a long transcript with too few distinct words to be real speech', () => {
    expect(isHallucination('Friday Friday Friday Friday Friday Friday Friday Friday Friday')).toBe(true);
  });

  it('does not flag a short transcript for low variety - real short answers repeat too', () => {
    expect(isHallucination('yes yes okay okay')).toBe(false);
  });

  it('does not flag ordinary speech, including natural repetition', () => {
    expect(isHallucination('move it to backlog')).toBe(false);
    expect(isHallucination('no no no, the other one')).toBe(false);
    expect(isHallucination('very very good')).toBe(false);
  });

  it('does not flag the sentence left after the 2026-09-04 loop is collapsed', () => {
    expect(isHallucination(collapseRepeats(LOOPED_TRANSCRIPT))).toBe(false);
  });
});

describe('cleanTranscript', () => {
  it('turns the 2026-09-04 loop into the sentence that was actually said', () => {
    expect(cleanTranscript(LOOPED_TRANSCRIPT)).toBe('Friday, Hey Friday! Here Friday. I am going to improve it.');
  });

  it('discards a transcript that is only a filler or a placeholder', () => {
    expect(cleanTranscript('Thank you.')).toBe('');
    expect(cleanTranscript('[NON-ENGLISH SPEECH]')).toBe('');
    expect(cleanTranscript('(speaking in foreign language)')).toBe('');
    expect(cleanTranscript('')).toBe('');
    expect(cleanTranscript('   ')).toBe('');
  });

  it('keeps ordinary speech with natural repetition untouched in meaning', () => {
    expect(cleanTranscript('no no no, the other one')).toBe('no, the other one');
    expect(cleanTranscript('very very good')).toBe('very very good');
  });

  it('keeps a plain request as-is', () => {
    expect(cleanTranscript('move it to backlog')).toBe('move it to backlog');
  });
});
