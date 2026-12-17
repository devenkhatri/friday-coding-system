import { Router, type NextFunction, type Request, type Response } from 'express';
import { one } from '../db.js';
import { requireProject, type AuthedRequest } from '../auth.js';
import * as attachments from '../services/attachments.js';
import { contentTypeOf, rawBody, streamBodyToTemp } from './streamUpload.js';
import { HttpError } from '../util.js';
import { id as idSchema, parseParams, parseQuery, z } from '../validate.js';
import { emitState } from '../sse.js';
import type { TaskRow, PlanSessionRow, DocRow } from '../db/rows.js';
import type { Attachment } from '@friday/shared';

export const attachmentsRouter = Router();

// Upload takes the file as the raw request body rather than multipart: there is
// exactly one file per request, the browser can send a File object directly, and
// it saves pulling in a multipart parser for it. The name rides in a header
// because a body cannot carry it. Only the query and params are JSON-shaped
// here, so only they go through the schemas below; the body stays raw bytes.

const idParams = z.object({ id: idSchema });

// Resolves and authorizes the thing an attachment belongs to, and hands back its
// project - every owner kind but 'bucket' has one, and it is what an emitState
// scope for this attachment needs.
function ownerOf(kind: string, id: number, user: AuthedRequest['user']): number {
  if (kind === 'task') {
    const task = one<Pick<TaskRow, 'project_id'>>('SELECT project_id FROM tasks WHERE id = ?', id);
    if (!task) throw new HttpError(404, 'task not found');
    requireProject(user, task.project_id);
    return task.project_id;
  } else if (kind === 'plan_session') {
    const session = one<Pick<PlanSessionRow, 'project_id'>>('SELECT project_id FROM plan_sessions WHERE id = ?', id);
    if (!session) throw new HttpError(404, 'whiteboard not found');
    requireProject(user, session.project_id);
    return session.project_id;
  } else if (kind === 'doc') {
    const doc = one<Pick<DocRow, 'project_id'>>('SELECT project_id FROM docs WHERE id = ?', id);
    if (!doc) throw new HttpError(404, 'document not found');
    requireProject(user, doc.project_id);
    return doc.project_id;
  } else {
    throw new HttpError(400, 'attachments belong to a task, a whiteboard or a document');
  }
}

// A scope for an attachment change: none for a bucket (it belongs to no project
// yet), the task otherwise so a board tab only refetches when it is its own.
function ownerScope(kind: string, id: number, projectId: number): { project_id: number; task_id?: number } {
  return kind === 'task' ? { project_id: projectId, task_id: id } : { project_id: projectId };
}

const uploadQuery = z.object({
  owner_kind: z.string().optional(),
  bucket: z.string().optional(),
  owner_id: z.string().optional(),
  title: z.string().optional(),
});

// Everything an upload needs settled before a byte of the body is read: who is
// sending what, and to which owner (and so which project's members are told).
function uploadTarget(req: Request) {
  const user = (req as AuthedRequest).user;
  const filename = String(req.header('x-filename') ?? 'file');
  const mediaType = attachments.resolveMediaType(contentTypeOf(req), filename);
  const query = parseQuery(uploadQuery, req.query);
  const ownerKind = query.owner_kind ?? 'bucket';
  const bucket = query.bucket ?? '';

  // A bucket is a pre-creation holding pen: the new-task form uploads before the
  // task exists, so ownership is settled when Create is pressed.
  let projectId: number | null = null;
  if (ownerKind === 'bucket') {
    if (!/^[\w-]{8,64}$/.test(bucket)) throw new HttpError(400, 'a bucket token is required before the task exists');
  } else {
    projectId = ownerOf(ownerKind, Number(query.owner_id), user);
  }
  const ownerId = ownerKind === 'bucket' ? 0 : Number(query.owner_id);
  const meta = {
    filename,
    mediaType,
    ownerKind: ownerKind as attachments.OwnerKind,
    ownerId,
    bucket: ownerKind === 'bucket' ? bucket : null,
    title: query.title ? query.title : null,
    userId: user.id,
  };
  return { meta, projectId, scope: projectId != null ? ownerScope(ownerKind, ownerId, projectId) : undefined };
}

function isMediaUpload(req: Request): boolean {
  const filename = String(req.header('x-filename') ?? 'file');
  return attachments.isMedia(attachments.resolveMediaType(contentTypeOf(req), filename));
}

// Audio and video stream to a temp file while hashed (routes/streamUpload.ts),
// and saveFile() moves it into place. A refused type or a failed stream leaves
// no temp file and no row.
attachmentsRouter.post(
  '/attachments',
  (req: Request, _res: Response, next: NextFunction) => next(isMediaUpload(req) ? undefined : 'route'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { meta, scope } = uploadTarget(req);
      if (!attachments.isAllowed(meta.mediaType)) {
        throw new HttpError(400, `${meta.mediaType} cannot be attached`);
      }
      const { file, sha256 } = await streamBodyToTemp(
        req,
        res,
        attachments.capFor(meta.mediaType),
        attachments.capMessage(meta.mediaType),
      );
      const saved = attachments.saveFile(file, sha256, meta);
      emitState(scope);
      res.json(saved);
    } catch (err) {
      if (req.aborted || res.headersSent) return;
      next(err);
    }
  },
);

