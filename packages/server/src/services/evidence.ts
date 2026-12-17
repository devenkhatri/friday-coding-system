import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { one, many, insert, update, parseJson } from '../db.js';
import * as attachments from './attachments.js';
import * as evidenceCompare from './evidenceCompare.js';
import { nowIso, truncate, asRecord, str } from '../util.js';

// Evidence sets: what a verification stage recorded to show a flow working.
//
// A stage that drove the product (a browser, an emulator) leaves a directory in
// its worktree with a manifest, screenshots and a recording, and points at it
// from its stage result: {"dir":"e2e-evidence","manifest":"manifest.json"}. The
// manifest names the flow and its steps, each with a screenshot and the moment
// in the recording it happened; this turns it into an evidence set the ticket
// can render as a storyboard, with every file kept as an attachment tagged with
// the set's id. Sets are never overwritten: a rerun records a new one, so before
// and after sit side by side.
//
// Everything here is hostile-input handling, same as the plain evidence
// collector: the manifest is agent-authored JSON pointing at agent-chosen paths.
// A path is resolved inside the worktree and refused if it climbs out, a missing
// file drops the step's picture rather than the step, and the count and size of
// files are capped per set.

export const MAX_SET_FILES = 40;
export const MAX_SET_BYTES = 600 * 1024 * 1024;
export const MAX_STEPS = 60;
const MAX_MANIFEST_BYTES = 200 * 1024;

export const EXT_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
};

export const mediaTypeFor = (file: string): string => EXT_TYPES[path.extname(file).toLowerCase()] ?? '';

export type StepStatus = 'passed' | 'failed' | 'skipped';
export type SetStatus = 'passed' | 'failed' | 'error';

export interface EvidenceStep {
  name: string;
  at: number | null;
  status: StepStatus;
  error: string | null;
  attachment_id: number | null;
  // A cut's audio fingerprint for this scene (video-template/src/audio.ts);
  // absent on stills of a flow that has no sound to compare.
  audio_hash?: string;
}

export interface EvidenceSet {
  id: number;
  task_id: number;
  run_id: number | null;
  stage_id: string;
  round: number | null;
  status: SetStatus;
  flow: string;
  target: { kind: string; url: string } | null;
  video_attachment_id: number | null;
  steps: EvidenceStep[];
  // The fingerprint of the whole mixed track; absent on older sets.
  audio_hash?: string;
  summary: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  // Visual regression: this recording is the flow's baseline, and how far a
  // later recording drifted from the baseline (null when there is none).
  baseline: boolean;
  drift: Drift | null;
}

export interface Drift {
  baseline_id: number;
  changed: number;
  compared: number;
}

export interface CollectContext {
  taskId: number;
  runId: number;
  stageId: string;
  stageTitle: string;
  round: number | null;
  worktree: string;
}

// The worktree is the only place a stage may point at. resolve() plus a prefix
// check is what stops "../../.ssh/id_rsa" being offered as proof.
function resolveInside(root: string, rel: string): string | null {
  if (!rel) return null;
  const abs = path.resolve(root, rel);
  const base = path.resolve(root);
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  return abs;
}

const isoOrNull = (v: unknown): string | null => {
  const s = (typeof v === 'string' ? v : '').trim();
  return s && !Number.isNaN(Date.parse(s)) ? s : null;
};

const mb = (n: number): number => Math.round(n / 1024 / 1024);

