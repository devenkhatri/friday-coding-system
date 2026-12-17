import { useEffect, useRef, useState } from 'react';
import { Mic, MicOff, Power } from 'lucide-react';
import { useAssistant } from '../assistant/assistantContext';
import { Orb } from '../assistant/Orb';
import { orbState } from '../assistant/assistantStatus';
import { StatusLine } from '../assistant/StatusLine';
import { Transcript } from '../assistant/Transcript';
import { Composer } from '../assistant/Composer';

// Friday with the whole window to itself. This is not a second assistant: it is
// the one conversation the corner orb holds, rendered from the same
// AssistantProvider through the same Transcript and Composer, so a sentence
// started in the corner is finished here and the other way round.
//
// Entering stands the corner down (see enterFullScreen in AssistantProvider) and
// leaving hands it back without closing anything - the page is a surface, not an
// owner, and Friday navigating away mid-answer must not cut its own voice off.
//
// Typed, with an ear: the microphone button opens the mic and the caption lands
// in the transcript as it is heard. The orb-and-captions HUD stays the corner's
// job, because at this size there is room to just read the conversation.

export default function Assistant() {
  const a = useAssistant();
  const { enterFullScreen, exitFullScreen } = a;
  const [text, setText] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    enterFullScreen();
    return exitFullScreen;
  }, [enterFullScreen, exitFullScreen]);

  // The box is where a page like this one starts, unless the ear is already open.
  useEffect(() => {
    if (!a.voice) inputRef.current?.focus();
  }, [a.voice]);

  // Ctrl+K is "talk to Friday" everywhere else in the app; here the panel it
  // would open is already the whole window, so it puts the cursor in the box.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') inputRef.current?.focus();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  // data-friday-assistant marks this as Friday's own surface, so none of it is
  // reported as part of the screen it can act on (clickables.ts) - the corner
  // panel and the HUD are marked the same way.
  return (
    <div data-friday-assistant className="flex-1 min-h-0 flex flex-col overflow-hidden">
      <div className="flex-1 min-h-0 w-full max-w-[860px] mx-auto flex flex-col px-6 max-sm:px-3">
        <div className="shrink-0 flex items-center gap-3.5 py-5">
          <Orb state={orbState(a)} size={40} />
          <div className="min-w-0 flex-1">
            <h1 className="font-display text-[19px] font-bold text-ink-strong tracking-tight leading-tight">Friday</h1>
            <div className="text-[12.5px] text-muted leading-tight" aria-live="polite">
              <StatusLine />
            </div>
          </div>
          {a.speechAvailable && (
            <button
              onClick={a.toggleVoice}
              aria-pressed={a.voice}
              title={a.voice ? 'Stop listening' : 'Start listening'}
              className={`shrink-0 inline-flex items-center gap-1.5 rounded-full h-8 px-3 text-[12.5px] font-medium border transition-colors ${
                a.voice
                  ? 'bg-accent-soft border-accent/40 text-accent'
                  : 'border-bord2 text-muted hover:text-ink hover:border-accent/60'
              }`}
            >
              {a.voice ? <Mic size={14} /> : <MicOff size={14} />}
              {a.voice ? 'Listening' : 'Talk'}
            </button>
          )}
          <button
            onClick={a.endConversation}
            title="End conversation"
            className="shrink-0 size-8 rounded-full inline-flex items-center justify-center text-muted hover:text-danger hover:bg-panel2 transition-colors"
          >
            <Power size={15} />
          </button>
        </div>

        <div className="flex-1 min-h-0 flex flex-col rounded-2xl border border-bord bg-panel overflow-hidden mb-5">
          <Transcript
            className="px-5 py-4 max-sm:px-3.5"
            onPrefill={t => {
              setText(t);
              inputRef.current?.focus();
            }}
          />
          <Composer
            text={text}
            setText={setText}
            inputRef={inputRef}
            className="px-4 py-3 max-sm:px-3"
            closeHint={false}
          />
        </div>
      </div>
    </div>
  );
}
