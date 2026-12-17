import { PNG } from 'pngjs';
import { one, many, run, update } from '../db.js';
import * as attachments from './attachments.js';
import * as evidence from './evidence.js';
import { HttpError } from '../util.js';

// Two recordings of the same flow, step by step: what a reviewer looks at to
// see whether a change did what was asked and nothing else. Steps pair by
// name, the newer set leading; a still that differs from its counterpart by
// more than a sliver is marked changed, so the eye goes straight to the steps
// that moved.

export interface ComparedStep {
  name: string;
  before: evidence.EvidenceStep | null;
  after: evidence.EvidenceStep | null;
  // null when the pair cannot be compared (a still missing on either side, or
  // one that is not a PNG).
  changed: boolean | null;
  // Share of pixels that differ, 0 to 1.
  diff: number | null;
  // Whether the scene's audio fingerprint differs; null when either side has
  // none (a legacy set, or a scene missing on one side).
  audio_changed: boolean | null;
}

export interface Comparison {
  before: evidence.EvidenceSet;
  after: evidence.EvidenceSet;
  steps: ComparedStep[];
  // The same for the whole mixed track; null when either set has no fingerprint.
  audio_changed: boolean | null;
}

// Below this share of differing pixels two stills read as the same: a cursor,
// a caret, a clock in the corner.
export const CHANGED_THRESHOLD = 0.002;
const CHANNEL_TOLERANCE = 16;

function pixelDiff(a: Buffer, b: Buffer): number | null {
  let pa: PNG, pb: PNG;
  try {
    pa = PNG.sync.read(a);
    pb = PNG.sync.read(b);
  } catch {
    return null;
  }
  if (pa.width !== pb.width || pa.height !== pb.height) return 1;
  const total = pa.width * pa.height;
  if (!total) return 0;
  let differing = 0;
  for (let i = 0; i < pa.data.length; i += 4) {
    if (
      Math.abs(pa.data[i] - pb.data[i]) > CHANNEL_TOLERANCE ||
      Math.abs(pa.data[i + 1] - pb.data[i + 1]) > CHANNEL_TOLERANCE ||
      Math.abs(pa.data[i + 2] - pb.data[i + 2]) > CHANNEL_TOLERANCE
    )
      differing++;
  }
  return differing / total;
}

// Whether two stills differ, by content hash first (a rerun that changed
// nothing stores the same bytes once) and by pixels only when they must.
export function stillsDiffer(aId: number | null, bId: number | null): { changed: boolean | null; diff: number | null } {
  if (aId == null || bId == null) return { changed: null, diff: null };
  const a = attachments.get(aId);
  const b = attachments.get(bId);
  if (!a || !b) return { changed: null, diff: null };
  if (a.sha256 === b.sha256) return { changed: false, diff: 0 };
  if (a.media_type !== 'image/png' || b.media_type !== 'image/png') return { changed: null, diff: null };
  let diff: number | null;
  try {
    diff = pixelDiff(attachments.readBlob(a), attachments.readBlob(b));
  } catch {
    diff = null;
  }
  if (diff == null) return { changed: null, diff: null };
  return { changed: diff > CHANGED_THRESHOLD, diff: Math.round(diff * 10_000) / 10_000 };
}

const hashesDiffer = (a: string | undefined, b: string | undefined): boolean | null => (a && b ? a !== b : null);

export function compareSets(before: evidence.EvidenceSet, after: evidence.EvidenceSet): ComparedStep[] {
  const used = new Set<number>();
  const rows: ComparedStep[] = after.steps.map(step => {
    const i = before.steps.findIndex((s, j) => !used.has(j) && s.name === step.name);
    if (i >= 0) used.add(i);
    const prev = i >= 0 ? before.steps[i] : null;
    const d = prev ? stillsDiffer(prev.attachment_id, step.attachment_id) : { changed: null, diff: null };
    return {
      name: step.name,
      before: prev,
      after: step,
      ...d,
      audio_changed: hashesDiffer(prev?.audio_hash, step.audio_hash),
    };
  });
  before.steps.forEach((s, j) => {
    if (!used.has(j))
      rows.push({ name: s.name, before: s, after: null, changed: null, diff: null, audio_changed: null });
  });
  return rows;
}

// Both sets must belong to the task, so a set id from another ticket cannot
// be read through this one.
export function compare(taskId: number, beforeId: number, afterId: number): Comparison {
  const before = evidence.get(beforeId);
  const after = evidence.get(afterId);
  if (!before || !after || before.task_id !== taskId || after.task_id !== taskId)
    throw new HttpError(404, 'evidence set not found on this task');
  return {
    before,
    after,
    steps: compareSets(before, after),
    audio_changed: hashesDiffer(before.audio_hash, after.audio_hash),
  };
}

// ---------- visual regression ----------
//
// One recording of a flow can be pinned as its baseline. Every later recording
// of that flow then carries its drift from the baseline - how many of the
// paired stills changed - written when the recording lands, so the Evidence
// tab flags it without comparing anything on the way in. Re-pinning moves the
// drift to the new baseline; unpinning clears it.

const baselineFor = (taskId: number, flow: string, exceptId: number) =>
  one<{ id: number }>(
    'SELECT id FROM evidence_sets WHERE task_id = ? AND flow = ? AND baseline = 1 AND id != ? ORDER BY id DESC LIMIT 1',
    taskId,
    flow,
    exceptId,
  );

export function driftOf(set: evidence.EvidenceSet): evidence.Drift | null {
  const base = baselineFor(set.task_id, set.flow, set.id);
  if (!base || base.id > set.id) return null;
  const baseline = evidence.get(base.id);
  if (!baseline) return null;
  const rows = compareSets(baseline, set);
  return {
    baseline_id: baseline.id,
    changed: rows.filter(r => r.changed === true).length,
    compared: rows.filter(r => r.changed !== null).length,
  };
}

export function recordDrift(setId: number): evidence.Drift | null {
  const set = evidence.get(setId);
  if (!set) return null;
  const drift = set.baseline ? null : driftOf(set);
  update('evidence_sets', setId, { drift: drift ? JSON.stringify(drift) : null });
  return drift;
}

// Pin (or unpin) a recording as its flow's baseline on this task, and bring
// every recording of that flow's drift up to date.
export function setBaseline(taskId: number, setId: number, on: boolean): evidence.EvidenceSet[] {
  const set = evidence.get(setId);
  if (!set || set.task_id !== taskId) throw new HttpError(404, 'evidence set not found on this task');
  run('UPDATE evidence_sets SET baseline = 0, drift = NULL WHERE task_id = ? AND flow = ?', taskId, set.flow);
  if (on) {
    update('evidence_sets', setId, { baseline: 1 });
    for (const s of many<{ id: number }>(
      'SELECT id FROM evidence_sets WHERE task_id = ? AND flow = ? AND id > ?',
      taskId,
      set.flow,
      setId,
    ))
      recordDrift(s.id);
  }
  return evidence.listSets(taskId);
}
