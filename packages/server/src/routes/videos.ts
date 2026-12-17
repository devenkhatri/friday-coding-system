import { Router } from 'express';
import { requireProject, type AuthedRequest } from '../auth.js';
import * as videos from '../services/videos.js';
import { id as idSchema, nonEmptyString, parseBody, parseParams, trimmedString, z } from '../validate.js';
import type { VideoCard, VideoCreated } from '@friday/shared';

export const videosRouter = Router();

const projectParams = z.object({ projectId: idSchema });
const createBody = z.object({
  text: nonEmptyString(20000),
  attachment_bucket: trimmedString(200).nullish(),
});

videosRouter.post('/projects/:projectId/videos', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const body = parseBody(createBody, req.body);
  const created: VideoCreated = await videos.createAndStart(
    projectId,
    user.id,
    body.text,
    body.attachment_bucket ?? null,
  );
  res.json(created);
});

videosRouter.get('/projects/:projectId/videos', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { projectId } = parseParams(projectParams, req.params);
  requireProject(user, projectId);
  const list: VideoCard[] = videos.cards(projectId);
  res.json(list);
});
