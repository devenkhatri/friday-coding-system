import { Router } from 'express';
import type { NextFunction, Request, Response } from 'express';
import { one } from '../db.js';
import { requireProject, type AuthedRequest } from '../auth.js';
import * as attachments from '../services/attachments.js';
import * as docs from '../services/docs.js';
import { breakdownFromDoc } from '../services/planBreakdownFromDoc.js';
import { rawBody, streamBodyToTemp } from './streamUpload.js';
import { HttpError } from '../util.js';
import { id as idSchema, parseBody, parseParams, parseQuery, trimmedString, z } from '../validate.js';
import { emitState } from '../sse.js';
import type { Doc, DocBreakdownResult, DocDetail } from '@friday/shared';

export const docsRouter = Router();

// Uploads take the file as the raw request body, the same as attachments: one
// file per request, the browser sends a File object directly, and no multipart
// parser is needed. The name rides in a header because a body cannot carry it;
// title and description ride as query parameters.

const idParams = z.object({ id: idSchema });

function projectOf(req: Request): number {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(idParams, req.params);
  requireProject(user, projectId);
  if (!one('SELECT id FROM projects WHERE id = ?', projectId)) throw new HttpError(404, 'project not found');
  return projectId;
}

function docOf(req: Request): docs.Doc {
  const user = (req as AuthedRequest).user;
  const { id: docId } = parseParams(idParams, req.params);
  const doc = docs.get(docId);
  if (!doc) throw new HttpError(404, 'document not found');
  requireProject(user, doc.project_id);
  return doc;
}

function uploadHeaders(req: Request): { filename: string; mediaType: string } {
  const filename = String(req.header('x-filename') ?? 'file');
  const declared = String(req.header('content-type') ?? '')
    .split(';')[0]
    .trim();
  return { filename, mediaType: attachments.resolveMediaType(declared, filename) };
}

docsRouter.get('/projects/:id/docs', (req, res) => {
  const projectId = projectOf(req);
  const list: Doc[] = docs.list(projectId);
  res.json({ docs: list });
});

// A markdown note written in the app. docs.createNote (and the cleanTitle/
// cleanDescription it calls) own the "what is a valid title" checks and their
// wording - the schema here only settles the shape of the body, and stays as
// permissive as those checks are (a numeric title, say, is cleaned there too).
const noteCreateBody = z.object({
  title: z.unknown().optional(),
  description: z.unknown().optional(),
  content: z.unknown().optional(),
  // 'reference' or 'plan'. docs.asDocKind owns the vocabulary and reads anything
  // else as reference, so the schema only settles that a value was sent.
  kind: z.unknown().optional(),
  // Brand documents only; docs.partFor owns the rule and its wording.
  part: z.unknown().optional(),
});

docsRouter.post('/projects/:id/docs', (req, res) => {
  const projectId = projectOf(req);
  const user = (req as AuthedRequest).user;
  const body = parseBody(noteCreateBody, req.body);
  const doc = docs.createNote(projectId, {
    title: body.title as string,
    description: body.description as string | undefined,
    // createNote itself does String(content ?? ''), the same as here before.
    content: body.content as string,
    userId: user.id,
    kind: body.kind,
    part: body.part,
  });
  emitState({ project_id: projectId });
  const payload: Doc = doc;
  res.json(payload);
});

const uploadQuery = z.object({
  title: trimmedString().optional(),
  description: trimmedString().optional(),
  kind: trimmedString().optional(),
  part: trimmedString().optional(),
});

// A brand kit's audio and video can be far larger than the in-memory parser
// allows, so they stream to a temp file while hashed (routes/streamUpload.ts) and
// docs.createFromFile moves them into place. Every other upload falls through to
// the in-memory route below. A failed stream leaves no temp file and no document.
docsRouter.post(
  '/projects/:id/docs/upload',
  (req: Request, _res: Response, next: NextFunction) => {
    const { mediaType } = uploadHeaders(req);
    next(attachments.isMedia(mediaType) && parseQuery(uploadQuery, req.query).kind === 'brand' ? undefined : 'route');
  },
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const projectId = projectOf(req);
      const user = (req as AuthedRequest).user;
      const { filename, mediaType } = uploadHeaders(req);
      const { title, description, kind, part } = parseQuery(uploadQuery, req.query);
      if (!attachments.isAllowed(mediaType)) {
        throw new HttpError(400, `${mediaType} cannot be a document`);
      }
      const { file, sha256 } = await streamBodyToTemp(
        req,
        res,
        docs.docCap('brand', mediaType),
        docs.docCapMessage('brand', mediaType),
      );
      const doc = docs.createFromFile(projectId, {
        tempPath: file,
        sha256,
        title: title || filename.replace(/\.[A-Za-z0-9]{1,8}$/, ''),
        description,
        filename,
        mediaType,
        userId: user.id,
        kind,
        part,
      });
      emitState({ project_id: projectId });
      res.json(doc);
    } catch (err) {
      if (req.aborted || res.headersSent) return;
      next(err);
    }
  },
);

