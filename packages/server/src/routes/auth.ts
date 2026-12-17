import { Router } from 'express';
import type { Request } from 'express';
import crypto from 'node:crypto';
import {
  userCount,
  createUser,
  createSession,
  destroySession,
  userFromRequest,
  verifyPassword,
  hashPassword,
  requireAuth,
  requireInstanceAdmin,
  createInvite,
  getInvite,
  isGoogleConfigured,
  publicUser,
  type AuthedRequest,
} from '../auth.js';
import { one, many, run, update, insert, getSetting } from '../db.js';
import { HttpError } from '../util.js';
import { nonEmptyString, optionalId, parseBody, parseParams, parseQuery, z } from '../validate.js';
import { emitState } from '../sse.js';
import type { ProjectRow, UserRow } from '../db/rows.js';
import type { User } from '@friday/shared';

export const authRouter = Router();

// ---------- request shapes ----------
//
// Every handler below parses its params, query and body through one of these before
// it touches the database. Email format, name presence and password length are
// createUser's/hashPassword's own checks and keep their own wording - the schemas
// here only settle the shape, so a missing field still reaches those checks as ''
// wherever the field was already optional in practice.

// Shared by /setup and /invites/:token/accept: both hand a fresh account's details
// to createUser, which owns the "valid email", "name required" and password-length
// checks. A field left empty here still reaches createUser as '', same as before.
const userCredentialsBody = z.object({
  email: nonEmptyString(),
  name: nonEmptyString(),
  password: z.string().optional(),
});

// Who am I, and what does this instance need? Called on every app boot.
authRouter.get('/bootstrap', (req, res) => {
  const user: User | null = userFromRequest(req) ?? null;
  res.json({ needsSetup: userCount() === 0, user, googleEnabled: isGoogleConfigured() });
});

// First run only: create the owner account and adopt any migrated projects.
authRouter.post('/setup', (req, res) => {
  if (userCount() > 0) throw new HttpError(400, 'setup is already complete');
  const body = parseBody(userCredentialsBody, req.body);
  const user = createUser({ email: body.email, name: body.name, password: body.password, role: 'owner' });
  for (const p of many<Pick<ProjectRow, 'id'>>('SELECT id FROM projects')) {
    update('projects', p.id, { created_by: user.id });
    insert('project_members', { project_id: p.id, user_id: user.id, role: 'admin' });
  }
  createSession(res, user.id);
  emitState(); // instance-wide: every existing project just changed owner
  const payload: User = user;
  res.json({ user: payload });
});

// With the tunnel, the login page can be public: brake brute force per address.
const loginAttempts = new Map<string, { count: number; resetAt: number }>();
function checkLoginRate(ip: string): void {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    loginAttempts.set(ip, { count: 1, resetAt: now + 5 * 60_000 });
    return;
  }
  entry.count++;
  if (entry.count > 10) throw new HttpError(429, 'too many attempts; try again in a few minutes');
}

// Deliberately lenient: a blank or missing field must fail the same generic way a
// wrong one does, never its own "email is required" - that would tell an attacker
// which field to work on.
const loginBody = z.object({
  email: z.string().default(''),
  password: z.string().default(''),
});

authRouter.post('/login', (req, res) => {
  checkLoginRate(req.ip ?? 'unknown');
  const body = parseBody(loginBody, req.body);
  const email = body.email.trim().toLowerCase();
  const row = one<UserRow>('SELECT * FROM users WHERE email = ?', email);
  if (!row || !verifyPassword(body.password, row.password_hash)) {
    throw new HttpError(401, 'invalid email or password');
  }
  loginAttempts.delete(req.ip ?? 'unknown');
  createSession(res, row.id);
  const payload: User = publicUser(row);
  res.json({ user: payload });
});

authRouter.post('/logout', (req, res) => {
  destroySession(req, res);
  res.json({ ok: true });
});

// Same leniency as login: an absent password reaches hashPassword() as '', which
// throws its own "at least 8 characters" rather than a validation error naming the
// field.
const passwordBody = z.object({
  current: z.string().default(''),
  password: z.string().default(''),
});

authRouter.post('/password', requireAuth, (req, res) => {
  const user = (req as AuthedRequest).user;
  const row = one<UserRow>('SELECT * FROM users WHERE id = ?', user.id)!;
  const body = parseBody(passwordBody, req.body);
  if (row.password_hash && !verifyPassword(body.current, row.password_hash)) {
    throw new HttpError(400, 'current password is incorrect');
  }
  update('users', user.id, { password_hash: hashPassword(body.password) });
  res.json({ ok: true });
});

const meBody = z.object({ name: nonEmptyString() });

authRouter.patch('/me', requireAuth, (req, res) => {
  const user = (req as AuthedRequest).user;
  const { name } = parseBody(meBody, req.body);
  update('users', user.id, { name });
  emitState(); // instance-wide: a display name shows up on any project's activity
  res.json({ ok: true });
});

// ---------- invites ----------

