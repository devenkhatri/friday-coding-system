// One structured timing line per spoken turn: how long the gap between the
// person finishing speaking and Friday's first spoken word actually was, broken
// into the stages between it. Every later fix in the voice plan (partials that
// do not delay the final, a warm process kept alive, a streamed reply) is
// judged against this number, so it is captured once here and shared by the
// engine and the provider rather than re-measured ad hoc at each call site.

export type Mark = 'speech_end' | 'transcript' | 'sent' | 'first_delta' | 'reply' | 'first_audio' | 'spoken';

// The nominal order of a turn's marks, used to break ties when two land in the
// same millisecond. Their real order is the order they happened in, which is no
// longer fixed: now that the reply is streamed (step 4.2) Friday starts
// speaking from the first sentence, so "first_audio" comes before "reply"
// rather than after it. flush() reports the gap between each mark that was
// recorded and the one recorded before it, so a typed turn (only "sent" and
// "reply") reports just "sent_to_reply", and a spoken turn that never got the
// chance to speak (superseded, an error) drops whatever comes after the last
// mark it reached.
const ORDER: Mark[] = ['speech_end', 'transcript', 'sent', 'first_delta', 'reply', 'first_audio', 'spoken'];

export type TurnTimingResult = Record<string, number>;

export class TurnTiming {
  private marks = new Map<Mark, number>();

  mark(name: Mark): void {
    this.marks.set(name, performance.now());
  }

  // One object with every consecutive gap that was recorded, in milliseconds,
  // plus "total" (speech end to first audio, the number the plan's targets are
  // stated in) when both ends of it were reached, then resets for the next turn.
  flush(): TurnTimingResult {
    const out: TurnTimingResult = {};
    const recorded = [...this.marks].sort((a, b) => a[1] - b[1] || ORDER.indexOf(a[0]) - ORDER.indexOf(b[0]));
    for (let i = 1; i < recorded.length; i++)
      out[`${recorded[i - 1][0]}_to_${recorded[i][0]}`] = Math.round(recorded[i][1] - recorded[i - 1][1]);
    const speechEnd = this.marks.get('speech_end');
    const firstAudio = this.marks.get('first_audio');
    if (speechEnd !== undefined && firstAudio !== undefined) out.total = Math.round(firstAudio - speechEnd);
    this.marks.clear();
    return out;
  }
}

// One recorder shared by the offline engine (localSpeech.ts), the Web Speech
// path (speech.ts) and the provider, so wiring the marks in needs no new props
// passed between them - each just marks the stage it owns on the same instance.
export const turnTiming = new TurnTiming();
