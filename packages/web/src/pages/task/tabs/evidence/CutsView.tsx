import { useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import type { TaskDetail } from '../../../../api';
import { EmptyState } from '../../../../ui';
import { Storyboard } from '../../../../components/Storyboard';
import { anchors } from '../types';
import { EvidenceBar } from './EvidenceBar';
import { RunGroup } from './RunGroup';
import { buildEvidenceGroups } from './group';

// A video task's Evidence tab, called Cuts (docs/video-plan.md, Sub-project 3):
// the cuts lead, newest first, each with its player; everything else a run left
// behind - the storyboard's and Produce's own text, stills, loose files - waits
// behind one disclosure. A cut is not pinned as a baseline: Compare already sets
// one cut against another, and "baseline" is a repository-test idea.
export function CutsView({ data }: { data: TaskDetail }) {
  const [notesOpen, setNotesOpen] = useState(false);
  const allSets = data.evidence_sets ?? [];
  const evidence = (data.attachments ?? []).filter(a => a.kind === 'evidence');
  const cuts = allSets.filter(s => s.video_attachment_id != null);
  const cutIds = new Set(cuts.map(s => s.id));
  const numbers = new Map([...cuts].sort((a, b) => a.id - b.id).map((s, i) => [s.id, i + 1] as const));
  const newestFirst = [...cuts].sort((a, b) => b.id - a.id);
  const runNumber = (runId: number | null) => data.runs.find(r => r.id === runId)?.run_number;

  // Cuts are shown above; the groups keep whatever is left.
  const rest = buildEvidenceGroups({ ...data, evidence_sets: allSets.filter(s => !cutIds.has(s.id)) });
  const restCount = rest.reduce((n, g) => n + g.stageSummaries.length + g.sets.length + g.loose.length, 0);

  const liveRunId = data.reverify?.running ? (data.runs.at(-1)?.id ?? null) : null;

  return (
    <div className="max-w-[760px] space-y-3">
      {data.runs.length > 0 && (
        <EvidenceBar target={data.target} task={data.task} reverify={data.reverify ?? null} liveRunId={liveRunId} />
      )}
      {newestFirst.length === 0 ? (
        <EmptyState title="No cuts yet">A cut appears here when the Produce stage finishes.</EmptyState>
      ) : (
        newestFirst.map(set => (
          <div key={set.id} data-anchor={anchors.evidence(set.id)}>
            <Storyboard
              set={set}
              attachments={evidence}
              runNumber={runNumber(set.run_id)}
              earlier={cuts.filter(s => s.flow === set.flow && s.id < set.id)}
              label={s => `cut ${numbers.get(s.id) ?? ''}`.trim()}
            />
          </div>
        ))
      )}
      {restCount > 0 && (
        <div>
          <button
            type="button"
            aria-expanded={notesOpen}
            onClick={() => setNotesOpen(o => !o)}
            className="flex items-center gap-1.5 text-[12.5px] font-medium text-muted hover:text-ink transition-colors"
          >
            {notesOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            Stage notes and files
          </button>
          {notesOpen && (
            <div className="mt-2 space-y-3">
              {rest.map(group => (
                <RunGroup key={group.key} group={group} data={data} open />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
