// The wake word: which phrase opens a conversation, and how forgiving the match
// for it is. It lives in its own module because three places need the same
// answer and none of them may import the others - the offline engine
// (localSpeech.ts) decides whether a standby segment woke Friday, the
// turn-taking machine (conversation.ts) strips the phrase off a request that
// repeated it, and standby's "heard ..." pill (turns.ts) decides whether a near
// miss is worth showing. localSpeech.ts already imports turns.ts, so the shared
// part cannot live in either.
//
// The phrase is a preference ("Settings > Voice assistant"), not a constant: the
// desktop shell stores it and AssistantProvider calls setWakePhrase() with it.
// Only the last word of the phrase has to be heard - "Hey Friday" wakes on
// "friday", and the words ahead of it are greetings the match already tolerates
// in any spelling Whisper invents for them.

export const DEFAULT_WAKE_PHRASE = 'Hey Friday';

// Heard through an accent and through Whisper, "friday" comes back many ways:
// its known spellings ("fridee", "fraidy", "praiday", "friyay"), or its
// Devanagari spellings. A custom wake word has no such list, so it leans on the
// one-edit rule below alone.
const FRIDAY_SPELLINGS = [
  'friday',
  'fridays',
  'fryday',
  'frida',
  'fiday',
  'fridee',
  'fraidy',
  'friyay',
  'praiday',
  'friyday',
  'fridayy',
  'फ्राइडे',
  'फ्राईडे',
  'फ्रायडे',
  'फ्राइडे',
  'फ्रीडे',
  'फ्रैडे',
];

// Words that make "friday" the weekday rather than a name. Only the English and
// Hindi weekday is ambiguous this way, so this guard applies to "friday" alone -
// a wake word of someone's own choosing is not a day of the week.
const WEEKDAY_CONTEXT = new Set([
  'on',
  'by',
  'this',
  'next',
  'till',
  'until',
  'every',
  'last',
  'for',
  'since',
  'before',
  'after',
  'to',
  'the',
  'is',
  'was',
  'से',
  'तक',
  'को',
  'पर',
  'अगले',
  'पिछले',
  'हर',
]);

// Greetings that plausibly precede the wake word, English and Hindi, that still
// count as a greeting when the wake word does not immediately follow the very
// first word (step 5.2's third-word rule in matchWake below). Whatever leads the
// configured phrase joins them, so "Okay computer" works the way "Hey Friday"
// does.
const BASE_GREETINGS = ['hey', 'ok', 'okay', 'hello', 'hi', 'yo', 'arre', 'suno'];

export function editDistance(a: string, b: string): number {
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return dp[b.length];
}

const words = (text: string): string[] =>
  String(text ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}'\s]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);

// The phrase in force, split into the word that has to be heard and the
// greetings allowed in front of it.
let phrase = DEFAULT_WAKE_PHRASE;
let target = 'friday';
let spellings = new Set(FRIDAY_SPELLINGS);
let greetings = new Set(BASE_GREETINGS);

// Spellings the transcriber has used for the wake word on this machine that got
// through the fuzzy match; remembered so they match exactly (and faster) next
// time. Kept per wake word, so changing the phrase never inherits the near
// misses of the old one.
const LEARNED_KEY = 'friday.wake.spellings';
const learnedKey = () => (target === 'friday' ? LEARNED_KEY : `${LEARNED_KEY}.${target}`);

function loadLearned(): void {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(learnedKey()) ?? '[]');
    if (Array.isArray(raw)) for (const w of raw) spellings.add(String(w));
  } catch {
    /* no storage */
  }
}

export function setWakePhrase(next: string): void {
  const parts = words(next);
  if (!parts.length || next === phrase) return;
  phrase = next;
  target = parts[parts.length - 1];
  spellings = new Set(target === 'friday' ? FRIDAY_SPELLINGS : [target]);
  greetings = new Set([...BASE_GREETINGS, ...parts.slice(0, -1)]);
  loadLearned();
}

