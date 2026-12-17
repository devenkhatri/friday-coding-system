import { useEffect, useRef, useState } from 'react';
import type { AssistantContextValue, AssistantState } from './assistantContext';

// What the assistant's state reads as: which words a wait gets, and which
// animation the orb runs. Kept out of Orb.tsx so that file exports only
// components and keeps its fast refresh.

// The server's warm CLI process (docs/voice-fix-plan.md, step 6.1) takes 10 to
// 15 s cold, and used to just look broken; these are the two things the UI says
// about it. BRAIN_STILL_WAKING is what the thinking line says instead of
// "Thinking" when a turn is sent before the brain caught up, so the person
// hears why this first answer in particular is taking a while.
export const BRAIN_WAKING = ['Friday is waking up', 'Loading the brain', 'Almost ready'];
export const BRAIN_STILL_WAKING = ['Friday is still waking up, one moment'];
const BRAIN_READY_MS = 3000;

export function brainWarming(status: AssistantContextValue['brainStatus']): boolean {
  return status === 'cold' || status === 'warming';
}

// True for the 3 s right after the brain turns ready from having been cold or
// warming - never on a tab that opens already warm, which has nothing to
// reassure anyone about.
export function useBrainReadyFlash(status: AssistantContextValue['brainStatus']): boolean {
  const [flash, setFlash] = useState(false);
  const prev = useRef(status);
  useEffect(() => {
    const was = prev.current;
    prev.current = status;
    if (status !== 'ready' || !brainWarming(was)) return;
    setFlash(true);
    const t = window.setTimeout(() => setFlash(false), BRAIN_READY_MS);
    return () => window.clearTimeout(t);
  }, [status]);
  return flash;
}

// The orb's motion is one of the two things this whole feature is - the pill
// can be missed, a spinner over an otherwise idle-looking orb cannot. Only
// takes over from states that would otherwise look like nothing is happening.
export function orbState(a: AssistantContextValue): AssistantState {
  const base = a.state === 'closed' ? 'idle' : a.state;
  if (brainWarming(a.brainStatus) && (base === 'idle' || base === 'listening' || base === 'standby')) return 'thinking';
  return base;
}

// Standby is the one state whose line names the wake word, and the wake word is a
// preference - so it is built rather than looked up. Everything that names it reads
// it the same way, through wakeNames() on the preferences the snapshot carries, so
// the overlay window and the in-app panel never disagree.
export const standbyLine = (wakeName: string) => `Listening for ${wakeName}`;
