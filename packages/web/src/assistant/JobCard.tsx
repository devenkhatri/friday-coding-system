import { useEffect, useRef, useState } from 'react';
import { Check, Minus, X } from 'lucide-react';
import { Button, Spinner } from '../ui';
import { isActive, isParkedSkip, stepPhrase, type JobState, type JobStep } from './jobs';

// The operator's work, as the person sees it: what it was asked, what it has
// done so far, and - when it is parked on a step that needs a yes - the buttons
// that give one. Allow, Deny, a typed hint and Stop all leave through the
// handlers, so the card is the same wherever it is shown.

const PILLS: Record<string, { label: string; tone: string }> = {
  running: { label: 'Working', tone: 'bg-accent-soft text-accent border-accent/30' },
  waiting: { label: 'Needs your OK', tone: 'bg-warn-soft text-warn border-warn/30' },
  done: { label: 'Done', tone: 'bg-ok-soft text-ok border-ok/30' },
  failed: { label: 'Failed', tone: 'bg-danger-soft text-danger border-danger/30' },
  needs_person: { label: 'Needs you', tone: 'bg-warn-soft text-warn border-warn/30' },
  stopped: { label: 'Stopped', tone: 'bg-panel2 text-muted border-bord2' },
};

export function StatusPill({ status }: { status: string }) {
  const p = PILLS[status] ?? PILLS.stopped;
  return (
    <span
      className={`shrink-0 inline-flex items-center rounded-full border px-2 h-5 text-[11px] font-medium ${p.tone}`}
    >
      {p.label}
    </span>
  );
}

export interface JobHandlers {
  onAllow: (confirmationId: number) => void;
  onDeny: (confirmationId: number) => void;
  onStop: () => void;
  onSay: (text: string) => void;
  onAcceptSkill?: (versionId: number) => void;
  onRejectSkill?: (versionId: number) => void;
}

function StepMark({ step, running }: { step: JobStep; running: boolean }) {
  if (step.ok === true) return <Check size={12} className="text-ok" aria-label="done" />;
  if (isParkedSkip(step)) return <Minus size={12} className="text-faint" aria-label="skipped" />;
  if (step.ok === false || step.decision === 'refused')
    return <X size={12} className="text-danger" aria-label="failed" />;
  if (step.decision === 'confirm') return <Minus size={12} className="text-warn" aria-label="waiting for you" />;
  return running ? (
    <Spinner className="w-3! h-3!" />
  ) : (
    <Minus size={12} className="text-faint" aria-label="no result" />
  );
}

export function Confirmation({
  summary,
  id,
  onAllow,
  onDeny,
  onSay,
  compact = false,
}: { summary: string; id: number; compact?: boolean } & Pick<JobHandlers, 'onAllow' | 'onDeny' | 'onSay'>) {
  const [hint, setHint] = useState('');
  const send = () => {
    const text = hint.trim();
    if (!text) return;
    onSay(text);
    setHint('');
  };
  return (
    <div className="rounded-lg border border-warn/40 bg-warn-soft px-2.5 py-2 space-y-2">
      <div className="text-[12.5px] text-ink">Friday wants to: {summary}</div>
      <div className="flex gap-1.5">
        <Button size="sm" variant="primary" onClick={() => onAllow(id)}>
          Allow
        </Button>
        <Button size="sm" onClick={() => onDeny(id)}>
          Deny
        </Button>
      </div>
      {!compact && (
        <div className="flex gap-1.5">
          <input
            value={hint}
            onChange={e => setHint(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && send()}
            placeholder="Or tell it what to do instead"
            aria-label="Or tell it what to do instead"
            className="flex-1 min-w-0 h-7 rounded-lg border border-bord2 bg-bg px-2 text-[12.5px] text-ink placeholder:text-faint focus:outline-none focus:border-accent"
          />
          <Button size="sm" disabled={!hint.trim()} onClick={send}>
            Send
          </Button>
        </div>
      )}
    </div>
  );
}

// The learner wrote a procedure down after this job: keep it or not.
export function SkillChip({
  proposal,
  onYes,
  onNo,
}: {
  proposal: NonNullable<JobState['proposal']>;
  onYes: (versionId: number) => void;
  onNo: (versionId: number) => void;
}) {
  return (
    <div
      className="rounded-lg border border-accent/30 bg-accent-soft px-2.5 py-2 space-y-2"
      data-testid="skill-proposal"
    >
      <div className="text-[12.5px] text-ink">{`Friday can remember how to do this: "${proposal.name}"`}</div>
      <div className="flex gap-1.5">
        <Button size="sm" variant="primary" onClick={() => onYes(proposal.versionId)}>
          Yes
        </Button>
        <Button size="sm" onClick={() => onNo(proposal.versionId)}>
          No
        </Button>
      </div>
    </div>
  );
}

export function JobCard({ state, ...h }: { state: JobState } & JobHandlers) {
  const { job, steps, confirmation, retry, proposal } = state;
  const active = isActive(state);
  const listRef = useRef<HTMLUListElement>(null);
  // A new step while the job runs: keep the latest in view.
  useEffect(() => {
    const el = listRef.current;
    if (el && job.status === 'running') el.scrollTop = el.scrollHeight;
  }, [steps.length, job.status]);
  return (
    <div className="rounded-xl border border-bord bg-panel2 p-2.5 space-y-2" data-testid="job-card">
      <div className="flex items-start gap-2">
        <div className="flex-1 min-w-0 text-[13px] font-medium text-ink-strong">{job.goal}</div>
        <StatusPill status={state.resuming && job.status === 'waiting' ? 'running' : job.status} />
      </div>
      {retry >= 2 && <div className="text-[11.5px] text-muted">Second attempt</div>}
      {steps.length > 0 && (
        <ul ref={listRef} className="space-y-1 max-h-[40vh] overflow-y-auto" data-testid="job-steps">
          {steps.map((s, i) => (
            <li
              key={i}
              className={`flex items-center gap-2 text-[12px] min-w-0 ${isParkedSkip(s) ? 'text-faint' : 'text-muted'}`}
            >
              <span className="shrink-0 w-3 inline-flex justify-center">
                <StepMark step={s} running={job.status === 'running'} />
              </span>
              <span className="truncate" title={s.detail}>
                {isParkedSkip(s) ? 'Skipped while waiting' : stepPhrase(s)}
              </span>
            </li>
          ))}
        </ul>
      )}
      {confirmation && job.status === 'waiting' && (
        <Confirmation summary={confirmation.summary} id={confirmation.id} {...h} />
      )}
      {state.resuming && job.status === 'waiting' && <div className="text-[12px] text-muted">Resuming...</div>}
      {!active && job.summary && <p className="text-[12.5px] text-ink leading-relaxed">{job.summary}</p>}
      {proposal && h.onAcceptSkill && h.onRejectSkill && (
        <SkillChip proposal={proposal} onYes={h.onAcceptSkill} onNo={h.onRejectSkill} />
      )}
      {active && (
        <Button size="sm" variant="danger" onClick={h.onStop}>
          Stop
        </Button>
      )}
    </div>
  );
}
