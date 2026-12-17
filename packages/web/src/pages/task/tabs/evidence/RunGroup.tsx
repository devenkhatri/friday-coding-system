import { useQueryClient } from '@tanstack/react-query';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import { api, stripMarkers, type EvidenceSet, type TaskDetail } from '../../../../api';
import { MarkdownView, toastError, useToast } from '../../../../ui';
import { EvidencePanel } from '../../../../components/Attachments';
import { Storyboard } from '../../../../components/Storyboard';
import { anchors } from '../types';
import type { EvidenceGroup } from './group';

// One run's worth of the evidence tab: what its finished stages say they did,
// then the recorded flows (with baseline pinning and Compare, unchanged from
// the pre-tabs tab), then whatever else it captured. Baseline
// and Compare read off the whole task's sets rather than only this group's -
// the recording an earlier one of the same flow compares against may belong to
// a different run - so this takes the full `data`, not just its own group.
export function RunGroup({
  group,
  data,
  open,
  onToggle,
}: {
  group: EvidenceGroup;
  data: TaskDetail;
  open: boolean;
  // Undefined for the "not from a run" group, which is not a disclosure.
  onToggle?: () => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const allSets = data.evidence_sets ?? [];
  const allEvidence = (data.attachments ?? []).filter(a => a.kind === 'evidence');
  const runNumber = (runId: number | null) => data.runs.find(r => r.id === runId)?.run_number;
  const itemCount = group.sets.length + group.loose.length;

  const pinBaseline = async (set: EvidenceSet, on: boolean) => {
    try {
      await api.post(`/api/tasks/${data.task.id}/evidence/${set.id}/baseline`, { on });
      void qc.invalidateQueries({ queryKey: ['task', data.task.id] });
      toast(
        on
          ? `"${set.flow}" is the baseline; later recordings are measured against it`
          : `"${set.flow}" is no longer the baseline`,
      );
    } catch (err) {
      toastError(err);
    }
  };

  const label = (s: EvidenceSet) =>
    [
      runNumber(s.run_id) != null ? `run ${runNumber(s.run_id)}` : null,
      s.stage_id,
      s.round != null ? `round ${s.round}` : null,
    ]
      .filter(Boolean)
      .join(' · ');

  return (
    <section
      className="border border-bord rounded-xl bg-panel overflow-hidden"
      aria-label={group.run ? `Run ${group.run.run_number}` : 'Not from a run'}
    >
      {group.run ? (
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={open}
          className="w-full flex items-center gap-2 px-3 py-2.5 text-left hover:bg-panel2 transition-colors"
        >
          {open ? (
            <ChevronDown size={14} className="text-faint shrink-0" />
          ) : (
            <ChevronRight size={14} className="text-faint shrink-0" />
          )}
          <span className="text-[13.5px] font-medium text-ink">Run {group.run.run_number}</span>
          <span className="text-[12px] text-faint truncate">{group.run.workflow_name}</span>
          {/* A run that only left summaries has nothing to count; "0 items"
              next to a summary reads as a contradiction. */}
          <span className="ml-auto text-[12px] text-faint">
            {itemCount === 0 ? 'summary only' : `${itemCount} item${itemCount === 1 ? '' : 's'}`}
          </span>
        </button>
      ) : (
        <div className="px-3 py-2.5 text-[11px] font-semibold text-muted uppercase tracking-wider">Not from a run</div>
      )}

      {open && (
        <div className="px-3 pb-3 space-y-3 border-t border-bord">
          {group.stageSummaries.length > 0 && (
            <div className="space-y-2 pt-3">
              {group.stageSummaries.map(s => (
                <div key={s.id} className="flex items-start gap-2 text-[13.5px] leading-relaxed">
                  <Check size={14} className="text-ok shrink-0 mt-0.5" />
                  <div className="min-w-0">
                    <b className="text-ink font-medium">{s.title}:</b>
                    <div className="text-muted">
                      <MarkdownView text={stripMarkers(s.summary).trim()} mode="preview" />
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
          {group.sets.map(set => (
            <div key={set.id} data-anchor={anchors.evidence(set.id)}>
              <Storyboard
                set={set}
                attachments={allEvidence}
                runNumber={runNumber(set.run_id)}
                // Sets come newest first, so an older recording of the same flow
                // is any one of them with a lower id.
                earlier={allSets.filter(s => s.flow === set.flow && s.id < set.id)}
                onBaseline={on => void pinBaseline(set, on)}
                label={label}
              />
            </div>
          ))}
          <EvidencePanel items={group.loose} />
        </div>
      )}
    </section>
  );
}
