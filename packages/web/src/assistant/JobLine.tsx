import { Button } from '../ui';
import { Confirmation, SkillChip, StatusPill } from './JobCard';
import { isActive, isParkedSkip, stepPhrase, type JobState } from './jobs';
import { useAssistant } from './assistantContext';

// The voice HUD's compact view of the job: the pill with Stop beside it, the
// latest step on its own line at the HUD's full width, and Allow and Deny
// underneath when it is waiting on a yes. Once the job has ended the line shows
// its summary instead. The typed hint belongs to the chat card; in voice,
// talking is the hint.
export function JobLine({ state, headline }: { state: JobState; headline?: string }) {
  const a = useAssistant();
  const { job, steps, confirmation, proposal } = state;
  const active = isActive(state);
  const resuming = state.resuming && job.status === 'waiting';
  const lastReal = [...steps].reverse().find(x => !isParkedSkip(x));
  const text = resuming
    ? 'Resuming...'
    : active
      ? lastReal
        ? stepPhrase(lastReal)
        : job.goal
      : job.summary || job.goal;
  // The headline above already says it when the summary is the headline.
  const repeated = !active && !resuming && text.trim() === (headline ?? '').trim();
  const title = active && lastReal ? lastReal.detail : text;
  return (
    <div className="mt-1.5 space-y-1.5" data-testid="job-line">
      <div className="flex items-center justify-between gap-2 min-w-0">
        <StatusPill status={resuming ? 'running' : job.status} />
        {active && (
          <Button size="sm" variant="danger" onClick={() => void a.stopJob(job.id)}>
            Stop
          </Button>
        )}
      </div>
      {!repeated && (
        <div className={`min-w-0 text-[12px] text-muted ${active ? 'truncate' : 'line-clamp-3'}`} title={title}>
          {text}
        </div>
      )}
      {confirmation && job.status === 'waiting' && (
        <Confirmation
          compact
          summary={confirmation.summary}
          id={confirmation.id}
          onAllow={id => void a.confirmJob(job.id, id)}
          onDeny={id => void a.denyJob(job.id, id)}
          onSay={text => void a.sayToJob(job.id, text)}
        />
      )}
      {proposal && (
        <SkillChip
          proposal={proposal}
          onYes={id => void a.acceptSkill(job.id, id)}
          onNo={id => void a.rejectSkill(job.id, id)}
        />
      )}
    </div>
  );
}
