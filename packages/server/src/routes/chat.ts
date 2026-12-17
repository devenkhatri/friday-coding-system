import { Router } from 'express';
import { requireProject, type AuthedRequest } from '../auth.js';
import * as chat from '../services/chat.js';
import { id as idSchema, parseBody, parseParams, z } from '../validate.js';
import type { ChatSession, ChatSessionDetail, RunEvent } from '@friday/shared';

export const chatRouter = Router();

// ---------- request shapes ----------
//
// chat.createSession and chat.updateSession own what a model, permission mode or
// effort level is and say so in their own words (isKnownModel, PERMISSION_MODES,
// knownEffort) - a bad value there is a 400 from the service, not the schema. The
// schemas here only settle that each field, if sent, is a string.

const idParams = z.object({ id: idSchema });
const queueParams = idParams.extend({ queueId: idSchema });

const sessionSettingsBody = z.object({
  name: z.string().optional(),
  model: z.string().optional(),
  permission_mode: z.string().optional(),
  effort: z.string().optional(),
});

// chat.sendMessage/redirectMessage own the "say something" check and its wording.
const textBody = z.object({ text: z.string().default('') });

function authedSession(user: AuthedRequest['user'], sessionId: number) {
  const s = chat.getSessionOrThrow(sessionId);
  requireProject(user, s.project_id);
  return s;
}

chatRouter.get('/projects/:id/chat/sessions', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(idParams, req.params);
  requireProject(user, projectId);
  const payload: ChatSession[] = chat.listSessions(projectId);
  res.json(payload);
});

chatRouter.post('/projects/:id/chat/sessions', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: projectId } = parseParams(idParams, req.params);
  requireProject(user, projectId);
  const body = parseBody(sessionSettingsBody, req.body);
  const payload: ChatSession = chat.createSession(projectId, user.id, body);
  res.json(payload);
});

chatRouter.get('/chat/sessions/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: sessionId } = parseParams(idParams, req.params);
  const s = authedSession(user, sessionId);
  const payload: ChatSessionDetail = chat.getSessionDetail(s.id);
  res.json(payload);
});

chatRouter.patch('/chat/sessions/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: sessionId } = parseParams(idParams, req.params);
  const s = authedSession(user, sessionId);
  const body = parseBody(sessionSettingsBody, req.body);
  chat.updateSession(s.id, body);
  res.json({ ok: true });
});

chatRouter.delete('/chat/sessions/:id', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: sessionId } = parseParams(idParams, req.params);
  const s = authedSession(user, sessionId);
  chat.deleteSession(s.id);
  res.json({ ok: true });
});

chatRouter.get('/chat/sessions/:id/events', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: sessionId } = parseParams(idParams, req.params);
  const s = authedSession(user, sessionId);
  // Every line the agent writes carries a `type`; the reader keeps the rest loose.
  const payload = chat.readEvents(s.id) as RunEvent[];
  res.json(payload);
});

chatRouter.post('/chat/sessions/:id/messages', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: sessionId } = parseParams(idParams, req.params);
  const s = authedSession(user, sessionId);
  const { text } = parseBody(textBody, req.body);
  res.json({ ok: true, ...chat.sendMessage(s.id, text) });
});

chatRouter.delete('/chat/sessions/:id/queue/:queueId', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: sessionId, queueId } = parseParams(queueParams, req.params);
  const s = authedSession(user, sessionId);
  chat.removeQueued(s.id, queueId);
  res.json({ ok: true });
});

chatRouter.post('/chat/sessions/:id/cancel', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: sessionId } = parseParams(idParams, req.params);
  const s = authedSession(user, sessionId);
  chat.cancelMessage(s.id);
  res.json({ ok: true });
});

chatRouter.post('/chat/sessions/:id/redirect', (req, res) => {
  const user = (req as AuthedRequest).user;
  const { id: sessionId } = parseParams(idParams, req.params);
  const s = authedSession(user, sessionId);
  const { text } = parseBody(textBody, req.body);
  res.json({ ok: true, ...chat.redirectMessage(s.id, text) });
});
