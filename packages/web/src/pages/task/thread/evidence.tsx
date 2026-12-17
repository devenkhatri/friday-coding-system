import { useQueryClient } from '@tanstack/react-query';
import { api, type Attachment, type EvidenceSet, type TaskDetail } from '../../../api';
import { toastError, useToast } from '../../../ui';
import { EvidencePanel } from '../../../components/Attachments';
import { Storyboard } from '../../../components/Storyboard';
import { CardLabel } from './parts';

// What a step produced to show its work, inline under the step that produced it
// rather than on a tab of its own: each recorded flow as a storyboard, and
// whatever else it captured (a screenshot, a test run) as plain evidence.
//
// The baseline and Compare wiring carries over unchanged: pinning a
// recording POSTs it as its flow's baseline and the task refetches with every
// later recording's drift brought up to date. `earlier` and the storyboard's
// labels are read off the whole task, not just this card's sets, so the
// comparison a reviewer means (the recording before this one, of the same flow)
// is offered even when the two were captured by different steps.
export function EvidenceBlock({
  detail,
  sets,
  evidence,
  byStep = false,
}: {
  detail: TaskDetail;
  sets: EvidenceSet[];
  evidence: Attachment[];
  // Names the step each loose file came from. A step's own card already says
  // which step it is, so only the review card - which gathers a whole run's
  // evidence in one place - asks for this.
  byStep?: boolean;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const allSets = detail.evidence_sets ?? [];
  const inSets = new Set(allSets.map(s => s.id));
  const loose = evidence.filter(a => a.set_id == null || !inSets.has(a.set_id));
  const runNumber = (runId: number | null) => detail.runs.find(r => r.id === runId)?.run_number;

  const pinBaseline = async (set: EvidenceSet, on: boolean) => {
    try {
      await api.post(`/api/tasks/${detail.task.id}/evidence/${set.id}/baseline`, { on });
      void qc.invalidateQueries({ queryKey: ['task', detail.task.id] });
      toast(
        on
          ? `"${set.flow}" is the baseline; later recordings are measured against it`
          : `"${set.flow}" is no longer the baseline`,
      );
    } catch (err) {
      toastError(err);
    }
  };

  // A video's cuts come from one stage and one round each time it is revised, so
  // "run 1 · produce · round 1" would name every one of them alike and Compare
  // could not say which is Before and which is After: they are numbered instead.
  const cutNumbers = new Map(
    allSets
      .filter(s => detail.target === 'video' && s.video_attachment_id != null)
      .sort((a, b) => a.id - b.id)
      .map((s, i) => [s.id, i + 1] as const),
  );

  const label = (s: EvidenceSet) =>
    cutNumbers.has(s.id)
      ? `cut ${cutNumbers.get(s.id)}`
      : [
          runNumber(s.run_id) != null ? `run ${runNumber(s.run_id)}` : null,
          s.stage_id,
          s.round != null ? `round ${s.round}` : null,
        ]
          .filter(Boolean)
          .join(' · ');

  if (sets.length === 0 && loose.length === 0) return null;

  return (
    <div className="mt-3 space-y-3">
      {sets.map(set => (
        <Storyboard
          key={set.id}
          set={set}
          attachments={evidence}
          runNumber={runNumber(set.run_id)}
          // Sets come newest first, so an older recording of the same flow is any
          // one of them with a lower id.
          earlier={allSets.filter(s => s.flow === set.flow && s.id < set.id)}
          onBaseline={on => void pinBaseline(set, on)}
          label={label}
        />
      ))}
      {byStep ? (
        groupByStep(detail, loose).map(group => (
          <div key={group.key}>
            {group.title && <CardLabel>{group.title}</CardLabel>}
            <EvidencePanel items={group.items} />
          </div>
        ))
      ) : (
        <EvidencePanel items={loose} />
      )}
    </div>
  );
}

interface EvidenceGroup {
  key: string;
  title: string | null;
  items: Attachment[];
}

// Loose evidence gathered under the step that produced it, in the order the
// steps ran. Without this a review card is three identically-titled boxes with
// nothing to say which step each came from - the files carry a stage_id, and
// the run's own stages turn that into the title the rest of the page uses.
function groupByStep(detail: TaskDetail, loose: Attachment[]): EvidenceGroup[] {
  const groups = new Map<string, EvidenceGroup & { order: number }>();
  for (const a of loose) {
    const key = `${a.run_id ?? 'no-run'}:${a.stage_id ?? 'no-step'}`;
    let group = groups.get(key);
    if (!group) {
      const run = detail.runs.find(r => r.id === a.run_id) ?? null;
      const order = run && a.stage_id ? run.stages.findIndex(s => s.id === a.stage_id) : -1;
      const title = order >= 0 ? (run?.stages[order].title ?? null) : null;
      // A file whose step is gone (an older run, a renamed stage) sorts last
      // under whatever the run called it, rather than claiming to be step one.
      group = {
        key,
        title: title ?? a.stage_id ?? null,
        order: order < 0 ? Number.MAX_SAFE_INTEGER : order,
        items: [],
      };
      groups.set(key, group);
    }
    group.items.push(a);
  }
  return [...groups.values()].sort((a, b) => a.order - b.order).map(({ key, title, items }) => ({ key, title, items }));
}
