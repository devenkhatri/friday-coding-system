import { useEffect, useState } from 'react';
import type { AssistantState } from './assistantContext';

// The assistant's face and its small moving parts, shared by every surface that
// shows them: the floating orb, the voice HUD, the corner panel and the
// full-screen page. The orb's motion is one of the two things this whole feature
// is - it breathes when idle, ripples while listening, spins while thinking, and
// pulses to the voice while speaking - so you never have to read a status line.
// Which animation a given moment gets is decided in assistantStatus.ts.

// The orb: one element whose animation is the state.
export function Orb({ state, size }: { state: AssistantState; size: number }) {
  return (
    <span
      className={`orb orb-${state} relative inline-block rounded-full shrink-0`}
      style={{ width: size, height: size }}
      aria-hidden
    >
      <span className="orb-core absolute inset-0 rounded-full" />
      <span className="orb-ring absolute inset-0 rounded-full" />
      <span className="orb-ring orb-ring-2 absolute inset-0 rounded-full" />
    </span>
  );
}

// While the brain works the line changes every couple of seconds, so a longer
// wait reads as progress rather than a freeze.
const THINKING = ['Thinking', 'Reading the board', 'Working on it', 'Almost there'];

// Reused for the brain's own wait (see BRAIN_WAKING / BRAIN_STILL_WAKING in
// assistantStatus.ts): the words are what changes, the cycling-with-dots motion
// is what says "this is still going" either way.
export function ThinkingLine({ className = '', words = THINKING }: { className?: string; words?: string[] }) {
  const [i, setI] = useState(0);
  useEffect(() => {
    setI(0);
    if (words.length < 2) return;
    const t = window.setInterval(() => setI(v => (v + 1) % words.length), 1800);
    return () => window.clearInterval(t);
  }, [words]);
  return (
    <span className={`inline-flex items-center gap-1.5 ${className}`} aria-live="polite">
      <span key={i} className="thinking-word">
        {words[i]}
      </span>
      <span className="thinking-dots">
        <i />
        <i />
        <i />
      </span>
    </span>
  );
}

// A live input meter: bar length is loudness, colour turns accent when the VAD
// thinks it is hearing speech. If this never moves while you talk, the wrong
// input device is selected.
export function LevelMeter({ level, speech, tall }: { level: number; speech: number; tall?: boolean }) {
  return (
    <span
      className={`inline-flex items-center gap-1 ${tall ? 'w-16' : 'w-10'} shrink-0`}
      title={`mic level ${Math.round(level * 100)}%, speech ${Math.round(speech * 100)}%`}
      aria-hidden
    >
      <span className={`block w-full ${tall ? 'h-2' : 'h-1.5'} rounded-full bg-bord2 overflow-hidden`}>
        <span
          className={`block h-full rounded-full transition-[width] duration-75 ${speech > 0.5 ? 'bg-accent' : 'bg-ok'}`}
          style={{ width: `${Math.round(level * 100)}%` }}
        />
      </span>
    </span>
  );
}

export function Waveform({ active }: { active: boolean }) {
  return (
    <span className={`waveform inline-flex items-end gap-[3px] h-5 shrink-0 ${active ? 'is-active' : ''}`} aria-hidden>
      <i />
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}
