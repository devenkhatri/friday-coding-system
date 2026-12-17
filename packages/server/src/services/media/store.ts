import fs from 'node:fs';
import path from 'node:path';
import type {
  Capability,
  MediaErrorCode,
  MediaJob,
  MediaJobStatus,
  MediaModel,
  MediaPending,
  MediaResult,
  ProviderId,
} from '@friday/shared';
import { MEDIA_ERROR_CODES } from '@friday/shared';
import { insert, one, parseJson, update } from '../../db.js';
import type { MediaJobRow, RunRow } from '../../db/rows.js';
import { emitState } from '../../sse.js';
import { errorMessage, nowIso, truncate } from '../../util.js';
import * as attachments from '../attachments.js';
import { hashFile, withExtension } from './paths.js';
import { scrubKeys } from './settings.js';
import { MediaError, VendorForgotError, type DriverOutcome, type MediaCall } from './types.js';

// The media_jobs rows: writing one, settling it (the file saved as the task's
// evidence and copied to where the stage asked), and reading it back as the
// answer the shim prints.

export function getJob(id: number): MediaJobRow | null {
  return one<MediaJobRow>('SELECT * FROM media_jobs WHERE id = ?', id);
}

export function jobCall(row: MediaJobRow): MediaCall {
  return parseJson<MediaCall>(row.params, { kind: 'still', req: { prompt: '', aspect: '16:9' } });
}

export interface NewJob {
  run: Pick<RunRow, 'id' | 'project_id' | 'task_id'>;
  stageId: string | null;
  scene: string | null;
  call: MediaCall;
  model: MediaModel;
  hash: string;
  out: string;
  estimate: number;
}

function scope(row: Pick<MediaJobRow, 'project_id' | 'task_id'>): void {
  emitState({ project_id: row.project_id, task_id: row.task_id });
}

export function insertJob(j: NewJob, extra: Partial<MediaJobRow> = {}): number {
  const id = insert('media_jobs', {
    project_id: j.run.project_id,
    task_id: j.run.task_id,
    run_id: j.run.id,
    stage_id: j.stageId,
    scene: j.scene,
    kind: j.call.kind,
    provider: j.model.provider,
    model: j.model.model,
    resolution: j.model.resolution,
    params: JSON.stringify(j.call),
    param_hash: j.hash,
    status: 'pending',
    vendor_job_id: null,
    out_path: j.out,
    attachment_id: null,
    estimate_usd: j.estimate,
    cost_usd: 0,
    seconds: null,
    cached: 0,
    error: null,
    error_code: null,
    created_at: nowIso(),
    finished_at: null,
    ...extra,
  });
  scope({ project_id: j.run.project_id, task_id: j.run.task_id });
  return id;
}

function title(row: Pick<MediaJobRow, 'kind' | 'scene'>): string {
  return `Generated ${row.kind}${row.scene ? ` for scene ${row.scene}` : ''}`;
}

// Copies a saved attachment's blob to where the stage asked, with the blob's
// own extension, and returns the path written.
export function deliver(att: attachments.Attachment, out: string): string {
  const blob = attachments.blobFile(att);
  const file = withExtension(out, path.extname(blob) || path.extname(att.filename));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.copyFileSync(blob, file);
  return file;
}

// The file a driver made becomes an attachment owned by the task (evidence,
// with no set), then a copy at the requested path; the row records both.
export async function finishJob(row: MediaJobRow, outcome: Extract<DriverOutcome, { status: 'done' }>): Promise<void> {
  const sha = await hashFile(outcome.file);
  const att = attachments.saveFile(outcome.file, sha, {
    filename: path.basename(withExtension(row.out_path, path.extname(outcome.file))),
    mediaType: outcome.mediaType,
    ownerKind: 'task',
    ownerId: row.task_id,
    kind: 'evidence',
    title: title(row),
    userId: null,
    runId: row.run_id,
    stageId: row.stage_id,
  });
  const file = deliver(att, row.out_path);
  update('media_jobs', row.id, {
    status: 'done',
    out_path: file,
    attachment_id: att.id,
    cost_usd: outcome.costUsd ?? row.estimate_usd,
    seconds: outcome.seconds,
    finished_at: nowIso(),
  });
  scope(row);
}

export function failJob(row: Pick<MediaJobRow, 'id' | 'project_id' | 'task_id'>, err: unknown): void {
  const code: MediaErrorCode =
    err instanceof MediaError ? err.code : err instanceof VendorForgotError ? 'vendor_timeout' : 'vendor_refused';
  update('media_jobs', row.id, {
    status: 'failed',
    error: truncate(scrubKeys(errorMessage(err)), 1000),
    error_code: code,
    cost_usd: 0,
    finished_at: nowIso(),
  });
  scope(row);
}

function errorCode(v: string | null): MediaErrorCode {
  return MEDIA_ERROR_CODES.find(c => c === v) ?? 'vendor_refused';
}

// What the shim is told about a job: the result, a failure as the error it
// carries, or that it is still with the vendor.
export function answer(row: MediaJobRow): MediaResult | MediaPending {
  if (row.status === 'failed') throw new MediaError(errorCode(row.error_code), row.error ?? 'The generation failed.');
  if (row.status !== 'done') return { job_id: row.id, status: row.status === 'running' ? 'running' : 'pending' };
  return {
    job_id: row.id,
    file: row.out_path,
    provider: row.provider as ProviderId,
    model: row.model,
    cost_usd: row.cost_usd,
    seconds: row.seconds,
    cached: row.cached === 1,
  };
}

export function toMediaJob(row: MediaJobRow): MediaJob {
  return {
    id: row.id,
    project_id: row.project_id,
    task_id: row.task_id,
    run_id: row.run_id,
    stage_id: row.stage_id,
    scene: row.scene,
    kind: row.kind as Capability,
    provider: row.provider as ProviderId,
    model: row.model,
    status: row.status as MediaJobStatus,
    estimate_usd: row.estimate_usd,
    cost_usd: row.cost_usd,
    seconds: row.seconds,
    cached: row.cached === 1,
    attachment_id: row.attachment_id,
    error: row.error,
    error_code: row.error_code ? errorCode(row.error_code) : null,
    created_at: row.created_at,
    finished_at: row.finished_at,
  };
}
