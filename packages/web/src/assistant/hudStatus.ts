// The small status line in the voice HUD: what the assistant is doing right now.
export interface HudStatusInput {
  engineStatus?: string | null;
  error?: string | null;
  state: string;
  interim?: string;
  voice: boolean;
  desktop: boolean;
  wakeWord: boolean;
  // The word that actually wakes it, so the hint names the phrase in force rather
  // than the one this file was written with. See wakeNames() in wakePhrase.ts.
  wakeName: string;
  // A job is active: its job line says what is happening, so "Listening" would contradict it.
  jobActive: boolean;
}

export function hudStatus(i: HudStatusInput): string {
  if (i.engineStatus) return i.engineStatus;
  if (i.error) return i.error;
  switch (i.state) {
    case 'listening':
      return i.interim || i.jobActive ? '' : 'Listening';
    case 'thinking':
      return 'Thinking';
    case 'speaking':
      return 'Speaking';
  }
  if (i.voice) return '';
  return i.desktop && i.wakeWord ? `Say "${i.wakeName}" or tap the orb to continue` : 'Tap the orb to talk';
}
