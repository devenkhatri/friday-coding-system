import { useAssistant, type AssistantState } from './assistantContext';
import { wakeNames } from './wakePhrase';
import { ThinkingLine } from './Orb';
import { BRAIN_STILL_WAKING, BRAIN_WAKING, brainWarming, standbyLine } from './assistantStatus';

// The one line under "Friday" that says what the assistant is doing right now.
// Shared by the corner panel and the full-screen page so both read the same.

const STATUS: Record<Exclude<AssistantState, 'standby'>, string> = {
  closed: 'Ready',
  idle: 'Ready',
  listening: 'Listening',
  thinking: 'Thinking',
  speaking: 'Speaking',
};

const statusLine = (state: AssistantState, wakeName: string): string =>
  state === 'standby' ? standbyLine(wakeName) : STATUS[state];

export function StatusLine() {
  const a = useAssistant();
  const wake = wakeNames(a.prefs?.wakeWordPhrase);
  const notReady = brainWarming(a.brainStatus);
  return (
    <>
      {a.engineStatus ? (
        a.engineStatus
      ) : a.state === 'thinking' ? (
        <ThinkingLine words={notReady ? BRAIN_STILL_WAKING : undefined} />
      ) : a.state === 'listening' && a.interim ? (
        'Hearing you'
      ) : notReady && (a.state === 'listening' || a.state === 'idle' || a.state === 'closed') ? (
        <ThinkingLine words={BRAIN_WAKING} />
      ) : (
        statusLine(a.state, wake.word)
      )}
      {!a.engineStatus && a.state === 'listening' && !a.interim && (
        <span className="text-faint"> · say what you want</span>
      )}
    </>
  );
}
