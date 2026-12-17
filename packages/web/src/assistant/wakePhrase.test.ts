import { describe, it, expect, beforeEach } from 'vitest';
import { DEFAULT_WAKE_PHRASE, matchWake, nearWake, setWakePhrase, wakeNames, wakePhrase } from './wakePhrase';

// The configured phrase is module-level state, shared by the engine, the
// turn-taking machine and standby's pill, so every test puts it back.
beforeEach(() => {
  setWakePhrase(DEFAULT_WAKE_PHRASE);
});

// Whisper spells the wake word many ways; all of them must open the door, and
// whatever followed it must come through as the first request.
describe('matchWake', () => {
  it('accepts the usual spellings and punctuation', () => {
    for (const t of [
      'Hey Friday',
      'hey, friday!',
      'Hey Friday.',
      'Hi Friday',
      'Okay Friday',
      'Hey Fryday',
      'Hey Fridays',
      'Friday,',
      'A Friday',
      'hey fridee',
      'Hey Fraidy',
      'hey praiday',
      'Hey friyay',
      'हे फ्राइडे',
      'अरे फ्राइडे क्या हो रहा है',
      'hey hey friday',
      'hear friday',
      'yeah friday',
      'here friday what is waiting',
      'yo yo friday',
      // Step 5.2's own true-positive list.
      'hay friday',
      'ok fridee',
      'फ्राइडे',
    ]) {
      expect(matchWake(t).hit, t).toBe(true);
    }
  });
  it('hands over what followed the wake word', () => {
    expect(matchWake("Hey Friday, what's waiting on me?").rest).toBe("what's waiting on me");
    expect(matchWake('Hey Friday').rest).toBe('');
    expect(matchWake('अरे फ्राइडे क्या हो रहा है').rest).toBe('क्या हो रहा है');
  });
  it('reports which exact spelling matched, for the caller to confirm later', () => {
    expect(matchWake('Hey Fridee').word).toBe('fridee');
    expect(matchWake('see you on Friday').word).toBe('');
  });
  it('ignores ordinary speech, including "friday" as the weekday', () => {
    for (const t of [
      'see you on Friday',
      'the friday meeting',
      'next friday then',
      'hey there',
      'thanks',
      'fried rice please',
      "it's due by friday",
      'this friday works for me',
      'since last friday',
      '',
    ])
      expect(matchWake(t).hit, t).toBe(false);
  });
  // Step 5.2, Findings D: two edits on a word of four or more letters used to
  // wake on all of these; one edit, only for a word as long as "friday"
  // itself, does not.
  it('does not wake on a word merely near "friday" in length and a couple of letters', () => {
    for (const t of [
      'fridge is empty',
      'friar tuck arrived',
      'frisky puppy today',
      'frizzy hair look',
      'frilly dress please',
      'fray at the edges',
    ])
      expect(matchWake(t).hit, t).toBe(false);
  });
  it('no longer wakes on "freddy"', () => {
    expect(matchWake('hey freddy').hit).toBe(false);
  });
  it('requires a real greeting for the wake word to count as the third word', () => {
    // Two ordinary words ahead of "friday", neither of them a greeting.
    expect(matchWake('quick question friday').hit).toBe(false);
    // The same shape, but the word right before "friday" is a greeting.
    expect(matchWake('quick hey friday').hit).toBe(true);
  });
});

// The phrase is a preference: a custom one has to work the same way, and the
// spellings and weekday guard that belong to "Friday" must not follow it.
describe('setWakePhrase', () => {
  it('wakes on the last word of the phrase, with or without the greeting', () => {
    setWakePhrase('Okay Computer');
    expect(matchWake('okay computer').hit).toBe(true);
    expect(matchWake('computer, read me the board').hit).toBe(true);
    expect(matchWake('hey computer').hit).toBe(true);
    expect(matchWake("okay computer, what's waiting on me").rest).toBe("what's waiting on me");
  });
  it('stops answering to the phrase it replaced', () => {
    setWakePhrase('Jarvis');
    expect(matchWake('hey friday').hit).toBe(false);
    expect(matchWake('jarvis').hit).toBe(true);
  });
  it('keeps the weekday guard for "friday" alone', () => {
    expect(matchWake('see you on friday').hit).toBe(false);
    setWakePhrase('Hey Monday');
    // "Monday" is not the word that guard was written for, so nothing special
    // happens to it - the phrase is simply heard.
    expect(matchWake('monday').hit).toBe(true);
  });
  it('still tolerates one misheard letter in a long enough word', () => {
    setWakePhrase('Hey Sunbeam');
    expect(matchWake('hey sunbean').hit).toBe(true);
    expect(matchWake('hey sundial').hit).toBe(false);
  });
  it('ignores an empty phrase rather than waking on everything', () => {
    setWakePhrase('   ');
    expect(wakePhrase()).toBe(DEFAULT_WAKE_PHRASE);
    expect(matchWake('hey friday').hit).toBe(true);
  });
  it('moves standby’s near-miss pill with the phrase', () => {
    expect(nearWake('the fridge is empty')).toBe(true);
    setWakePhrase('Jarvis');
    expect(nearWake('the fridge is empty')).toBe(false);
    expect(nearWake('jervis are you there')).toBe(true);
  });
});

// What the widget calls the wake word. Pure, because the overlay window draws these
// out of the preferences in its snapshot - it has no provider in it to have told
// this module anything.
describe('wakeNames', () => {
  it('keeps the phrase for the switch and the last word for "listening for ..."', () => {
    expect(wakeNames('Hey Friday')).toEqual({ phrase: 'Hey Friday', word: 'Friday' });
    expect(wakeNames('Okay Computer')).toEqual({ phrase: 'Okay Computer', word: 'Computer' });
    expect(wakeNames('Jarvis')).toEqual({ phrase: 'Jarvis', word: 'Jarvis' });
  });
  it('keeps the capitalisation the person typed', () => {
    expect(wakeNames('hey JARVIS').word).toBe('JARVIS');
  });
  it('drops punctuation from the word without dropping it from the phrase', () => {
    expect(wakeNames('Hey, Friday!')).toEqual({ phrase: 'Hey, Friday!', word: 'Friday' });
    expect(wakeNames("Hey Friday's").word).toBe("Friday's");
  });
  it('falls back to the default rather than naming nothing', () => {
    expect(wakeNames('')).toEqual({ phrase: DEFAULT_WAKE_PHRASE, word: 'Friday' });
    expect(wakeNames(null)).toEqual({ phrase: DEFAULT_WAKE_PHRASE, word: 'Friday' });
    expect(wakeNames('   ')).toEqual({ phrase: DEFAULT_WAKE_PHRASE, word: 'Friday' });
    expect(wakeNames('!!!').word).toBe('Friday');
  });
  it('agrees with the matcher about which word wakes it', () => {
    const { word } = wakeNames('Okay Computer');
    setWakePhrase('Okay Computer');
    expect(matchWake(word.toLowerCase()).hit).toBe(true);
  });
});
