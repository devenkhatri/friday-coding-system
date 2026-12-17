import { Router } from 'express';
import type { AssistantGoal, AssistantMemory, Skill, SkillProposal, SkillVersion } from '@friday/shared';
import type { AuthedRequest } from '../auth.js';
import * as assistantMemory from '../services/assistantMemory.js';
import * as goals from '../services/goals.js';
import * as skills from '../services/skills.js';
import { enumOf, id, nonEmptyString, optionalDate, parseBody, parseParams, trimmedString, z } from '../validate.js';

export const memoriesRouter = Router();

const createBody = z.object({
  text: nonEmptyString(1000),
  kind: enumOf(assistantMemory.KINDS).optional(),
});

const idParams = z.object({ id });

memoriesRouter.get('/assistant/memories', (req, res) => {
  const { user } = req as AuthedRequest;
  const body: { memories: AssistantMemory[] } = { memories: assistantMemory.list(user.id, true) };
  res.json(body);
});

memoriesRouter.post('/assistant/memories', (req, res) => {
  const { user } = req as AuthedRequest;
  const body = parseBody(createBody, req.body);
  const out: { memory: AssistantMemory } = { memory: assistantMemory.remember(user.id, body.text, body.kind) };
  res.json(out);
});

memoriesRouter.delete('/assistant/memories/:id', (req, res) => {
  const { user } = req as AuthedRequest;
  const params = parseParams(idParams, req.params);
  const out: { memory: AssistantMemory } = { memory: assistantMemory.forget(user.id, params.id) };
  res.json(out);
});

// ---------- goals ----------

const priority = z.number().int().min(1).max(4);

const createGoalBody = z.object({
  title: nonEmptyString(400),
  priority: priority.optional(),
  deadline: optionalDate,
  next_action: trimmedString(400).optional(),
  notes: trimmedString(2000).optional(),
});

// A PATCH leaves an absent field alone; optionalDate alone would read it as null and clear the deadline.
const patchDate = z
  .union([z.null(), z.literal(''), z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'must be a date (YYYY-MM-DD)')])
  .transform(v => v || null)
  .optional();

const patchGoalBody = z.object({
  title: nonEmptyString(400).optional(),
  priority: priority.optional(),
  deadline: patchDate,
  next_action: trimmedString(400).optional(),
  notes: trimmedString(2000).optional(),
  status: enumOf(goals.STATUSES).optional(),
});

memoriesRouter.get('/assistant/goals', (req, res) => {
  const { user } = req as AuthedRequest;
  const body: { goals: AssistantGoal[] } = { goals: goals.list(user.id, true) };
  res.json(body);
});

memoriesRouter.post('/assistant/goals', (req, res) => {
  const { user } = req as AuthedRequest;
  const out: { goal: AssistantGoal } = { goal: goals.create(user.id, parseBody(createGoalBody, req.body)) };
  res.json(out);
});

memoriesRouter.patch('/assistant/goals/:id', (req, res) => {
  const { user } = req as AuthedRequest;
  const params = parseParams(idParams, req.params);
  const out: { goal: AssistantGoal } = {
    goal: goals.update(user.id, params.id, parseBody(patchGoalBody, req.body)),
  };
  res.json(out);
});

// ---------- skills ----------

const versionParams = z.object({ id, versionId: id });

const patchSkillBody = z.object({
  name: nonEmptyString(120).optional(),
  description: trimmedString(300).optional(),
  keywords: z.array(trimmedString(40)).max(12).optional(),
  body: nonEmptyString(8000).optional(),
  status: enumOf(['active', 'retired'] as const).optional(),
});

const settingsBody = z.object({ auto_accept: z.boolean() });

memoriesRouter.get('/assistant/skills', (req, res) => {
  const { user } = req as AuthedRequest;
  const body: { skills: Skill[]; proposals: SkillProposal[] } = {
    skills: skills.list(user.id, { includeRetired: true }),
    proposals: skills.proposals(user.id),
  };
  res.json(body);
});

memoriesRouter.get('/assistant/skills/settings', (req, res) => {
  const { user } = req as AuthedRequest;
  res.json({ auto_accept: skills.autoAccept(user.id) });
});

memoriesRouter.put('/assistant/skills/settings', (req, res) => {
  const { user } = req as AuthedRequest;
  const body = parseBody(settingsBody, req.body);
  skills.setAutoAccept(user.id, body.auto_accept);
  res.json({ auto_accept: skills.autoAccept(user.id) });
});

memoriesRouter.get('/assistant/skills/:id/versions', (req, res) => {
  const { user } = req as AuthedRequest;
  const params = parseParams(idParams, req.params);
  const body: { versions: SkillVersion[] } = { versions: skills.versions(user.id, params.id) };
  res.json(body);
});

memoriesRouter.post('/assistant/skills/:id/versions/:versionId/accept', (req, res) => {
  const { user } = req as AuthedRequest;
  const params = parseParams(versionParams, req.params);
  const out: { skill: Skill } = { skill: skills.accept(user.id, params.versionId, params.id) };
  res.json(out);
});

memoriesRouter.post('/assistant/skills/:id/versions/:versionId/reject', (req, res) => {
  const { user } = req as AuthedRequest;
  const params = parseParams(versionParams, req.params);
  skills.reject(user.id, params.versionId, params.id);
  res.json({ ok: true });
});

memoriesRouter.patch('/assistant/skills/:id', (req, res) => {
  const { user } = req as AuthedRequest;
  const params = parseParams(idParams, req.params);
  const out: { skill: Skill } = { skill: skills.edit(user.id, params.id, parseBody(patchSkillBody, req.body)) };
  res.json(out);
});
