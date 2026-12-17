import { Router } from 'express';
import { requireInstanceAdmin } from '../auth.js';
import { refreshDoctor } from '../services/doctor.js';
import { readIdentity, writeIdentity } from '../services/gitIdentity.js';
import {
  activeJob,
  cancelJob,
  currentPlatform,
  getJob,
  sendInput,
  startStep,
  stepInfos,
} from '../services/setup/index.js';
import { HttpError } from '../util.js';
import { enumOf, nonEmptyString, parseBody, parseParams, trimmedString, z } from '../validate.js';
import type { GitIdentity, SetupOverview, SetupStepId } from '@friday/shared';

export const setupRouter = Router();

// ---------- request shapes ----------

const STEP_IDS: readonly SetupStepId[] = [
  'install-git',
  'install-claude',
  'install-gh',
  'install-browser',
  'video_render',
  'sign-in-claude',
  'sign-in-github',
  'update-claude',
];
const setupStepParams = z.object({ step: enumOf(STEP_IDS) });
const jobIdParams = z.object({ id: nonEmptyString() });
const inputBody = z.object({ text: nonEmptyString() });
// gitIdentity.writeIdentity owns the "name/email must not be empty" check, so this
// only trims - the 400 for a blank field comes from the service, not here.
const gitIdentityBody = z.object({ name: trimmedString(), email: trimmedString() });

// ---------- routes ----------

setupRouter.get('/setup', requireInstanceAdmin, (req, res) => {
  const overview: SetupOverview = {
    platform: currentPlatform(),
    steps: stepInfos(),
    active: activeJob(),
    git_identity: readIdentity(),
  };
  res.json(overview);
});

setupRouter.post('/setup/steps/:step', requireInstanceAdmin, (req, res) => {
  const { step } = parseParams(setupStepParams, req.params);
  res.json(startStep(step));
});

setupRouter.get('/setup/jobs/:id', requireInstanceAdmin, (req, res) => {
  const { id } = parseParams(jobIdParams, req.params);
  const job = getJob(id);
  if (!job) throw new HttpError(404, 'job not found');
  res.json(job);
});

setupRouter.post('/setup/jobs/:id/input', requireInstanceAdmin, (req, res) => {
  const { id } = parseParams(jobIdParams, req.params);
  const { text } = parseBody(inputBody, req.body);
  sendInput(id, text);
  res.json({ ok: true });
});

setupRouter.post('/setup/jobs/:id/cancel', requireInstanceAdmin, (req, res) => {
  const { id } = parseParams(jobIdParams, req.params);
  res.json(cancelJob(id));
});

setupRouter.put('/setup/git-identity', requireInstanceAdmin, (req, res) => {
  const body = parseBody(gitIdentityBody, req.body);
  const identity: GitIdentity = writeIdentity(body);
  refreshDoctor();
  res.json(identity);
});
