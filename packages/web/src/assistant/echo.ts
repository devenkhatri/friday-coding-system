// Friday hearing itself.
//
// The microphone stays open while Friday speaks, so you can interrupt it, and
// on most setups Friday's voice comes straight back in. The offline engine then
// waits for silence, transcribes, and delivers those words seconds later - long
// after the sentence they came from finished playing. So a guard that only
// knows what is being said right now catches almost nothing, and the words
// Friday just said arrive as if the person had said them.
//
// This module keeps a short record of everything Friday said recently and
// answers one question about a transcript: is this the person, Friday, or the
// person with the tail of Friday's sentence stuck to the front of it. It is
// pure - words, sets and timestamps - so the whole thing can be tested against
// the transcripts the live app actually produced.

export interface SaidUtterance {
  text: string;
  startedAt: number;
  // Null while it is still playing.
  endedAt: number | null;
}

export type EchoJudgement =
  | { kind: 'echo' } // Friday's own voice: drop it
  | { kind: 'clean'; text: string } // the person, whole
  | { kind: 'mixed'; text: string }; // the person, with Friday's words trimmed off the front

// How long after Friday stopped can its words still come back. The engine waits
// 1.1 s of silence before closing a segment and then takes up to a couple of
// seconds to transcribe it, so four seconds covers the late arrivals without
// silencing someone who genuinely repeats what Friday just said.
export const ECHO_WINDOW_MS = 4_000;
// Friday can still be heard in the room: while it is playing, and briefly after,
// because the microphone is still carrying the tail of it.
export const AUDIBLE_MS = 1_000;
// Nothing older than this is worth comparing against.
const FORGET_MS = 30_000;
// The shortest run of Friday's words at the front of a transcript that is worth
// trimming; two words in common is a coincidence, three is the echo.
const MIXED_PREFIX_WORDS = 3;
// Below this, what is left after the trim is not a request, only a fragment of
// the echo, so the whole transcript is Friday's.
const MIN_KEPT_WORDS = 2;

interface Word {
  text: string;
  // Where this word ends in the string it came from, so a prefix can be cut off.
  end: number;
}

// Words as they can be compared: lower case, no punctuation, and without the
// one-letter fragments ("I", the "s" that "it's" leaves behind), which say
// nothing about who was talking.
function tokens(text: string): Word[] {
  const out: Word[] = [];
  for (const m of String(text ?? '').matchAll(/[\p{L}\p{N}]+/gu)) {
    const w = m[0].toLowerCase();
    if (w.length < 2) continue;
    out.push({ text: w, end: (m.index ?? 0) + m[0].length });
  }
  return out;
}

// The comparable words of a phrase, for callers that only need to count them.
export function spokenWords(text: string): string[] {
  return tokens(text).map(w => w.text);
}

// How many of the transcript's first words are a contiguous run of the
// utterance's words, wherever in it that run starts.
function leadingRun(heard: Word[], said: string[]): number {
  let best = 0;
  for (let i = 0; i < said.length; i++) {
    let n = 0;
    while (n < heard.length && i + n < said.length && heard[n].text === said[i + n]) n++;
    if (n > best) best = n;
  }
  return best;
}

// The transcript is the utterance again, heard imperfectly: every word in
// order, with at most one the transcriber added or misheard.
function isRepeatOf(heard: Word[], said: string[]): boolean {
  let from = 0;
  let missed = 0;
  let matched = 0;
  for (const w of heard) {
    const at = said.indexOf(w.text, from);
    if (at === -1) {
      if (++missed > 1) return false;
      continue;
    }
    from = at + 1;
    matched++;
  }
  return matched >= 2;
}

function sharedShare(heard: Word[], said: Set<string>): number {
  return heard.filter(w => said.has(w.text)).length / heard.length;
}

export class EchoGuard {
  private said: SaidUtterance[] = [];

  // Friday has started saying this out loud.
  started(text: string, at: number): void {
    this.forget(at);
    this.said.push({ text, startedAt: at, endedAt: null });
  }

  // It has finished, or was cut off; either way the room goes quiet now.
  ended(at: number): void {
    for (const u of this.said) if (u.endedAt === null) u.endedAt = at;
    this.forget(at);
  }

  // Friday is audible right now: something is playing, or stopped so recently
  // that what the microphone is picking up is still the tail of it.
  audible(now: number): boolean {
    return this.said.some(u => u.endedAt === null || now - u.endedAt < AUDIBLE_MS);
  }

  judge(transcript: string, now: number): EchoJudgement {
    this.forget(now);
    const heard = tokens(transcript);
    const recent = this.said.filter(u => u.endedAt === null || now - u.endedAt <= ECHO_WINDOW_MS);
    if (!heard.length || !recent.length) return { kind: 'clean', text: transcript };

    // Friday's sentence and then the person, caught in one segment: the person's
    // half is a real request and has to survive. This is judged before the word
    // counts below, because a short request tacked onto a long echo still shares
    // most of its words with what Friday said.
    for (const u of recent) {
      const said = spokenWords(u.text);
      const run = leadingRun(heard, said);
      if (run < MIXED_PREFIX_WORDS) continue;
      const rest = transcript.slice(heard[run - 1].end).replace(/^[^\p{L}\p{N}]+/u, '');
      if (tokens(rest).length >= MIN_KEPT_WORDS) return { kind: 'mixed', text: rest };
      return { kind: 'echo' };
    }

    for (const u of recent) {
      const said = spokenWords(u.text);
      if (sharedShare(heard, new Set(said)) >= 0.5) return { kind: 'echo' };
      if (isRepeatOf(heard, said)) return { kind: 'echo' };
    }
    return { kind: 'clean', text: transcript };
  }

  private forget(now: number): void {
    this.said = this.said.filter(u => u.endedAt === null || now - u.endedAt < FORGET_MS);
  }
}
