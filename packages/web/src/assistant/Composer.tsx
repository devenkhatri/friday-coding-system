import type { RefObject } from 'react';
import { CornerDownLeft, Send } from 'lucide-react';
import { Select } from '../ui';
import { useAssistant } from './assistantContext';
import { VOICE_MODELS } from './localSpeech';
import { TTS_VOICES, ttsSupported, type TtsEngine } from './tts';
import { LevelMeter, Waveform } from './Orb';
import { brainWarming } from './assistantStatus';
import { wakeNames } from './wakePhrase';

// The box you type into, the ear and mouth settings under it, and the hints that
// say what Enter and Escape do. Shared by the corner panel and the full-screen
// page; the text itself is owned by whichever surface is showing it, so a
// half-typed sentence survives the panel being swapped for the page.

export function Composer({
  text,
  setText,
  inputRef,
  className = 'px-3 py-2.5',
  // The page has nothing to close, so it does not claim Escape closes anything.
  closeHint = true,
}: {
  text: string;
  setText: (text: string) => void;
  inputRef: RefObject<HTMLInputElement>;
  className?: string;
  closeHint?: boolean;
}) {
  const a = useAssistant();
  const wake = wakeNames(a.prefs?.wakeWordPhrase);
  const busy = a.state === 'thinking';
  const notReady = brainWarming(a.brainStatus);

  const submit = () => {
    const t = text.trim();
    if (!t) return;
    setText('');
    void a.send(t);
  };

  return (
    <div className={`shrink-0 border-t border-bord/70 ${className}`}>
      <div className="flex items-center gap-2">
        {a.voice &&
          (a.usesLocalEngine ? (
            <LevelMeter level={a.micLevel} speech={a.speechProb} tall />
          ) : (
            <Waveform active={a.state === 'listening' || a.state === 'speaking'} />
          ))}
        <input
          ref={inputRef}
          value={text}
          onChange={e => setText(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') {
              e.preventDefault();
              submit();
            }
          }}
          placeholder={a.voice ? 'or type here' : notReady ? 'Friday is waking up...' : 'Type what you want done'}
          className="flex-1 min-w-0 h-9 bg-transparent text-[13.5px] text-ink placeholder:text-faint outline-none"
          disabled={busy}
        />
        <button
          onClick={submit}
          disabled={busy || !text.trim()}
          title="Send (Enter)"
          className="size-8 rounded-full inline-flex items-center justify-center bg-accent text-accent-fg disabled:opacity-40 hover:bg-accent-hover transition-colors"
        >
          <Send size={14} />
        </button>
      </div>
      {/* Hints on one line; the voice controls on their own row, so nothing wraps. */}
      <div className="flex items-center gap-2 mt-1.5 text-[11px] text-faint whitespace-nowrap overflow-hidden">
        {a.voice ? (
          <span>Say "that's all" to finish</span>
        ) : (
          <span className="inline-flex items-center gap-1">
            <CornerDownLeft size={10} /> Enter to send
          </span>
        )}
        {closeHint && (
          <>
            <span aria-hidden>·</span>
            <span>Esc to close</span>
          </>
        )}
        {!a.speechAvailable && (
          <>
            <span aria-hidden>·</span>
            <span>voice needs a microphone</span>
          </>
        )}
        {a.desktop && a.prefs && (
          <label
            className="ml-auto inline-flex items-center gap-1.5 cursor-pointer select-none"
            title="Listen for the wake word while Friday is in the tray"
          >
            <input
              type="checkbox"
              className="accent-(--accent)"
              checked={a.prefs.wakeWord}
              onChange={e => a.setPrefs({ wakeWord: e.target.checked })}
            />
            "{wake.phrase}"
          </label>
        )}
      </div>
      {a.desktop && a.prefs?.wakeWord && (
        <div className="flex items-center justify-end mt-1 text-[11px] text-faint">
          <label
            className="inline-flex items-center gap-1.5 cursor-pointer select-none"
            title="Standby normally only shows a near miss of the wake word; this shows everything it hears"
          >
            <input
              type="checkbox"
              className="accent-(--accent)"
              checked={a.debugHeard}
              onChange={e => a.setDebugHeard(e.target.checked)}
            />
            Show what standby hears
          </label>
        </div>
      )}
      {/* The ear and mouth rows keep the panel's width wherever they are shown,
          so the full-screen page does not stretch two dropdowns across 860px. */}
      {a.usesLocalEngine && (
        <div className="grid grid-cols-2 gap-2 mt-2 max-w-[420px]">
          <Select
            value={a.voiceModel}
            onChange={e => a.setModel(e.target.value)}
            aria-label="Voice model"
            className="h-7! text-[11.5px] w-full min-w-0"
          >
            {VOICE_MODELS.map(m => (
              <option key={m.id} value={m.id}>
                {m.label}
              </option>
            ))}
          </Select>
          <Select
            value={a.deviceId}
            onChange={e => a.setDevice(e.target.value)}
            aria-label="Microphone"
            className="h-7! text-[11.5px] w-full min-w-0"
            disabled={!a.devices.length}
          >
            <option value="">Default microphone</option>
            {a.devices.map(d => (
              <option key={d.id} value={d.id}>
                {d.label}
              </option>
            ))}
          </Select>
        </div>
      )}
      {/* The mouth, next to the ears: which voice speaks, and - for Friday's
          own - which of Kokoro's it is. */}
      {ttsSupported() && (
        <div className="grid grid-cols-2 gap-2 mt-2 max-w-[420px]">
          <Select
            value={a.ttsEngine}
            onChange={e => a.setTtsEngine(e.target.value as TtsEngine)}
            aria-label="Voice engine"
            className={`h-7! text-[11.5px] w-full min-w-0 ${a.ttsEngine === 'neural' ? '' : 'col-span-2'}`}
          >
            <option value="neural">Friday's voice (on this machine)</option>
            <option value="system">System voice</option>
          </Select>
          {a.ttsEngine === 'neural' && (
            <Select
              value={a.ttsVoice}
              onChange={e => a.setTtsVoice(e.target.value)}
              aria-label="Voice"
              className="h-7! text-[11.5px] w-full min-w-0"
            >
              {TTS_VOICES.map(v => (
                <option key={v.id} value={v.id}>
                  {v.label}
                </option>
              ))}
            </Select>
          )}
        </div>
      )}
    </div>
  );
}
