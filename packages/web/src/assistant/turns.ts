// Small judgements about what a person just said, made before anything is sent
// to the brain, so the conversation keeps a human rhythm:
//   - looksComplete: does this partial transcript read like a finished request?
//     If so the mic can stop waiting sooner; if not, the pause stays long enough
//     to survive a mid-sentence breath.
//   - classify: is this a request at all, or a filler, a "wait", or a "never mind"?

// Words a sentence does not end on when the speaker is done.
const TRAILING = new Set([
  'and',
  'or',
  'but',
  'then',
  'so',
  'to',
  'the',
  'a',
  'an',
  'for',
  'with',
  'of',
  'in',
  'on',
  'at',
  'from',
  'by',
  'that',
  'which',
  'if',
  'because',
  'like',
  'um',
  'uh',
  'er',
  'aur',
  'ki',
  'ko',
  'aur',
  'phir',
]);
// Verbs a short command starts with; a few words after one of these is usually complete.
const COMMAND_VERBS =
  /^(open|go|show|read|create|make|add|move|start|stop|approve|reopen|delete|remove|assign|set|mark|close|cancel|answer|tell|list|find|search|check|run|pause|resume|scroll|click|press|type|switch|take|give|what|who|how|when|where|is|are|do|does|can|could|would|kholo|dikhao|banao|chalu|band|karo|batao)\b/i;

export function looksComplete(text: string): boolean {
  const t = String(text ?? '').trim();
  if (!t) return false;
  // Whisper adds terminal punctuation when the phrase sounded finished.
  if (/[.!?]$/.test(t) && !/\b(and|or|but|to|the|a|of|for|with|then|so)[.!?]$/i.test(t)) return true;
  const words = t
    .toLowerCase()
    .replace(/[^\p{L}\p{N}'\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length) return false;
  const last = words[words.length - 1];
  if (TRAILING.has(last)) return false;
  // A short imperative is complete once it has an object: "open the whiteboard".
  return COMMAND_VERBS.test(t) && words.length >= 2 && words.length <= 9;
}

export type UtteranceKind = 'request' | 'filler' | 'wait' | 'nevermind' | 'answer';

const FILLER =
  /^(h+m+|m+h*m+|u+h+|u+m+|o+k+a*y*|okay|ok|right|yeah|yep|yes|sure|alright|fine|got it|i see|cool|nice|great|good|thanks|thank you|haan|ha|theek hai|thik hai|achha|accha|sahi)[.!]?$/i;
const WAIT =
  /^(wait|wait a (sec|second|minute|moment)|hold on|hang on|one (sec|second|moment|minute)|give me a (sec|second|minute|moment)|just a (sec|second|moment|minute)|let me think|ruko|ek minute|ek second|thehro)[.!,]?$/i;
const NEVERMIND =
  /^(never ?mind|forget (it|that)|cancel that|scratch that|ignore that|no wait|nothing|leave it|chhodo|rehne do|kuch nahi)[.!]?$/i;

// `fridayAsked` is true when Friday's last line was a question: then a bare
// "yes", "okay" or "no" is an answer, not a filler.
export function classify(text: string, fridayAsked: boolean): UtteranceKind {
  const t = String(text ?? '').trim();
  if (!t) return 'filler';
  if (NEVERMIND.test(t)) return 'nevermind';
  if (WAIT.test(t)) return 'wait';
  if (FILLER.test(t)) return fridayAsked ? 'answer' : 'filler';
  return 'request';
}

// A barely-there tick when Friday starts listening again after speaking, so the
// turn hand-back is felt without a word.
export function tick(): void {
  try {
    const ctx = new AudioContext();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'sine';
    o.frequency.value = 880;
    g.gain.setValueAtTime(0.0001, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.06, ctx.currentTime + 0.01);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.09);
    o.connect(g).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 0.1);
    setTimeout(() => {
      ctx.close().catch(() => {});
    }, 400);
  } catch {
    /* no audio output is fine */
  }
}

// A single short, quiet sine blip when Friday hears a voice request, so the
// person knows the request left the microphone and Friday is thinking, not still
// waiting to hear.
export function ackTick(): void {
  try {
    const ctx = new AudioContext();
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = 'sine';
    o.frequency.value = 520;
    g.gain.setValueAtTime(0.0001, ctx.currentTime);
    g.gain.exponentialRampToValueAtTime(0.05, ctx.currentTime + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.06);
    o.connect(g).connect(ctx.destination);
    o.start();
    o.stop(ctx.currentTime + 0.06);
    setTimeout(() => {
      ctx.close().catch(() => {});
    }, 300);
  } catch {
    /* no audio output is fine */
  }
}

// A soft two-note descending tone when the conversation drops to standby - the
// wake word is still listening, but the person has gone quiet long enough that
// the conversation itself has stepped back. Same shape as chime() in
// localSpeech.ts (two tones, low gain), but lower, descending and quieter, so
// the two are never mistaken for each other: chime says "I heard you and I am
// opening", this says "nobody home, but I am still listening for my name".
export function standbyTone(): void {
  try {
    const ctx = new AudioContext();
    const play = (freq: number, at: number) => {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = freq;
      g.gain.setValueAtTime(0.0001, ctx.currentTime + at);
      g.gain.exponentialRampToValueAtTime(0.09, ctx.currentTime + at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + 0.22);
      o.connect(g).connect(ctx.destination);
      o.start(ctx.currentTime + at);
      o.stop(ctx.currentTime + at + 0.25);
    };
    play(660, 0);
    play(440, 0.16);
    setTimeout(() => {
      ctx.close().catch(() => {});
    }, 800);
  } catch {
    /* no audio output is fine */
  }
}

// The "heard ..." pill in standby (AssistantPanel.tsx) is only worth showing
// for a near miss: a word close enough to the wake word that it explains why the
// ear twitched, such as "fridge" or a mangled "fridee". Re-exported from
// wakePhrase.ts, where the wake word and every judgement about its spelling now
// live, so that a custom wake word moves the pill with it; callers still reach it
// through this module, which is where the rest of standby's judgements are.
export { nearWake } from './wakePhrase';

// A spoken stop for a running computer job (docs/cognitive-architecture-plan.md,
// "The stop"). Deliberately exact: a sentence that merely contains "stop" - "stop
// the run on task 12", "don't stop" - is a normal turn, never the emergency brake.
const STOP_PHRASES = new Set([
  'stop',
  'friday stop',
  'stop friday',
  'stop it',
  'stop that',
  'halt',
  'cancel that',
  'stop now',
  'hey friday stop',
  'friday stop it',
]);

export function isStopPhrase(text: string): boolean {
  const normalized = String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return STOP_PHRASES.has(normalized);
}
