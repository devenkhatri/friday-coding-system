import { Router, type NextFunction, type Request, type Response } from 'express';
import {
  MEDIA_ASPECTS,
  MEDIA_CAPABILITIES,
  MEDIA_PROVIDERS,
  type MediaErrorBody,
  type MediaPending,
  type MediaResult,
} from '@friday/shared';
import * as media from '../services/media.js';
import { HttpError, errorMessage } from '../util.js';
import { enumOf, id as idSchema, nonEmptyString, parseBody, parseParams, trimmedString, z } from '../validate.js';

// The media seam's HTTP side (docs/video-plan.md, Sub-project 4): what a
// stage's friday-media shim calls. Mounted before requireAuth - a stage has no
// session - and authenticated by the run token alone, against a video run that
// is still running. Every failure answers with a MediaErrorBody.

export const mediaRouter = Router();

const common = {
  out: nonEmptyString(1000),
  scene: trimmedString(80).nullish(),
  stage_id: trimmedString(80).nullish(),
  provider: enumOf(MEDIA_PROVIDERS).nullish(),
  model: trimmedString(120).nullish(),
};
const seconds = z.coerce.number().positive().max(600);

const bodies = {
  clip: z.object({
    ...common,
    prompt: nonEmptyString(4000),
    seconds,
    aspect: enumOf(MEDIA_ASPECTS),
    resolution: trimmedString(20).nullish(),
    image: trimmedString(1000).nullish(),
  }),
  still: z.object({ ...common, prompt: nonEmptyString(4000), aspect: enumOf(MEDIA_ASPECTS) }),
  voice: z.object({ ...common, text: nonEmptyString(20000), voice: trimmedString(120).nullish() }),
  music: z.object({ ...common, prompt: nonEmptyString(4000), seconds, sound_effect: z.boolean().optional() }),
};

const kindParams = z.object({ kind: enumOf(MEDIA_CAPABILITIES) });
const jobParams = z.object({ jobId: idSchema });

function parseAsk(kind: keyof typeof bodies, body: unknown): media.MediaAsk {
  switch (kind) {
    case 'clip':
      return { kind, req: parseBody(bodies.clip, body) };
    case 'still':
      return { kind, req: parseBody(bodies.still, body) };
    case 'voice':
      return { kind, req: parseBody(bodies.voice, body) };
    case 'music':
      return { kind, req: parseBody(bodies.music, body) };
  }
}

function send(res: Response, answer: MediaResult | MediaPending): void {
  res.status('file' in answer ? 200 : 202).json(answer);
}

mediaRouter.post('/media/:kind', async (req, res) => {
  const run = media.runForToken(req.get('authorization'));
  const { kind } = parseParams(kindParams, req.params);
  const ask = parseAsk(kind, req.body);
  const fields = parseBody(z.object(common), req.body);
  send(res, await media.generate(run, ask, fields));
});

mediaRouter.get('/media/jobs/:jobId', async (req, res) => {
  const run = media.runForToken(req.get('authorization'));
  const { jobId } = parseParams(jobParams, req.params);
  send(res, await media.jobAnswer(run, jobId));
});

// Only errors raised above reach this: the shim always gets a code to act on,
// and a message with any provider key scrubbed out of it.
mediaRouter.use('/media', (err: unknown, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) return next(err);
  const code: MediaErrorBody['code'] =
    err instanceof media.MediaError
      ? err.code
      : err instanceof HttpError && err.status === 401
        ? 'unauthorized'
        : 'bad_request';
  const status = err instanceof HttpError ? err.status : 400;
  const body: MediaErrorBody = { error: media.scrubKeys(errorMessage(err) || 'unexpected error'), code };
  res.status(status).json(body);
});