// A falsy project_id (0, '', missing) is a genuine "no project" invite; anything
// else has to be a real id - a typo used to be inserted as NaN and only failed
// later, silently.
const inviteCreateBody = z.object({
  project_id: optionalId,
  role: z.string().default('member'),
});

authRouter.post('/invites', requireAuth, requireInstanceAdmin, (req, res) => {
  const user = (req as AuthedRequest).user;
  const body = parseBody(inviteCreateBody, req.body);
  const token = createInvite(user.id, body.role, body.project_id);
  res.json({ token, url: `/invite/${token}` });
});

const tokenParams = z.object({ token: z.string() });

authRouter.get('/invites/:token', (req, res) => {
  const { token } = parseParams(tokenParams, req.params);
  const inv = getInvite(token);
  const project = inv.project_id
    ? one<Pick<ProjectRow, 'name'>>('SELECT name FROM projects WHERE id = ?', inv.project_id)
    : null;
  res.json({ role: inv.role, project: project?.name ?? null });
});

authRouter.post('/invites/:token/accept', (req, res) => {
  const { token } = parseParams(tokenParams, req.params);
  const inv = getInvite(token);
  const body = parseBody(userCredentialsBody, req.body);
  const user = createUser({ email: body.email, name: body.name, password: body.password, role: inv.role });
  if (inv.project_id) {
    insert('project_members', { project_id: inv.project_id, user_id: user.id, role: 'member' });
  }
  run('UPDATE invites SET used_by = ? WHERE token = ?', user.id, token);
  createSession(res, user.id);
  // Scoped when the invite was for one project (only that project's member list
  // changed); an admin/owner invite has no project, so it wakes every client, same
  // as before scopes existed.
  emitState(inv.project_id ? { project_id: inv.project_id } : undefined);
  const payload: User = user;
  res.json({ user: payload });
});

// ---------- Google OAuth (activates once client credentials are configured) ----------

authRouter.get('/google', (req, res) => {
  const clientId = getSetting('google_client_id');
  if (!clientId) throw new HttpError(400, 'Google sign-in is not configured');
  const state = crypto.randomBytes(16).toString('hex');
  res.cookie('friday_oauth_state', state, { httpOnly: true, sameSite: 'lax', maxAge: 600_000, path: '/' });
  const redirectUri = `${req.protocol}://${req.get('host')}/api/auth/google/callback`;
  const url =
    'https://accounts.google.com/o/oauth2/v2/auth?' +
    new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
    }).toString();
  res.redirect(url);
});

// state is compared against the cookie, never parsed apart, so it stays an opaque
// string; a missing one is the same "mismatch" as a wrong one.
const googleCallbackQuery = z.object({
  state: z.string().optional(),
  code: z.string().default(''),
});

// cookie-parser types req.cookies as Record<string, any>; this narrows one named
// cookie down to a real string instead of trusting whatever shape came off the wire.
function cookieString(req: Request, name: string): string | undefined {
  const v: unknown = req.cookies[name];
  return typeof v === 'string' ? v : undefined;
}

// The two Google API responses this callback reads: only the fields it actually uses.
interface GoogleTokenResponse {
  access_token?: string;
}
interface GoogleUserInfo {
  email?: string;
  name?: string;
}

authRouter.get('/google/callback', async (req, res) => {
  const clientId = getSetting('google_client_id');
  const clientSecret = getSetting('google_client_secret');
  if (!clientId || !clientSecret) throw new HttpError(400, 'Google sign-in is not configured');
  const { state, code } = parseQuery(googleCallbackQuery, req.query);
  if (!state || state !== cookieString(req, 'friday_oauth_state')) throw new HttpError(400, 'OAuth state mismatch');
  res.clearCookie('friday_oauth_state', { path: '/' });

  const redirectUri = `${req.protocol}://${req.get('host')}/api/auth/google/callback`;
  const tokenRes = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: clientId,
      client_secret: clientSecret,
      redirect_uri: redirectUri,
      grant_type: 'authorization_code',
    }),
  });
  const tokens = (await tokenRes.json()) as GoogleTokenResponse;
  if (!tokenRes.ok || !tokens.access_token) throw new HttpError(400, 'Google token exchange failed');
  const infoRes = await fetch('https://www.googleapis.com/oauth2/v2/userinfo', {
    headers: { Authorization: `Bearer ${tokens.access_token}` },
  });
  const info = (await infoRes.json()) as GoogleUserInfo;
  const email = info.email;
  if (!email) throw new HttpError(400, 'Google did not return an email address');

  const existing = one<UserRow>('SELECT * FROM users WHERE email = ?', email.toLowerCase());
  let userId: number;
  if (existing) {
    userId = existing.id;
  } else {
    if (userCount() === 0) throw new HttpError(400, 'run first-time setup before using Google sign-in');
    const user = createUser({ email, name: info.name || email, role: 'member' });
    userId = user.id;
  }
  createSession(res, userId);
  res.redirect('/');
});
