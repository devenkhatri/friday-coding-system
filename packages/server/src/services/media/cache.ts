import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { MediaModel } from '@friday/shared';
import { many } from '../../db.js';
import type { MediaJobRow } from '../../db/rows.js';
import { nowIso } from '../../util.js';
import * as attachments from '../attachments.js';
import { hashFile } from './paths.js';
import { deliver, getJob, insertJob, type NewJob } from './store.js';
import type { MediaCall } from './types.js';

// The content-addressed cache (docs/video-plan.md, Sub-project 4): a finished
// job with the same provider, model and parameter hash serves the request from
// its attachment, with no vendor call and nothing charged. Scoped to the
// project, so one project's generated files never turn up in another's.

// Everything that decides what a vendor makes, and nothing that does not (the
// scene, the stage, where the file goes). A reference image counts by its
// bytes, not its path, so the same picture under another name still hits.
export function paramHash(model: MediaModel, call: MediaCall, imageSha: string | null): string {
  const req: Record<string, unknown> = { ...call.req };
  delete req.model;
  if ('image' in req) req.image = imageSha;
  const stable = Object.fromEntries(Object.entries(req).sort(([a], [b]) => a.localeCompare(b)));
  const key = JSON.stringify([model.provider, model.model, model.resolution, call.kind, stable]);
  return crypto.createHash('sha256').update(key).digest('hex');
}

export function findCached(projectId: number, model: MediaModel, hash: string): MediaJobRow | null {
  const rows = many<MediaJobRow>(
    `SELECT * FROM media_jobs
       WHERE project_id = ? AND provider = ? AND model = ? AND param_hash = ?
         AND status = 'done' AND attachment_id IS NOT NULL
       ORDER BY id DESC LIMIT 5`,
    projectId,
    model.provider,
    model.model,
    hash,
  );
  // The newest one whose file is still on disk.
  for (const row of rows) {
    const att = attachments.get(row.attachment_id!);
    if (att && fs.existsSync(attachments.blobFile(att))) return row;
  }
  return null;
}

// A cache hit, recorded as a job of its own (cached, free, done at once) so the
// run's history shows every scene it asked for. The file becomes this task's
// evidence too: the same attachment when the hit was this task's own, and a
// new row over the same blob when it was another task's.
export async function serveCached(hit: MediaJobRow, j: NewJob): Promise<MediaJobRow> {
  const source = attachments.get(hit.attachment_id!)!;
  let att = source;
  if (hit.task_id !== j.run.task_id) {
    const tmp = path.join(attachments.TMP_DIR, `media-cache-${hit.id}-${Date.now()}${path.extname(source.filename)}`);
    fs.mkdirSync(attachments.TMP_DIR, { recursive: true });
    fs.copyFileSync(attachments.blobFile(source), tmp);
    att = attachments.saveFile(tmp, await hashFile(tmp), {
      filename: source.filename,
      mediaType: source.media_type,
      ownerKind: 'task',
      ownerId: j.run.task_id,
      kind: 'evidence',
      title: source.title,
      userId: null,
      runId: j.run.id,
      stageId: j.stageId,
    });
  }
  const file = deliver(att, j.out);
  const id = insertJob(
    { ...j, out: file, estimate: 0 },
    {
      status: 'done',
      attachment_id: att.id,
      cached: 1,
      cost_usd: 0,
      seconds: hit.seconds,
      finished_at: nowIso(),
    },
  );
  return getJob(id)!;
}