attachmentsRouter.post('/attachments', rawBody(attachments.MAX_BYTES, attachments.uploadLimitMessage()), (req, res) => {
  const { meta, scope } = uploadTarget(req);
  const saved = attachments.save({ ...meta, data: req.body as Buffer });
  emitState(scope);
  // The service types owner_kind and kind as the plain strings the row carries.
  const payload = saved as Attachment;
  res.json(payload);
});

const listQuery = z.object({
  owner_kind: z.string().optional(),
  owner_id: z.string().optional(),
  bucket: z.string().optional(),
  kind: z
    .string()
    .refine(v => v === 'input' || v === 'evidence', 'must be input or evidence')
    .optional(),
  // An attach row asks for this: only the files still staged for the next
  // message, never the ones that already went out with an earlier one. A query
  // string only carries strings, so this is "was ?pending=1 sent at all".
  pending: z
    .unknown()
    .optional()
    .transform(v => v === '1'),
});

attachmentsRouter.get('/attachments', (req, res) => {
  const user = (req as AuthedRequest).user;
  const query = parseQuery(listQuery, req.query);
  const ownerKind = query.owner_kind ?? '';
  if (ownerKind === 'bucket') {
    res.json({ attachments: attachments.listBucket(query.bucket ?? '') as Attachment[] });
    return;
  }
  const ownerId = Number(query.owner_id);
  ownerOf(ownerKind, ownerId, user);
  const list: Attachment[] = attachments.listFor(ownerKind as attachments.OwnerKind, ownerId, query.kind, {
    pendingOnly: query.pending,
  });
  res.json({ attachments: list });
});

// Which bytes a Range header asks for, per RFC 9110 section 14. Three answers,
// and the difference between the last two matters: `null` means serve the whole
// body - no range was asked for, or one this handler does not support, which
// section 14.2 says to ignore rather than reject - while 'unsatisfiable' means
// the range was well formed but lands outside the file, which is the only case
// that earns a 416. Only a single byte range is answered; a multi-range request
// gets the whole body, which is a response every client understands.
function rangeOf(header: string | undefined, size: number): { start: number; end: number } | 'unsatisfiable' | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header ?? '');
  if (!match) return null;
  const [, first, last] = match;
  // "bytes=-" parses but names no bytes, so there is nothing to honour.
  if (!first && !last) return null;
  if (!first) {
    // A suffix range is the LAST n bytes, not the first n - it is how a player
    // or a PDF reader fetches a trailing index. Zero of them cannot be served.
    const suffix = Number(last);
    if (suffix === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(first);
  if (start >= size) return 'unsatisfiable';
  // A last-byte-pos at or past the end means the remainder of the file, not an
  // error: clients that ask for a fixed-size window hit this on every file
  // smaller than the window (section 14.1.2).
  const end = last ? Math.min(Number(last), size - 1) : size - 1;
  // A backwards range is invalid rather than unsatisfiable, so it is ignored too.
  return end < start ? null : { start, end };
}

attachmentsRouter.get('/attachments/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(idParams, req.params);
  const a = attachments.get(id);
  if (!a) throw new HttpError(404, 'attachment not found');
  if (a.owner_kind !== 'bucket') ownerOf(a.owner_kind, a.owner_id, user);
  res.setHeader('Content-Type', a.media_type);
  // An SVG can carry script. It is shown through an img element, which runs none,
  // but opening its URL directly must not either.
  if (a.media_type === 'image/svg+xml') {
    res.setHeader('Content-Security-Policy', 'sandbox');
    res.setHeader('X-Content-Type-Options', 'nosniff');
  }
  // inline so an image can be shown on the ticket rather than downloaded.
  res.setHeader('Content-Disposition', `inline; filename="${a.filename.replace(/"/g, '')}"`);
  // A video element only offers a scrub bar once it has confirmed the server
  // honours byte ranges, and it probes with a Range request before playing at
  // all - so every attachment must advertise and serve ranges, not just video.
  res.setHeader('Accept-Ranges', 'bytes');
  const blob = attachments.readBlob(a);
  // An ETag identifies the representation, not the bytes a particular response
  // carries, so pin it to the whole blob before responding. Left to Express it
  // would be derived from each partial body, and a client revalidating a seek
  // would see the file change under it mid-playback. The blob is
  // content-addressed, so its hash is exactly that identity.
  res.setHeader('ETag', `"${a.sha256}"`);

  const range = rangeOf(req.headers.range, blob.length);
  if (range === 'unsatisfiable') {
    res.setHeader('Content-Range', `bytes */${blob.length}`);
    res.status(416).end();
    return;
  }
  if (!range) {
    res.setHeader('Content-Length', String(blob.length));
    res.send(blob);
    return;
  }

  const { start, end } = range;
  res.setHeader('Content-Range', `bytes ${start}-${end}/${blob.length}`);
  res.setHeader('Content-Length', String(end - start + 1));
  res.status(206).send(blob.subarray(start, end + 1));
});

attachmentsRouter.delete('/attachments/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(idParams, req.params);
  const a = attachments.get(id);
  if (!a) throw new HttpError(404, 'attachment not found');
  const projectId = a.owner_kind !== 'bucket' ? ownerOf(a.owner_kind, a.owner_id, user) : null;
  attachments.remove(a.id);
  emitState(projectId != null ? ownerScope(a.owner_kind, a.owner_id, projectId) : undefined);
  res.json({ ok: true });
});
