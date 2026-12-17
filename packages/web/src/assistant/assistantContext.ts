// What any part of the app can see and do with the assistant. The provider fills
// this in; everything else reads it through useAssistant(). It lives in its own
// file so the provider is only a component and the panel does not have to import
// the provider to ask what the assistant is doing.

import { createContext, useContext } from 'react';
import type { AssistantTurn } from '../api';
import type { ConversationState } from './conversation';
import type { MicDevice } from './localSpeech';
import type { DesktopPrefs } from './desktop';
import type { TtsEngine } from './tts';
import type { BrainStatus } from './brainReadiness';
import type { JobState } from './jobs';

// The states include 'standby' (step 5.3): the resting state while the wake
// word is listening but nobody is talking to Friday, as distinct from 'idle'
// (mic off, no wake word to fall back to) and 'closed' (panel not even open).
export type AssistantState = ConversationState;

export interface AssistantContextValue {
  state: AssistantState;
  open: boolean;
  voice: boolean; // mic on (conversation mode) vs typing only
  interim: string; // what the mic hears right now
  turns: AssistantTurn[];
  error: string | null;
  queuedText: string; // what was said while Friday was still busy; goes next
  engineStatus: string; // "downloading voice model 40%" and the like
  engineError: boolean;
  // Step 6.1's other half: the server's warm CLI process, not the local voice
  // engine. 'unknown' before the first status check has come back; see
  // brainReadiness.ts for what polls this.
  brainStatus: BrainStatus;
  wakeActive: boolean; // the mic is listening for "Hey Friday" right now
  heard: string; // the last thing Whisper transcribed while waiting for the wake word
  // Standby's "heard" pill normally shows only near misses of the wake word
  // (see nearWake() in turns.ts); this shows everything instead, for anyone
  // curious why standby did or did not react.
  debugHeard: boolean;
  setDebugHeard: (on: boolean) => void;
  micLevel: number; // 0-1, live, from the offline engine
  speechProb: number; // 0-1, the VAD's opinion of the last frame
  usesLocalEngine: boolean;
  devices: MicDevice[];
  deviceId: string; // '' = system default
  setDevice: (id: string) => void;
  voiceModel: string; // see VOICE_MODELS in localSpeech
  setModel: (id: string) => void;
  // The mouth: 'neural' is Kokoro rendered in a worker and played through Web
  // Audio inside the page, 'system' the OS voice through speechSynthesis.
  ttsEngine: TtsEngine;
  setTtsEngine: (engine: TtsEngine) => void;
  ttsVoice: string; // see TTS_VOICES in tts.ts
  setTtsVoice: (id: string) => void;
  speechAvailable: boolean;
  desktop: boolean;
  prefs: DesktopPrefs | null;
  setPrefs: (patch: Partial<DesktopPrefs>) => void;
  // voice: the assistant HUD (orb, captions, no log); chat: the typed panel.
  mode: 'voice' | 'chat';
  setMode: (mode: 'voice' | 'chat') => void;
  openPanel: (opts?: { voice?: boolean }) => void;
  closePanel: () => void;
  // The /assistant page is showing this same conversation at full size. While it
  // is, the floating orb, the pill, the corner panel and the voice HUD all stand
  // down, and Escape no longer closes anything - there is nothing in a corner to
  // close. Entering opens the conversation the way the panel would (history,
  // prewarm, the status line); leaving deliberately does not close it, so a
  // navigation Friday makes mid-answer keeps its voice and its microphone.
  fullScreen: boolean;
  enterFullScreen: () => void;
  exitFullScreen: () => void;
  toggleVoice: () => void;
  send: (text: string) => Promise<void>;
  endConversation: () => void;
  // Opening a task or a page from a chip. The panel asks for it here rather than
  // through react-router directly, because in the desktop overlay the panel is in
  // a window of its own with no routes in it - the main window does the moving.
  navigate: (path: string) => void;
  // The operator's jobs this tab knows of, and the one that is running or waiting.
  jobs: Record<number, JobState>;
  activeJob: JobState | null;
  confirmJob: (jobId: number, confirmationId: number) => Promise<void>;
  denyJob: (jobId: number, confirmationId: number) => Promise<void>;
  stopJob: (jobId: number) => Promise<void>;
  sayToJob: (jobId: number, text: string) => Promise<void>;
  acceptSkill: (jobId: number, versionId: number) => Promise<void>;
  rejectSkill: (jobId: number, versionId: number) => Promise<void>;
}

export const AssistantCtx = createContext<AssistantContextValue | null>(null);

export const useAssistant = (): AssistantContextValue => {
  const v = useContext(AssistantCtx);
  if (!v) throw new Error('useAssistant outside AssistantProvider');
  return v;
};