// Copies a large file into the attachment temp dir while hashing it, so a
// rendered cut is never held in memory whole; saveFile() then moves it in.
function streamToTemp(abs: string): { tempPath: string; sha256: string } {
  fs.mkdirSync(attachments.TMP_DIR, { recursive: true });
  const tempPath = path.join(attachments.TMP_DIR, `evidence-${crypto.randomUUID()}`);
  const hash = crypto.createHash('sha256');
  const chunk = Buffer.alloc(1024 * 1024);
  const inFd = fs.openSync(abs, 'r');
  const outFd = fs.openSync(tempPath, 'w');
  try {
    for (;;) {
      const n = fs.readSync(inFd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      hash.update(chunk.subarray(0, n));
      fs.writeSync(outFd, chunk, 0, n);
    }
  } catch (err) {
    fs.closeSync(outFd);
    fs.closeSync(inFd);
    fs.rmSync(tempPath, { force: true });
    throw err;
  }
  fs.closeSync(outFd);
  fs.closeSync(inFd);
  return { tempPath, sha256: hash.digest('hex') };
}

const STEP_STATUSES: StepStatus[] = ['passed', 'failed', 'skipped'];

// A fingerprint is a short lowercase hex digest; anything else is dropped
// rather than stored, since the manifest is agent-authored.
const audioHash = (v: unknown): string | undefined =>
  typeof v === 'string' && /^[0-9a-f]{8,64}$/.test(v) ? v : undefined;

// Reads the manifest, saves every file it names, records the set. Returns how
// many files landed and the set, or null when the manifest was unusable - in
// which case nothing at all is recorded, so a half-set never shows up.
export function collectSet(
  ctx: CollectContext,
  item: { dir?: unknown; manifest?: unknown; title?: unknown },
): { saved: number; set: EvidenceSet | null } {
  const dirRel = (typeof item.dir === 'string' ? item.dir : '').trim();
  const dir = resolveInside(ctx.worktree, dirRel || '.');
  if (!dir || !fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return { saved: 0, set: null };
  const manifestPath = resolveInside(
    dir,
    (typeof item.manifest === 'string' ? item.manifest : 'manifest.json').trim() || 'manifest.json',
  );
  if (!manifestPath || !fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile())
    return { saved: 0, set: null };
  if (fs.statSync(manifestPath).size > MAX_MANIFEST_BYTES) return { saved: 0, set: null };

  let mRaw: unknown;
  try {
    mRaw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return { saved: 0, set: null };
  }
  if (!mRaw || typeof mRaw !== 'object') return { saved: 0, set: null };
  const m = asRecord(mRaw);

  const flow = truncate((str(m.flow) || str(item.title)).trim(), 200) || `${ctx.stageTitle} recording`;
  const targetObj = asRecord(m.target);
  const target =
    targetObj.kind || targetObj.url
      ? { kind: truncate(str(targetObj.kind), 40), url: truncate(str(targetObj.url), 500) }
      : null;
  const rawSteps: Record<string, unknown>[] = Array.isArray(m.steps)
    ? m.steps.filter((s): s is Record<string, unknown> => !!s && typeof s === 'object').slice(0, MAX_STEPS)
    : [];

  // The row exists before its files so they can be tagged with its id; the
  // manifest is filled in once the files are known.
  const setId = insert('evidence_sets', {
    task_id: ctx.taskId,
    run_id: ctx.runId,
    stage_id: ctx.stageId,
    round: ctx.round,
    status: 'error',
    flow,
    target: target ? JSON.stringify(target) : null,
    video_attachment_id: null,
    manifest: '{}',
    summary: truncate(str(m.summary).trim(), 800) || null,
    started_at: isoOrNull(m.started_at),
    finished_at: isoOrNull(m.finished_at),
    created_at: nowIso(),
  });

  let files = 0;
  let bytes = 0;
  // Every file left out for its type, size or the set's budget is named here and
  // ends up in the set's summary, so nothing is dropped without a trace.
  const notices: string[] = [];
  const skip = (abs: string, why: string): null => {
    notices.push(`${path.basename(abs)} was not kept: ${why}`);
    return null;
  };
  const keep = (rel: unknown, title: string): number | null => {
    const abs = resolveInside(dir, (typeof rel === 'string' ? rel : '').trim());
    if (!abs || !fs.existsSync(abs) || !fs.statSync(abs).isFile()) return null;
    if (files >= MAX_SET_FILES) return skip(abs, `the set is limited to ${MAX_SET_FILES} files`);
    const mediaType = mediaTypeFor(abs);
    if (!attachments.isAllowed(mediaType)) return skip(abs, `${mediaType || 'this file type'} cannot be attached`);
    const size = fs.statSync(abs).size;
    const cap = attachments.capFor(mediaType);
    if (size > cap) return skip(abs, `it is ${mb(size)} MB and the limit is ${mb(cap)} MB`);
    if (bytes + size > MAX_SET_BYTES) return skip(abs, `the set is limited to ${mb(MAX_SET_BYTES)} MB in total`);
    const meta = {
      filename: path.basename(abs),
      mediaType,
      ownerKind: 'task' as const,
      ownerId: ctx.taskId,
      kind: 'evidence' as const,
      title,
      userId: null,
      runId: ctx.runId,
      stageId: ctx.stageId,
      round: ctx.round,
      setId,
    };
    try {
      const a = attachments.isMedia(mediaType)
        ? (() => {
            const t = streamToTemp(abs);
            return attachments.saveFile(t.tempPath, t.sha256, meta);
          })()
        : attachments.save({ ...meta, data: fs.readFileSync(abs) });
      files++;
      bytes += size;
      return a.id;
    } catch {
      // One unusable file must not cost the others, or the set.
      return skip(abs, 'it could not be stored');
    }
  };

  const video = m.video ? keep(m.video, flow) : null;
  const steps: EvidenceStep[] = rawSteps.map((s, i) => {
    const name = truncate(str(s.name).trim(), 160) || `Step ${i + 1}`;
    const at = Number(s.at);
    return {
      name,
      at: Number.isFinite(at) && at >= 0 ? at : null,
      status: STEP_STATUSES.includes(s.status as StepStatus) ? (s.status as StepStatus) : 'passed',
      error: truncate(str(s.error).trim(), 500) || null,
      attachment_id: s.screenshot ? keep(s.screenshot, name) : null,
      ...(audioHash(s.audio_hash) ? { audio_hash: audioHash(s.audio_hash) } : {}),
    };
  });

  // A recording that named a video which could not be kept is a failed item, not
  // a set that quietly shows no player.
  const videoLost = !!m.video && video == null && notices.length > 0;
  const status: SetStatus =
    m.status === 'error'
      ? 'error'
      : steps.some(s => s.status === 'failed') || m.status === 'failed' || videoLost
        ? 'failed'
        : steps.length || video != null
          ? 'passed'
          : 'error';

  const baseSummary = str(m.summary).trim();
  const summary = [truncate(baseSummary, 800), ...notices].filter(Boolean).join('\n') || null;
  update('evidence_sets', setId, {
    status,
    summary: summary && truncate(summary, 1600),
    video_attachment_id: video,
    manifest: JSON.stringify({ steps, ...(audioHash(m.audio_hash) ? { audio_hash: audioHash(m.audio_hash) } : {}) }),
  });
  evidenceCompare.recordDrift(setId);
  return { saved: files, set: get(setId)! };
}

interface SetRow {
  id: number;
  task_id: number;
  run_id: number | null;
  stage_id: string;
  round: number | null;
  status: SetStatus;
  flow: string;
  target: string | null;
  video_attachment_id: number | null;
  manifest: string;
  summary: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  baseline: number;
  drift: string | null;
}

const publicSet = (r: SetRow): EvidenceSet => {
  const manifest = parseJson<{ steps?: EvidenceStep[]; audio_hash?: string }>(r.manifest, {});
  return {
    id: r.id,
    task_id: r.task_id,
    run_id: r.run_id,
    stage_id: r.stage_id,
    round: r.round,
    status: r.status,
    flow: r.flow,
    target: parseJson<{ kind: string; url: string } | null>(r.target, null),
    video_attachment_id: r.video_attachment_id,
    steps: manifest.steps ?? [],
    ...(manifest.audio_hash ? { audio_hash: manifest.audio_hash } : {}),
    summary: r.summary,
    started_at: r.started_at,
    finished_at: r.finished_at,
    created_at: r.created_at,
    baseline: !!r.baseline,
    drift: parseJson<Drift | null>(r.drift, null),
  };
};

export function get(id: number): EvidenceSet | null {
  const r = one<SetRow>('SELECT * FROM evidence_sets WHERE id = ?', id);
  return r ? publicSet(r) : null;
}

// Newest first: the set a reviewer wants is the latest, and the one before it
// is the comparison.
export function listSets(taskId: number): EvidenceSet[] {
  return many<SetRow>('SELECT * FROM evidence_sets WHERE task_id = ? ORDER BY id DESC', taskId).map(publicSet);
}
