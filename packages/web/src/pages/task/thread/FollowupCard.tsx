import { stripMarkers, type Followup, type TaskDetail } from '../../../api';
import { Badge } from '../../../ui';
import { Transcript } from '../Transcript';
import { EvidenceBlock } from './evidence';
import { CardLabel, FridayBubble, PersonBubble, ThreadDetails } from './parts';
import type { FollowupItem } from './types';

// A change asked for after the work was done - the path the live instance
// actually uses (30 quick changes against 0 messages to a live agent). It reads
// as what it is: the person said something, Friday says where that got to, and
// the flows it re-recorded sit under the answer.

const CHIP: Record<Followup['status'], { text: string; color: string; pulse?: boolean }> = {
  pending: { text: 'queued', color: 'var(--yellow)' },
  applying: { text: 'applying', color: 'var(--accent)', pulse: true },
  applied: { text: 'applied', color: 'var(--green)' },
  failed: { text: 'failed', color: 'var(--red)' },
};

const HELPER: Record<Followup['status'], string> = {
  pending: 'It applies as soon as the work in flight finishes.',
  applying: 'Making the change on the same branch, so the pull request just gains a commit.',
  applied: 'Done, on the same branch, so the pull request just gained a commit.',
  failed: 'That did not work.',
};

export function FollowupCard({ item, detail }: { item: FollowupItem; detail: TaskDetail }) {
  const { followup, run } = item;
  const chip = CHIP[followup.status];
  // What the revise session had to say for itself: its one step's summary, or
  // the error that stopped it.
  const firstStage = run?.stages[0];
  const reply = firstStage ? stripMarkers(firstStage.summary).trim() : '';
  const error = run?.error ?? null;

  return (
    <div className="space-y-3">
      <PersonBubble
        name={followup.user_name ?? 'Someone'}
        at={followup.created_at}
        badge={<Badge soft>quick change</Badge>}
      >
        <div className="bg-panel2 border border-bord rounded-xl px-4 py-3 text-[13.5px] leading-relaxed text-ink whitespace-pre-wrap">
          {followup.instruction}
        </div>
      </PersonBubble>

      <FridayBubble at={followup.finished_at}>
        <div className="flex items-center gap-2 flex-wrap">
          <Badge color={chip.color} soft className={chip.pulse ? 'pulse-dot' : undefined}>
            {chip.text}
          </Badge>
          <span className="text-[12.5px] text-muted">{HELPER[followup.status]}</span>
        </div>
        {(reply || error) && (
          <div
            className={`text-[13.5px] leading-relaxed mt-1.5 whitespace-pre-wrap ${error ? 'text-danger' : 'text-ink'}`}
          >
            {error ?? reply}
          </div>
        )}
        <EvidenceBlock
          detail={detail}
          sets={item.sets}
          evidence={(detail.attachments ?? []).filter(a => a.kind === 'evidence' && a.run_id === run?.id)}
        />
        {run && (
          <ThreadDetails>
            <div>
              <CardLabel>Transcript</CardLabel>
              <Transcript runId={run.id} />
            </div>
          </ThreadDetails>
        )}
      </FridayBubble>
    </div>
  );
}
