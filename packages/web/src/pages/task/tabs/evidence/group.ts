import type { Attachment, EvidenceSet, Run, StageState, TaskDetail } from '../../../../api';

export interface EvidenceGroup {
  key: string;
  // Null for the trailing "not from a run" group.
  run: Run | null;
  sets: EvidenceSet[];
  loose: Attachment[];
  stageSummaries: { id: string; title: string; summary: string }[];
}

function doneSummaries(stages: StageState[]): EvidenceGroup['stageSummaries'] {
  return stages
    .filter(s => s.status === 'done' && s.summary.trim())
    .map(s => ({ id: s.id, title: s.title, summary: s.summary }));
}

function bucket<T>(map: Map<number, T[]>, id: number): T[] {
  let arr = map.get(id);
  if (!arr) {
    arr = [];
    map.set(id, arr);
  }
  return arr;
}

// Evidence grouped by the run that produced it, newest run first. A run keeps
// its place even when it has not captured anything yet, as long as a finished
// stage left a summary - a reviewer should still see what was done - but a run
// with neither a summary nor any evidence is left out rather than shown empty.
// A set or loose file whose run is missing or unset (evidence that predates
// this grouping, or was never attributed to a run) falls into a trailing
// "not from a run" group instead of being dropped.
export function buildEvidenceGroups(data: TaskDetail): EvidenceGroup[] {
  const sets = data.evidence_sets ?? [];
  const evidence = (data.attachments ?? []).filter(a => a.kind === 'evidence');
  const inSets = new Set(sets.map(s => s.id));
  const loose = evidence.filter(a => a.set_id == null || !inSets.has(a.set_id));

  const runById = new Map(data.runs.map(r => [r.id, r]));
  const setsByRun = new Map<number, EvidenceSet[]>();
  const looseByRun = new Map<number, Attachment[]>();
  const noRunSets: EvidenceSet[] = [];
  const noRunLoose: Attachment[] = [];

  for (const set of sets) {
    if (set.run_id != null && runById.has(set.run_id)) bucket(setsByRun, set.run_id).push(set);
    else noRunSets.push(set);
  }
  for (const a of loose) {
    if (a.run_id != null && runById.has(a.run_id)) bucket(looseByRun, a.run_id).push(a);
    else noRunLoose.push(a);
  }

  const groups: EvidenceGroup[] = [...data.runs]
    .sort((a, b) => b.run_number - a.run_number)
    .map(run => ({
      key: `run:${run.id}`,
      run,
      sets: setsByRun.get(run.id) ?? [],
      loose: looseByRun.get(run.id) ?? [],
      stageSummaries: doneSummaries(run.stages),
    }))
    .filter(g => g.stageSummaries.length > 0 || g.sets.length > 0 || g.loose.length > 0);

  if (noRunSets.length > 0 || noRunLoose.length > 0) {
    groups.push({ key: 'no-run', run: null, sets: noRunSets, loose: noRunLoose, stageSummaries: [] });
  }

  return groups;
}

// Which group holds the evidence set an `evidence:<id>` anchor names, so the
// tab can open a collapsed run before scrolling to it.
export function findGroupKeyForAnchor(groups: EvidenceGroup[], anchor: string | null): string | null {
  if (!anchor) return null;
  const m = /^evidence:(\d+)$/.exec(anchor);
  if (!m) return null;
  const setId = Number(m[1]);
  return groups.find(g => g.sets.some(s => s.id === setId))?.key ?? null;
}
