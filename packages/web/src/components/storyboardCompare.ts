import type { EvidenceComparison } from '../api';

// The words Compare uses when a cut carries an audio fingerprint. A set from
// before fingerprints has none, and then Compare says exactly what it always
// did (a count of steps whose stills changed), so every function here answers
// null or the old wording for it.

type Row = EvidenceComparison['steps'][number];

// Whether either side of the comparison knew anything about audio.
export const hasAudio = (c: EvidenceComparison): boolean =>
  c.audio_changed != null || c.steps.some(r => r.audio_changed != null);

const plural = (n: number, noun: string) => `${n} ${noun}${n === 1 ? '' : 's'}`;

function scope(count: number, total: number): string {
  if (total > 1 && count === total) return `in all ${total} scenes`;
  return `in ${count} of ${plural(total, 'scene')}`;
}

// "Audio changed in all 4 scenes; pictures unchanged" for a music-only follow-up.
export function audioSummary(c: EvidenceComparison): string {
  const paired = c.steps.filter(r => r.before && r.after);
  const audio = paired.filter(r => r.audio_changed === true).length;
  const pictures = paired.filter(r => r.changed === true).length;
  const total = paired.length;
  const a = audio === 0 ? 'Audio unchanged' : `Audio changed ${scope(audio, total)}`;
  const p = pictures === 0 ? 'pictures unchanged' : `pictures changed ${scope(pictures, total)}`;
  return `${a}; ${p}`;
}

// The whole mixed track, on its own line; null when either cut has no fingerprint.
export function trackLine(c: EvidenceComparison): string | null {
  if (c.audio_changed == null) return null;
  return c.audio_changed ? 'Whole-cut audio: changed' : 'Whole-cut audio: unchanged';
}

export function pictureLabel(row: Row, withAudio: boolean): string {
  const pct = row.diff != null ? ` · ${Math.round(row.diff * 100)}%` : '';
  if (!withAudio) return `changed${pct}`;
  return `picture changed${pct}`;
}
