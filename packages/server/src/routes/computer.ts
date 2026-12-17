import { Router, type NextFunction, type Request, type Response } from 'express';
import type { AssistantJobDetail, ComputerSettings, ComputerStatus, ComputerStopResult } from '@friday/shared';
import type { AssistantJobRow } from '../db/rows.js';
import { requireProject, type AuthedRequest } from '../auth.js';
import * as computer from '../services/computer/index.js';
import { HttpError } from '../util.js';
import {
  id as idSchema,
  enumOf,
  nonEmptyString,
  optionalId,
  parseBody,
  parseParams,
  parseQuery,
  trimmedString,
  z,
} from '../validate.js';

// The stop for the assistant's computer use (docs/cognitive-architecture-plan.md,
// "The stop"). Two routers: the public one mounts before requireAuth so the
// desktop shell's global hotkey can stop with the stop token alone (it may have
// no session); a request without a valid token falls through to the session
// router, where any signed-in user may stop - a stop is always safe.

export const computerPublicRouter = Router();
export const computerRouter = Router();

const stopBody = z.object({ reason: trimmedString(200).optional() });

function stop(req: Request, res: Response): void {
  const { reason } = parseBody(stopBody, req.body ?? {});
  const result = computer.halt(reason || 'stop requested');
  const body: ComputerStopResult = { ok: true, jobs: result.jobs };
  res.json(body);
}

computerPublicRouter.post('/computer/stop', (req: Request, res: Response, next: NextFunction) => {
  if (!computer.verifyStopToken(req.get('x-friday-stop-token'))) return next();
  stop(req, res);
});

computerRouter.post('/computer/stop', stop);

// The MCP shim's two calls, authenticated by the job's token and by nothing else:
// these paths exist only here, so a missing or unknown token is a 401, never a fall-through.
function tokenJob(req: Request): AssistantJobRow {
  const job = computer.jobByToken(req.get('x-friday-job-token'));
  if (!job) throw new HttpError(401, 'job token required');
  return job;
}

const callBody = z.object({ name: nonEmptyString(80), arguments: z.record(z.string(), z.unknown()).default({}) });

computerPublicRouter.get('/computer/tools', (req: Request, res: Response) => {
  tokenJob(req);
  res.json(computer.toolListing());
});

computerPublicRouter.post('/computer/call', async (req: Request, res: Response) => {
  const job = tokenJob(req);
  const body = parseBody(callBody, req.body);
  res.json(await computer.callTool(job, body.name, body.arguments));
});

computerRouter.post('/computer/resume', (_req: Request, res: Response) => {
  computer.clear();
  res.json({ ok: true });
});

computerRouter.get('/computer/status', (_req: Request, res: Response) => {
  const body: ComputerStatus = { halted: computer.halted() };
  res.json(body);
});

const settingsBody = z.object({ policy: z.object({ medium: enumOf(['auto', 'ask'] as const) }) });

computerRouter.get('/computer/settings', (req: Request, res: Response) => {
  const body: ComputerSettings = { policy: computer.policyFor((req as AuthedRequest).user.id) };
  res.json(body);
});

computerRouter.put('/computer/settings', (req: Request, res: Response) => {
  const body = parseBody(settingsBody, req.body);
  const out: ComputerSettings = { policy: computer.setPolicy((req as AuthedRequest).user.id, body.policy) };
  res.json(out);
});

// ---------- operator jobs ----------

const jobParams = z.object({ id: idSchema });
const startBody = z.object({ goal: nonEmptyString(4000), project_id: optionalId });
const listQuery = z.object({ limit: z.coerce.number().int().min(1).max(100).optional() });
const sayBody = z.object({ text: nonEmptyString(2000) });
const decideBody = z.object({ confirmation_id: idSchema });

// A job is its owner's; an instance owner or admin may also look at it and stop it.
function ownedJob(req: Request): { user: AuthedRequest['user']; jobId: number } {
  const user = (req as AuthedRequest).user;
  const { id: jobId } = parseParams(jobParams, req.params);
  const job = computer.getJob(jobId);
  if (!job) throw new HttpError(404, 'job not found');
  if (job.user_id !== user.id && user.role !== 'owner' && user.role !== 'admin') {
    throw new HttpError(403, 'not your job');
  }
  return { user, jobId };
}

computerRouter.post('/computer/jobs', (req: Request, res: Response) => {
  const user = (req as AuthedRequest).user;
  const body = parseBody(startBody, req.body);
  if (body.project_id !== null) requireProject(user, body.project_id);
  const job = computer.startJob(user, body.goal, { projectId: body.project_id });
  res.status(201).json({ job });
});

computerRouter.get('/computer/jobs', (req: Request, res: Response) => {
  const user = (req as AuthedRequest).user;
  const { limit } = parseQuery(listQuery, req.query);
  res.json({ jobs: computer.listJobs(user.id, limit) });
});

computerRouter.get('/computer/jobs/:id', (req: Request, res: Response) => {
  const { jobId } = ownedJob(req);
  const detail: AssistantJobDetail = computer.jobDetail(jobId)!;
  res.json(detail);
});

computerRouter.post('/computer/jobs/:id/confirm', (req: Request, res: Response) => {
  const user = (req as AuthedRequest).user;
  const { id: jobId } = parseParams(jobParams, req.params);
  const body = parseBody(decideBody, req.body);
  res.json({ job: computer.confirm(jobId, body.confirmation_id, user) });
});

computerRouter.post('/computer/jobs/:id/deny', (req: Request, res: Response) => {
  const user = (req as AuthedRequest).user;
  const { id: jobId } = parseParams(jobParams, req.params);
  const body = parseBody(decideBody, req.body);
  res.json({ job: computer.deny(jobId, body.confirmation_id, user) });
});

computerRouter.post('/computer/jobs/:id/stop', (req: Request, res: Response) => {
  const { jobId } = ownedJob(req);
  res.json({ job: computer.stopJob(jobId) });
});

computerRouter.post('/computer/jobs/:id/say', (req: Request, res: Response) => {
  const user = (req as AuthedRequest).user;
  const { id: jobId } = parseParams(jobParams, req.params);
  const body = parseBody(sayBody, req.body);
  res.json({ job: computer.say(jobId, user, body.text) });
});
