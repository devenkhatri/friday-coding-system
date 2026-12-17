// The Videos page's own vocabulary; the payload types (VideoCard, VideoCreated,
// VideoCreateBody, VideoStatus) come from @friday/shared via ../../api.
import type { VideoStatus } from '../../api';

export const FORMATS = ['16:9', '9:16', '1:1'] as const;
export type VideoFormat = (typeof FORMATS)[number];

export const LENGTHS = [
  { id: '15', label: '15 s', line: 'about 15 seconds' },
  { id: '30', label: '30 s', line: 'about 30 seconds' },
  { id: '60', label: '60 s', line: 'about 60 seconds' },
  { id: 'longer', label: 'Longer', line: 'longer than a minute' },
] as const;
export type LengthId = (typeof LENGTHS)[number]['id'];

// A set chip rides along as one plain line the storyboard reads like anything else the person wrote.
export function askWithChips(text: string, format: VideoFormat | null, length: LengthId | null): string {
  const parts: string[] = [];
  if (format) parts.push(`Format: ${format}.`);
  const l = LENGTHS.find(x => x.id === length);
  if (l) parts.push(`Length: ${l.line}.`);
  return parts.length ? `${text.trim()}\n\n${parts.join(' ')}` : text.trim();
}

// What the card's status word looks like: a person is needed, work is going, or it is over.
export function statusTone(s: VideoStatus): 'warn' | 'run' | 'ok' | 'bad' {
  if (s === 'storyboard_ready' || s === 'cut_ready') return 'warn';
  if (s === 'done') return 'ok';
  if (s === 'failed') return 'bad';
  return 'run';
}
