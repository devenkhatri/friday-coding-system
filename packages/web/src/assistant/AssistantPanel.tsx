import { useEffect, useRef, useState } from 'react';
import { Mic, Power, Sparkles, X } from 'lucide-react';
import { useAssistant } from './assistantContext';
import { Orb, ThinkingLine } from './Orb';
import { BRAIN_WAKING, brainWarming, orbState, standbyLine, useBrainReadyFlash } from './assistantStatus';
import { StatusLine } from './StatusLine';
import { wakeNames } from './wakePhrase';
import { Transcript } from './Transcript';
import { Composer } from './Composer';
import { VoiceHud } from './VoiceHud';

// The assistant's corner: a floating orb that is always there, and a panel that
// opens into a conversation beside it. The same conversation at full size is the
// /assistant page (pages/Assistant.tsx), which renders the same Transcript and
// Composer; while that page is open this whole corner stands down, so Friday is
// never in two places at once.

export function AssistantPanel() {
  const a = useAssistant();
  const wake = wakeNames(a.prefs?.wakeWordPhrase);
  const readyFlash = useBrainReadyFlash(a.brainStatus);
  // Precedence: an engine error or a voice-model download (both carried by
  // engineStatus) come first, then the brain waking up or having just woken,
  // and only then the last thing standby heard - a stray sentence is the
  // least urgent of the four.
  const brainPill = brainWarming(a.brainStatus) ? (
    <ThinkingLine words={BRAIN_WAKING} />
  ) : readyFlash ? (
    'Friday is ready'
  ) : null;
  const pill = a.engineStatus || brainPill || a.heard;
  // The full-screen page is this same conversation, already as big as it gets.
  if (a.fullScreen) return null;
  return (
    <>
      {/* The pill only speaks when there is something to say; plain waiting is a dot on the orb. */}
      {!a.open && pill && (
        <div
          data-friday-assistant
          className={`fixed z-[90] pointer-events-auto right-5 max-sm:right-4 bottom-[86px] max-sm:bottom-[calc(env(safe-area-inset-bottom)+82px)] rounded-full px-3 h-7 inline-flex items-center gap-1.5 text-[11.5px] border shadow-[var(--shadow-sm)] backdrop-blur-md ${
            a.engineError ? 'bg-danger-soft border-danger/40 text-danger' : 'bg-panel/90 border-bord text-muted'
          }`}
        >
          <span
            className={`inline-block size-1.5 rounded-full ${a.engineError ? 'bg-danger' : a.engineStatus ? 'bg-warn' : 'bg-ember pulse-dot'}`}
          />
          <span className="truncate max-w-[260px]">{pill}</span>
        </div>
      )}
      {!a.open && (
        <button
          onClick={() => a.openPanel({ voice: a.speechAvailable })}
          data-friday-assistant
          className="fab-orb fixed z-[90] pointer-events-auto right-5 max-sm:right-4 bottom-5 max-sm:bottom-[calc(env(safe-area-inset-bottom)+16px)] size-13 rounded-full flex items-center justify-center text-white shadow-[var(--shadow)] hover:scale-105 active:scale-95 transition-transform"
          title={
            a.wakeActive
              ? `${standbyLine(wake.word)} - click to talk now (Ctrl+K to type)`
              : 'Talk to Friday (Ctrl+K to type)'
          }
          onContextMenu={e => {
            e.preventDefault();
            a.openPanel();
          }}
          aria-label="Open Friday assistant"
        >
          <Orb state={orbState(a)} size={52} />
          <Sparkles size={18} className="absolute" />
          {a.wakeActive && !a.engineStatus && (
            <span
              className="absolute -top-0.5 -right-0.5 size-3.5 rounded-full bg-panel flex items-center justify-center"
              title={standbyLine(wake.word)}
            >
              <span className="size-2 rounded-full bg-ember pulse-dot" />
            </span>
          )}
        </button>
      )}
      {a.open && (a.mode === 'voice' ? <VoiceHud /> : <Panel />)}
    </>
  );
}

function Panel() {
  const a = useAssistant();
  const [text, setText] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!a.voice) inputRef.current?.focus();
  }, [a.voice, a.open]);

  return (
    <div
      role="dialog"
      aria-label="Friday assistant"
      data-friday-assistant
      className="assistant-panel fixed z-[90] pointer-events-auto right-5 bottom-5 w-[420px] max-h-[min(72vh,640px)] flex flex-col rounded-2xl border border-bord bg-panel/90 backdrop-blur-xl shadow-[var(--shadow)] overflow-hidden
        max-sm:right-0 max-sm:left-0 max-sm:bottom-0 max-sm:w-auto max-sm:max-h-[82vh] max-sm:rounded-b-none max-sm:pb-[env(safe-area-inset-bottom)]"
    >
      {/* Header */}
      <div className="shrink-0 flex items-center gap-3 px-4 py-3 border-b border-bord/70">
        <Orb state={orbState(a)} size={36} />
        <div className="min-w-0 flex-1">
          <div className="font-display text-[14px] font-bold text-ink-strong leading-tight">Friday</div>
          <div className="text-[11.5px] text-muted leading-tight" aria-live="polite">
            <StatusLine />
          </div>
        </div>
        {a.speechAvailable && (
          <button
            onClick={() => a.setMode('voice')}
            title="Switch to voice"
            className="size-8 rounded-full inline-flex items-center justify-center text-muted hover:text-ink hover:bg-panel2 transition-colors"
          >
            <Mic size={15} />
          </button>
        )}
        <button
          onClick={a.endConversation}
          title="End conversation"
          className="size-8 rounded-full inline-flex items-center justify-center text-muted hover:text-danger hover:bg-panel2 transition-colors"
        >
          <Power size={15} />
        </button>
        <button
          onClick={a.closePanel}
          title="Close (Esc)"
          className="size-8 rounded-full inline-flex items-center justify-center text-muted hover:text-ink hover:bg-panel2 transition-colors"
        >
          <X size={16} />
        </button>
      </div>

      <Transcript
        onPrefill={t => {
          setText(t);
          inputRef.current?.focus();
        }}
      />

      <Composer text={text} setText={setText} inputRef={inputRef} />
    </div>
  );
}
