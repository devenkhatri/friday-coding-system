// Whisper on a long or noisy segment loops: it can turn a quiet room into
// "Friday, Friday, Friday, ..." repeated dozens of times, or hand back a
// bracketed placeholder like "[NON-ENGLISH SPEECH]" sitting in the middle of
// an otherwise ordinary sentence. Neither is something the person said, and
// neither should reach the brain.
//
// This module is pure - strings in, strings out, no browser and no engine -
// so the two problems can be tested on their own: collapsing a stutter of
// repeated words down to one, and recognising when what is left over is not
// speech at all.

// A repeated word or short phrase this long or shorter counts as a stutter
// worth collapsing. Longer than this and two coincidental repeats of a
// sentence look too much like something a person would actually say twice.
const MAX_PHRASE_WORDS = 4;
// Two repeats in a row is ordinary emphasis ("very very good"); three or more
// in a row is the pattern Whisper produces when it gets stuck.
const MIN_REPEATS = 3;
// Below this many words, a low-variety transcript is still plausibly a real
// short answer ("yes yes okay okay"); above it, low variety is the hallmark
// of a stuck transcriber.
const HALLUCINATION_MIN_WORDS = 8;
// Fraction of words that must be distinct for a long transcript to be
// trusted as real speech rather than a loop.
const HALLUCINATION_MIN_DISTINCT_SHARE = 0.3;

// Whisper on silence or noise likes to invent these, word for word.
const JUNK_PHRASES = /^\s*(thank you\.?|thanks for watching\.?|you\.?|bye\.?|so\.?|\.+)\s*$/i;
// A transcription note rather than speech - "[NON-ENGLISH SPEECH]",
// "(speaking in foreign language)", "(laughs)" - wherever it sits in the
// text, because these show up stitched onto real words too, not only alone.
const PLACEHOLDER = /\[[^\]]*\]|\([^)]*\)/;

// A word as it is compared: lower case, no punctuation. Comparing this way is
// what lets "Friday," and "Friday!" and "friday" count as the same repeat.
function normalizeWord(token: string): string {
  return token.toLowerCase().replace(/[^\p{L}\p{N}']/gu, '');
}

// Collapses a word or short phrase repeated three or more times in a row -
// comma or space separated, as Whisper produces it - into a single instance.
// Ordinary repetition for emphasis ("no no no", said twice, or "very very")
// stops short of the threshold and is left alone; only a run of three or more
// is treated as a stutter.
//
// The kept copy is the *last* one in the run, not the first: that is the
// token still carrying whatever punctuation led into the words that follow
// ("Friday, Friday, Friday, Hey Friday!" keeps the comma-bearing "Friday,"
// so the sentence after it is still attached correctly).
export function collapseRepeats(text: string): string {
  const tokens = text.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return text;
  const norm = tokens.map(normalizeWord);
  const out: string[] = [];
  let i = 0;
  while (i < tokens.length) {
    let collapsed = false;
    for (let len = 1; len <= MAX_PHRASE_WORDS && i + len * MIN_REPEATS <= tokens.length; len++) {
      const phrase = norm.slice(i, i + len).join(' ');
      if (!phrase.trim()) continue;
      let repeats = 1;
      while (
        i + (repeats + 1) * len <= tokens.length &&
        norm.slice(i + repeats * len, i + (repeats + 1) * len).join(' ') === phrase
      ) {
        repeats++;
      }
      if (repeats >= MIN_REPEATS) {
        const lastStart = i + (repeats - 1) * len;
        out.push(...tokens.slice(lastStart, lastStart + len));
        i += repeats * len;
        collapsed = true;
        break;
      }
    }
    if (!collapsed) {
      out.push(tokens[i]);
      i++;
    }
  }
  return out.join(' ');
}

// True when the text is not worth sending to the brain: one of Whisper's
// stock fillers, a transcription placeholder anywhere in it, or - for a
// longer transcript - so few distinct words that it reads like a stuck loop
// rather than something said once.
export function isHallucination(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (JUNK_PHRASES.test(trimmed)) return true;
  if (PLACEHOLDER.test(trimmed)) return true;

  const words = trimmed.split(/\s+/).map(normalizeWord).filter(Boolean);
  if (words.length > HALLUCINATION_MIN_WORDS) {
    const distinct = new Set(words).size;
    if (distinct / words.length < HALLUCINATION_MIN_DISTINCT_SHARE) return true;
  }
  return false;
}

// The one call site is meant to use: collapse stutters, then decide whether
// what remains is speech at all. Junk comes back as '' so callers can treat
// an empty string as "nothing was said" the same way they already do.
export function cleanTranscript(text: string): string {
  const collapsed = collapseRepeats(text).replace(/\s+/g, ' ').trim();
  if (!collapsed || isHallucination(collapsed)) return '';
  return collapsed;
}
