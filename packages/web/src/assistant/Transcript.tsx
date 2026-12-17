import { useEffect, useRef } from 'react';
import { AlertCircle, Check } from 'lucide-react';
import type { AssistantAction } from '../api';
import { useAssistant } from './assistantContext';
import { Orb, ThinkingLine } from './Orb';
import { BRAIN_STILL_WAKING, brainWarming } from './assistantStatus';
import { JobCard } from './JobCard';
import { useShownJob } from './useShownJob';

// The conversation itself: what was said, what Friday did about it as chips, the
// operator's job cards, what the microphone is hearing right now, and whatever
// went wrong. One copy, read by both the corner panel and the full-screen page,
// so there is only ever one way a turn looks.

const SUGGESTIONS = ["What's waiting on me?", 'Read me the board', 'Create a task: ', 'Open the whiteboard'];

export function Transcript({
  onPrefill,
  className = 'px-4 py-3',
}: {
  // A suggestion that is only the start of a sentence ("Create a task: ") goes
  // into the composer for the person to finish rather than being sent.
  onPrefill: (text: string) => void;
  className?: string;
}) {
  const a = useAssistant();
  const shown = useShownJob(a.jobs);
  // A job this conversation has no turn for (started by voice in another tab, by
  // the API, or before a reload) still gets its card, after the last turn.
  const orphan = shown && !a.turns.some(t => t.actions.some(x => x.job_id === shown.job.id)) ? shown : null;
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [a.turns, a.interim, a.state, shown?.job.id]);

  const openAction = (act: AssistantAction) => {
    if (act.task_id && act.project_id) a.navigate(`/projects/${act.project_id}/board?task=${act.task_id}`);
  };

  const busy = a.state === 'thinking';
  const notReady = brainWarming(a.brainStatus);
  return (
    <div ref={listRef} className={`flex-1 min-h-0 overflow-y-auto space-y-3 ${className}`}>
      {a.turns.length === 0 && !a.interim && (
        <div className="py-4">
          <div className="text-[13px] text-ink leading-relaxed mb-3">
            {a.voice ? 'I am listening. ' : ''}Ask for anything you would do by hand: create or move tasks, start or
            stop runs, answer what is waiting, open a page, or have something read out.
          </div>
          <div className="flex flex-wrap gap-1.5">
            {SUGGESTIONS.map(s => (
              <button
                key={s}
                onClick={() => (s.endsWith(': ') ? onPrefill(s) : void a.send(s))}
                className="rounded-full border border-bord2 px-3 py-1 text-[12px] text-ink hover:border-accent/60 hover:bg-accent-soft transition-colors"
              >
                {s}
              </button>
            ))}
          </div>
        </div>
      )}
      {a.turns.map(t =>
        t.role === 'user' ? (
          <div key={t.id} className="flex justify-end">
            <div className="max-w-[85%] rounded-2xl rounded-br-md bg-accent text-accent-fg px-3.5 py-2 text-[13px] leading-relaxed">
              {t.text}
            </div>
          </div>
        ) : (
          <div key={t.id} className="space-y-1.5">
            <div className="text-[13.5px] text-ink leading-relaxed">{t.text}</div>
            {t.actions.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {t.actions.map((act, i) => (
                  <button
                    key={i}
                    onClick={() => openAction(act)}
                    disabled={!act.task_id}
                    title={act.detail ?? (act.task_id ? 'Open' : undefined)}
                    className={`inline-flex items-center gap-1 rounded-full px-2.5 h-6 text-[11.5px] font-medium border transition-colors ${
                      act.ok ? 'bg-ok-soft border-ok/30 text-ink' : 'bg-danger-soft border-danger/30 text-danger'
                    } ${act.task_id ? 'hover:border-accent/60 cursor-pointer' : 'cursor-default'}`}
                  >
                    {act.ok ? <Check size={11} className="text-ok" /> : <AlertCircle size={11} />}
                    <span className="truncate max-w-[240px]">{act.ok ? act.label : `${act.label}: ${act.detail}`}</span>
                  </button>
                ))}
              </div>
            )}
            {t.actions.map(act => {
              const state = act.job_id ? a.jobs[act.job_id] : undefined;
              return state ? (
                <JobCard
                  key={`job-${act.job_id}`}
                  state={state}
                  onAllow={id => void a.confirmJob(state.job.id, id)}
                  onDeny={id => void a.denyJob(state.job.id, id)}
                  onStop={() => void a.stopJob(state.job.id)}
                  onSay={text => void a.sayToJob(state.job.id, text)}
                  onAcceptSkill={id => void a.acceptSkill(state.job.id, id)}
                  onRejectSkill={id => void a.rejectSkill(state.job.id, id)}
                />
              ) : null;
            })}
          </div>
        ),
      )}
      {orphan && (
        <JobCard
          key={`job-${orphan.job.id}`}
          state={orphan}
          onAllow={id => void a.confirmJob(orphan.job.id, id)}
          onDeny={id => void a.denyJob(orphan.job.id, id)}
          onStop={() => void a.stopJob(orphan.job.id)}
          onSay={text => void a.sayToJob(orphan.job.id, text)}
          onAcceptSkill={id => void a.acceptSkill(orphan.job.id, id)}
          onRejectSkill={id => void a.rejectSkill(orphan.job.id, id)}
        />
      )}
      {a.interim && (
        <div className="flex justify-end">
          <div className="max-w-[85%] rounded-2xl rounded-br-md border border-dashed border-accent/50 text-muted px-3.5 py-2 text-[13px] leading-relaxed italic">
            {a.interim}
          </div>
        </div>
      )}
      {busy && (
        <div className="flex items-center gap-2 text-[12.5px] text-muted">
          <Orb state="thinking" size={18} /> <ThinkingLine words={notReady ? BRAIN_STILL_WAKING : undefined} />
        </div>
      )}
      {a.error && <div className="text-[12.5px] text-danger">{a.error}</div>}
    </div>
  );
}
