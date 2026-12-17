import { Router } from 'express';
import { requireProject, type AuthedRequest } from '../auth.js';
import * as plan from '../services/planMode.js';
import { breakdownFromTicket } from '../services/planBreakdownFromTicket.js';
import { id as idSchema, nonEmptyString, parseBody, parseParams, z } from '../validate.js';
import type { BreakdownResult, PlanSession, PlanSessionDetail, RunEvent, TicketBreakdownResult } from '@friday/shared';

export const planModeRouter = Router();

// ---------- request shapes ----------
//
// plan.createSession and plan.updateSession own what a model or effort level is
// and say so in their own words - a bad value there is a 400 from the service,
// not the schema. The schemas here only settle that each field, if sent, is a
// string.

const idParams = z.object({ id: idSchema });

const sessionSettingsBody = z.object({
  name: z.string().optional(),
  model: z.string().optional(),
  effort: z.string().optional(),
});

// plan.sendMessage owns the "say something" check and its wording.
const textBody = z.object({ text: z.string().default('') });

function authedSession(user: AuthedRequest['user'], sessionId: number) {
  const s = plan.getSessionOrThrow(sessionId);
  requireProject(user, s.project_id);
  return s;
}

planModeRouter.get('/projects/:id/plan/sessions', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(idParams, req.params);
  requireProject(user, projectId);
  // The list endpoint never reports whether a session is live - only
  // getSessionDetail below asks liveSession about a specific one.
  const payload: Omit<PlanSession, 'live'>[] = plan.listSessions(projectId);
  res.json(payload);
});

planModeRouter.post('/projects/:id/plan/sessions', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(idParams, req.params);
  requireProject(user, projectId);
  const body = parseBody(sessionSettingsBody, req.body);
  const payload: PlanSession = plan.createSession(projectId, user.id, body);
  res.json(payload);
});

planModeRouter.get('/plan/sessions/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: sessionId } = parseParams(idParams, req.params);
  const s = authedSession(user, sessionId);
  const payload: PlanSessionDetail = plan.getSessionDetail(s.id);
  res.json(payload);
});

planModeRouter.patch('/plan/sessions/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: sessionId } = parseParams(idParams, req.params);
  const s = authedSession(user, sessionId);
  const body = parseBody(sessionSettingsBody, req.body);
  plan.updateSession(s.id, body);
  res.json({ ok: true });
});

planModeRouter.delete('/plan/sessions/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: sessionId } = parseParams(idParams, req.params);
  const s = authedSession(user, sessionId);
  plan.deleteSession(s.id);
  res.json({ ok: true });
});

planModeRouter.get('/plan/sessions/:id/events', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: sessionId } = parseParams(idParams, req.params);
  const s = authedSession(user, sessionId);
  const payload = plan.readEvents(s.id) as RunEvent[];
  res.json(payload);
});

planModeRouter.post('/plan/sessions/:id/messages', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: sessionId } = parseParams(idParams, req.params);
  const s = authedSession(user, sessionId);
  const { text } = parseBody(textBody, req.body);
  plan.sendMessage(s.id, text);
  res.json({ ok: true });
});

planModeRouter.post('/plan/sessions/:id/cancel', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: sessionId } = parseParams(idParams, req.params);
  const s = authedSession(user, sessionId);
  plan.cancelMessage(s.id);
  res.json({ ok: true });
});

// Proposes board tickets back to the client. Writes nothing: the human reviews the
// list and the tickets they keep are created through the normal task endpoint.
planModeRouter.post('/plan/sessions/:id/breakdown', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: sessionId } = parseParams(idParams, req.params);
  const s = authedSession(user, sessionId);
  const payload: BreakdownResult = await plan.breakdown(s.id);
  res.json(payload);
});

// "Develop as a feature" on a drafted ticket (docs/autopilot-plan.md, Chunk G1):
// the same proposal a plan document's Break down gives, with the ticket as the
// plan. Writes nothing to the board; the review dialog does.
const ticketBody = z.object({ title: nonEmptyString(), description: z.string().default('') });

planModeRouter.post('/projects/:id/plan/from-ticket', async (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(idParams, req.params);
  requireProject(user, projectId);
  const body = parseBody(ticketBody, req.body);
  const payload: TicketBreakdownResult = await breakdownFromTicket(projectId, user.id, body);
  res.json(payload);
});
