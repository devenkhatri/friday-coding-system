import { useEffect, useState } from 'react';
import { AlertCircle, Check, Keyboard, MicOff, X } from 'lucide-react';
import type { AssistantAction } from '../api';
import { useAssistant } from './assistantContext';
import { LevelMeter, Orb, ThinkingLine } from './Orb';
import { BRAIN_STILL_WAKING, BRAIN_WAKING, brainWarming, orbState, standbyLine } from './assistantStatus';
import { JobLine } from './JobLine';
import { hudStatus } from './hudStatus';
import { useShownJob } from './useShownJob';
import { wakeNames } from './wakePhrase';

// The voice assistant proper: no log, no text box. A large orb, a caption of
// what you are saying, Friday's answer as it speaks, and chips for what it did.
// The typed panel is one tap away for anyone who wants to read or type.

export function VoiceHud() {
  const a = useAssistant();
  const wake = wakeNames(a.prefs?.wakeWordPhrase);
  const [folded, setFolded] = useState(false);
  const [allChips, setAllChips] = useState(false);
  const shown = useShownJob(a.jobs);
  // Standby is a quiet state by definition, so it folds down the same way an
  // actively-listening-but-silent conversation does.
  // A running job keeps the HUD open: its line is what the person came to read.
  const quiet = (a.state === 'listening' || a.state === 'standby') && !a.interim && !a.activeJob;
  // The line that explains standby is the whole point of it being visible at
  // all (Findings D: "How can you listen to me when the mic switch is off?"),
  // so it is never the thing that gets truncated away when the HUD folds down.
  // The brain waking up is the same kind of line, for the same reason.
  const notReady = brainWarming(a.brainStatus);
  const explainerShown = ((a.state === 'idle' || a.state === 'standby') && !a.voice) || notReady;
  useEffect(() => {
    setAllChips(false);
  }, [a.turns.length]);
  useEffect(() => {
    if (!quiet) {
      setFolded(false);
      return;
    }
    const t = window.setTimeout(() => setFolded(true), 6000);
    return () => window.clearTimeout(t);
  }, [quiet, a.turns.length]);
  const lastUser = [...a.turns].reverse().find(t => t.role === 'user');
  const lastFriday = [...a.turns].reverse().find(t => t.role === 'assistant');
  // Show Friday's line only for the current exchange, so a stale answer does not
  // hang around while you are speaking the next request. Proactive announcements
  // and other local turns (negative ids) are shown if they are the last turn in
  // the list, so they appear in the HUD while they are being spoken.
  const fridayIsCurrent =
    lastFriday && lastUser && lastFriday.id > 0 && a.turns.indexOf(lastFriday) > a.turns.indexOf(lastUser);
  const isLastTurn = lastFriday && a.turns[a.turns.length - 1] === lastFriday;
  // While a job runs the headline is the job's goal, not the last spoken reply.
  const headline = a.activeJob ? a.activeJob.job.goal : lastFriday?.text;
  const showFriday = fridayIsCurrent || isLastTurn;
  const youSaid = a.interim || (a.state === 'thinking' ? lastUser?.text : '') || '';
  const status = hudStatus({
    engineStatus: a.engineStatus,
    error: a.error,
    state: a.state,
    interim: a.interim,
    voice: Boolean(a.voice),
    desktop: Boolean(a.desktop),
    wakeWord: Boolean(a.prefs?.wakeWord),
    wakeName: wake.word,
    jobActive: Boolean(a.activeJob),
  });

  const openAction = (act: AssistantAction) => {
    if (act.task_id && act.project_id) a.navigate(`/projects/${act.project_id}/board?task=${act.task_id}`);
  };

  return (
    <div
      role="dialog"
      aria-label="Friday voice assistant"
      data-friday-assistant
      onMouseEnter={() => setFolded(false)}
      className={`voice-hud fixed z-[90] pointer-events-auto right-5 bottom-5 max-w-[calc(100vw-24px)] max-sm:right-3 max-sm:left-3 max-sm:w-auto max-sm:bottom-[calc(env(safe-area-inset-bottom)+12px)] rounded-2xl border border-bord bg-panel/85 backdrop-blur-2xl shadow-[var(--shadow)] transition-[width,padding] ${folded ? 'w-[300px] px-3 py-2' : 'w-[340px] px-3.5 py-2.5'}`}
    >
      <div className={`flex gap-2.5 ${folded ? 'items-center' : 'items-start'}`}>
        <button
          onClick={a.toggleVoice}
          title={a.voice ? 'Stop listening' : a.wakeActive ? standbyLine(wake.word) : 'Start listening'}
          aria-pressed={a.voice}
          className="shrink-0 relative rounded-full hover:scale-105 active:scale-95 transition-transform"
        >
          <Orb state={orbState(a)} size={folded ? 30 : 40} />
          {/* The mic-off badge means the ear is really off; standby has an ear
              of its own (the orb's own animation says so), so it does not get
              this on top of it (Findings D). */}
          {!a.voice && !a.wakeActive && (
            <MicOff size={folded ? 12 : 16} className="absolute inset-0 m-auto text-white/90" />
          )}
        </button>
        <div className="flex-1 min-w-0">
          {youSaid ? (
            <>
              <div
                className={`text-[12px] leading-snug mb-0.5 truncate ${a.interim ? 'text-muted italic' : 'text-faint'}`}
              >
                {youSaid}
              </div>
              {/* The caption alone reads as "did it hear me?"; the line under it says the
                  brain has it, and explains the long first wait while it is still waking. */}
              {a.state === 'thinking' && !a.interim && !a.error && (
                <div className="text-[12px] leading-snug mb-0.5 text-muted" aria-live="polite">
                  <ThinkingLine words={!a.engineStatus && notReady ? BRAIN_STILL_WAKING : undefined} />
                </div>
              )}
            </>
          ) : status ? (
            <div
              className={`text-[12px] leading-snug mb-0.5 ${folded && !explainerShown ? 'truncate' : ''} ${a.engineError || a.error ? 'text-danger' : 'text-muted'}`}
              aria-live="polite"
            >
              {a.state === 'thinking' && !a.error ? (
                <ThinkingLine words={!a.engineStatus && notReady ? BRAIN_STILL_WAKING : undefined} />
              ) : a.state === 'listening' && !a.interim && !a.engineStatus && notReady ? (
                <ThinkingLine words={BRAIN_WAKING} />
              ) : (
                status
              )}
              {a.state === 'listening' && (
                <span className="inline-flex ml-2 align-middle">
                  <LevelMeter level={a.micLevel} speech={a.speechProb} />
                </span>
              )}
            </div>
          ) : null}
          {(showFriday || a.activeJob) && (
            <div
              className={`font-display font-semibold leading-snug text-ink-strong ${folded ? 'text-[12.5px] truncate' : 'text-[13.5px] line-clamp-3'}`}
              aria-live="polite"
              title={headline}
            >
              {headline}
            </div>
          )}
          {a.queuedText && (
            <div className="text-[12px] leading-snug text-accent mt-0.5 truncate" title={a.queuedText}>
              Heard: "{a.queuedText}" - answering that next
            </div>
          )}
          {!fridayIsCurrent && !youSaid && a.turns.length === 0 && !a.activeJob && (
            <div className="text-[13px] leading-snug text-ink">Say what you want done.</div>
          )}
          {showFriday && !a.activeJob && !folded && lastFriday.actions.length > 0 && (
            <div className="flex flex-wrap gap-1.5 mt-1.5">
              {(allChips ? lastFriday.actions : lastFriday.actions.slice(0, 2)).map((act, i) => (
                <button
                  key={i}
                  onClick={() => openAction(act)}
                  disabled={!act.task_id}
                  title={act.detail}
                  className={`shrink-0 inline-flex items-center gap-1 rounded-full px-2 h-5.5 text-[11px] font-medium border ${
                    act.ok ? 'bg-ok-soft border-ok/30 text-ink' : 'bg-danger-soft border-danger/30 text-danger'
                  } ${act.task_id ? 'hover:border-accent/60 cursor-pointer' : 'cursor-default'}`}
                >
                  {act.ok ? <Check size={11} className="text-ok" /> : <AlertCircle size={11} />}
                  <span className="truncate max-w-[180px]">{act.ok ? act.label : `${act.label}: ${act.detail}`}</span>
                </button>
              ))}
              {!allChips && lastFriday.actions.length > 2 && (
                <button
                  onClick={() => setAllChips(true)}
                  className="shrink-0 inline-flex items-center rounded-full px-2 h-5.5 text-[11px] font-medium border border-bord2 text-muted hover:text-ink hover:border-accent/60"
                >
                  +{lastFriday.actions.length - 2} more
                </button>
              )}
            </div>
          )}
          {shown && <JobLine state={shown} headline={headline} />}
        </div>
        <div className={`shrink-0 flex gap-0.5 ${folded ? 'flex-row' : 'flex-col'}`}>
          <button
            onClick={a.closePanel}
            title="Close (Esc)"
            className="size-8 rounded-full inline-flex items-center justify-center text-muted hover:text-ink hover:bg-panel2 transition-colors"
          >
            <X size={16} />
          </button>
          <button
            onClick={() => a.setMode('chat')}
            title="Type instead"
            className="size-8 rounded-full inline-flex items-center justify-center text-muted hover:text-ink hover:bg-panel2 transition-colors"
          >
            <Keyboard size={15} />
          </button>
        </div>
      </div>
    </div>
  );
}