docsRouter.post(
  '/projects/:id/docs/upload',
  rawBody(attachments.MAX_BYTES, attachments.uploadLimitMessage()),
  (req, res) => {
    const projectId = projectOf(req);
    const user = (req as AuthedRequest).user;
    const { filename, mediaType } = uploadHeaders(req);
    const { title, description, kind, part } = parseQuery(uploadQuery, req.query);
    // A missing title falls back to the file's name without its extension, so a
    // drag-and-drop upload needs no form.
    const doc = docs.create(projectId, {
      title: title || filename.replace(/\.[A-Za-z0-9]{1,8}$/, ''),
      description: description || '',
      data: req.body as Buffer,
      filename,
      mediaType,
      userId: user.id,
      kind,
      part,
    });
    emitState({ project_id: projectId });
    res.json(doc);
  },
);

// The project's brand notes document, created from the template the first time.
docsRouter.post('/projects/:id/docs/brand-notes', (req, res) => {
  const projectId = projectOf(req);
  const user = (req as AuthedRequest).user;
  const doc: Doc = docs.createBrandNotes(projectId, user.id);
  emitState({ project_id: projectId });
  res.json(doc);
});

docsRouter.get('/docs/:id', (req, res) => {
  const doc = docOf(req);
  const payload: DocDetail = doc.editable ? { ...doc, content: docs.readText(doc) } : doc;
  res.json(payload);
});

// docs.update owns each field's own checks (a slug's shape, a title's length,
// that only an editable document's content can change in place) and their
// wording - the schema only settles that a patch is an object of these keys.
const docPatchBody = z.object({
  title: z.unknown().optional(),
  description: z.unknown().optional(),
  slug: z.unknown().optional(),
  content: z.unknown().optional(),
  kind: z.unknown().optional(),
  part: z.unknown().optional(),
});

docsRouter.put('/docs/:id', (req, res) => {
  const doc = docOf(req);
  const user = (req as AuthedRequest).user;
  const body = parseBody(docPatchBody, req.body);
  const updated = docs.update(doc.id, body, user.id);
  emitState({ project_id: doc.project_id });
  res.json(updated);
});

docsRouter.put('/docs/:id/file', rawBody(attachments.MAX_BYTES, attachments.uploadLimitMessage()), (req, res) => {
  const doc = docOf(req);
  const user = (req as AuthedRequest).user;
  const { filename, mediaType } = uploadHeaders(req);
  const updated = docs.replaceFile(doc.id, { data: req.body as Buffer, filename, mediaType, userId: user.id });
  emitState({ project_id: doc.project_id });
  res.json(updated);
});

// "Break down into tasks" on a plan row (docs/workflow-simplification-plan.md,
// Phase 4). Nothing is created here: the service runs a breakdown turn and hands
// back a proposal the person reviews, exactly like the whiteboard's own button.
// Addressed by project as well as by document so a plan can never be broken down
// through a project the person merely happens to be a member of.
const docBreakdownParams = z.object({ projectId: idSchema, docId: idSchema });

docsRouter.post('/projects/:projectId/docs/:docId/breakdown', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId, docId } = parseParams(docBreakdownParams, req.params);
  requireProject(user, projectId);
  docs.forProjectOrThrow(docId, projectId);
  const payload: DocBreakdownResult = await breakdownFromDoc(docId, user.id);
  res.json(payload);
});

docsRouter.delete('/docs/:id', (req, res) => {
  const doc = docOf(req);
  docs.remove(doc.id);
  emitState({ project_id: doc.project_id });
  res.json({ ok: true });
});
