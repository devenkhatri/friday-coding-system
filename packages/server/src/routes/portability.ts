import { Router, type Response } from 'express';
import { rawBody } from './streamUpload.js';
import { one } from '../db.js';
import { requireProject, type AuthedRequest } from '../auth.js';
import * as portability from '../services/portability.js';
import { HttpError } from '../util.js';
import {
  id as idSchema,
  optionalId,
  enumOf,
  nonEmptyString,
  parseBody,
  parseParams,
  parseQuery,
  trimmedString,
  z,
} from '../validate.js';
import { emitState } from '../sse.js';
import type { TaskRow } from '../db/rows.js';
import type { TaskImportPreview, TaskImportSuggestion, ProjectImportPreview, ImportUpload } from '@friday/shared';

export const portabilityRouter = Router();

// A file is uploaded once: POST /api/imports takes it as the raw request body,
// parses it exactly once, and stages it under a token that the preview and
// confirm routes below refer to instead of re-sending or re-parsing it. Only
// this one route needs a body bigger than the 2 MB the rest of the API is
// capped at, so the raw parser (and its limit, derived from the export cap in
// services/portability/limits.ts) is scoped to it alone,
// the same way attachments.ts scopes its own upload.

const taskParams = z.object({ id: idSchema });
const projectParams = z.object({ id: idSchema });
const exportQuery = z.object({ tasks: enumOf(['all', 'open', 'done', 'none']).optional() });

const importsQuery = z.object({ project_id: optionalId });
const previewQuery = z.object({ token: nonEmptyString() });
const taskImportBody = z.object({
  token: nonEmptyString(),
  repos: z.array(z.object({ name: trimmedString(), repo_id: optionalId })).optional(),
  workflow_id: optionalId,
  skip_if_imported: z.boolean().optional(),
});
const projectImportBody = z.object({
  token: nonEmptyString(),
  name: trimmedString().optional(),
  root_path: trimmedString().optional(),
});

// Export and import, for moving a ticket or a whole project between Fridays.
// Downloads are named for what they are so a folder of them stays readable.

const asDownload = (res: Response, filename: string, payload: unknown): void => {
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(JSON.stringify(payload, null, 2));
};

portabilityRouter.get('/tasks/:id/export', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id } = parseParams(taskParams, req.params);
  const task = one<Pick<TaskRow, 'project_id'>>('SELECT project_id FROM tasks WHERE id = ?', id);
  if (!task) throw new HttpError(404, 'task not found');
  requireProject(user, task.project_id);
  const { payload, filename } = portability.exportTask(id);
  asDownload(res, filename, payload);
});

portabilityRouter.get('/projects/:id/export', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId, { admin: true });
  const { tasks } = parseQuery(exportQuery, req.query);
  const { payload, filename } = portability.exportProject(projectId, { tasks });
  asDownload(res, filename, payload);
});

// Stages the raw upload, sight unseen, and hands back a token in place of it.
// A task bundle carries a preview only when the caller already knows which
// project it is headed for (?project_id=, membership checked here); otherwise
// the confirm-dialog's own preview route below fills it in once a project is
// chosen. A project bundle always previews here - creating a project needs no
// project of its own to be a member of.
portabilityRouter.post(
  '/imports',
  rawBody(portability.IMPORT_MAX_BYTES, portability.importLimitMessage()),
  (req, res) => {
    const user = (req as AuthedRequest).user;
    if (!Buffer.isBuffer(req.body)) throw new HttpError(400, 'a file is required');
    const { project_id: projectId } = parseQuery(importsQuery, req.query);
    const staged = portability.stage(req.body, user.id);

    let summary: TaskImportPreview | ProjectImportPreview | null = null;
    if (staged.kind === 'project') {
      summary = portability.describeProjectImport(staged.payload);
    } else if (projectId != null) {
      requireProject(user, projectId);
      summary = portability.describeTaskImport(projectId, staged.payload);
    }

    const body: ImportUpload = { token: staged.token, kind: staged.kind, summary };
    res.json(body);
  },
);

// What an import would create, and Friday's best guess at which repo and workflow
// it means here. Nothing is written; the answer feeds the confirm dialog.
portabilityRouter.get('/projects/:id/tasks/import/preview', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const { token } = parseQuery(previewQuery, req.query);
  const payload = portability.read(token, user.id);
  const body: { summary: TaskImportPreview; suggested: TaskImportSuggestion } = {
    summary: portability.describeTaskImport(projectId, payload),
    suggested: portability.suggestMapping(projectId, payload),
  };
  res.json(body);
});

portabilityRouter.post('/projects/:id/tasks/import', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId, { admin: true });
  const body = parseBody(taskImportBody, req.body);
  const payload = portability.read(body.token, user.id);
  const result = portability.importTask(
    projectId,
    payload,
    { repos: body.repos, workflow_id: body.workflow_id, skip_if_imported: body.skip_if_imported },
    user.id,
  );
  portability.discard(body.token, user.id);
  emitState({ project_id: projectId, task_id: result.task_id });
  res.json(result);
});

portabilityRouter.post('/projects/import', (req, res) => {
  const user = (req as AuthedRequest).user;
  const body = parseBody(projectImportBody, req.body);
  const payload = portability.read(body.token, user.id);
  const result = portability.importProject(payload, user.id, {
    name: body.name || undefined,
    rootPath: body.root_path || null,
  });
  portability.discard(body.token, user.id);
  emitState({ project_id: result.project_id });
  res.json(result);
});