export const wakePhrase = (): string => phrase;

// How the widget names the wake word, from a phrase rather than from the module
// state above: the overlay window draws these labels out of the preferences in its
// snapshot, and it has no provider in it to have called setWakePhrase().
//
// `phrase` is the whole thing the person set, which is what the "listen for it"
// switch shows. `word` is the only part that actually has to be heard (see
// matchWake), as the person capitalised it, so it is what "Listening for ..." and
// "Say ..." name - telling somebody to say "Hey Friday" when "Friday" alone does it
// is a small lie, and telling them to say "Friday" when the phrase is now "Jarvis"
// is a large one.
const lastWord = (text: string): string =>
  (words(text).length ? String(text).trim().split(/\s+/).pop() : '')?.replace(/[^\p{L}\p{M}\p{N}'-]+$/u, '') ?? '';

export function wakeNames(configured: string | null | undefined): { phrase: string; word: string } {
  const full = String(configured ?? '').trim() || DEFAULT_WAKE_PHRASE;
  return { phrase: full, word: lastWord(full) || lastWord(DEFAULT_WAKE_PHRASE) };
}

loadLearned();

// A word of four letters or fewer is too easy to collide with real speech at two
// edits from the wake word - that budget is what used to wake on "fridge",
// "friar", "frisky", "frizzy", "frilly" and "fray" (Findings D). One edit, and
// only for a word already as long as the wake word itself, still catches a
// genuine near-miss spelling without also catching an unrelated short word.
export const isWakeWord = (w: string): boolean => {
  if (spellings.has(w)) return true;
  const base = w.replace(/'s$|s$/, '');
  if (spellings.has(base)) return true;
  return base.length >= 5 && /^[a-z]+$/.test(base) && editDistance(base, target) <= 1;
};

function rememberWakeSpelling(w: string): void {
  if (spellings.has(w)) return;
  spellings.add(w);
  try {
    localStorage.setItem(learnedKey(), JSON.stringify([...spellings].filter(x => /^[a-z]+$/.test(x)).slice(-40)));
  } catch {
    /* no storage */
  }
}

// Called by the provider once the conversation opened by a wake hit has actually
// sent a request - see LocalListener.confirmPendingWakeSpelling, which is what
// actually knows which word that was. A fuzzy hit on ordinary room noise would
// otherwise teach itself into a permanent false positive the moment it happened
// (Findings D).
export function confirmWakeSpelling(word: string): void {
  rememberWakeSpelling(word);
}

// The wake word has to be the first word, the second word after any single word
// (Whisper turns a short "hey" into almost anything: "hear", "yeah", "hay",
// "here"), or the third word right after a real greeting - except where what
// came before it makes "friday" the weekday, in English or Hindi.
export function matchWake(text: string): { hit: boolean; rest: string; word: string } {
  const said = words(text);
  for (let i = 0; i < Math.min(3, said.length); i++) {
    if (!isWakeWord(said[i])) continue;
    // Whatever came before must not be talking about the weekday.
    if (target === 'friday' && said.slice(0, i).some(w => WEEKDAY_CONTEXT.has(w))) continue;
    // The wake word itself is always fine as the first word, and as the second
    // word whatever came before it. As the third word it only counts right after
    // a real greeting, so two unrelated words ahead of it do not wake it.
    if (i === 2 && !said.slice(0, i).some(w => greetings.has(w))) continue;
    return { hit: true, rest: said.slice(i + 1).join(' '), word: said[i] };
  }
  return { hit: false, rest: '', word: '' };
}

// Whether what standby just heard was close enough to the wake word to be worth
// showing in the "heard ..." pill - an explanation of why the ear twitched,
// deliberately looser than isWakeWord, which decides whether a word actually
// opens the conversation.
export function nearWake(text: string): boolean {
  return words(text).some(w => editDistance(w, target) <= 2);
}
